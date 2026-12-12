use crate::{
    call,
    model::{valid_id, Connection, Kind, Profile, Route, Tag},
    BAD, CREDENTIALS, FAILED, MISSING,
};
use nexus_document::Document;
use nexus_plugin::{Host, Problem, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

// One instance serves one catalog. The previous process may have exited
// between reserving credentials and replacing the final reference set.
static SYNC_PENDING: AtomicBool = AtomicBool::new(true);

pub(crate) fn reset_sync() {
    SYNC_PENDING.store(true, Ordering::Relaxed);
}

pub(crate) fn tick(host: &dyn Host) -> Result<(), Problem> {
    if !SYNC_PENDING.load(Ordering::Relaxed) {
        return Ok(());
    }
    // Re-read the committed catalog. A failed write or a restore may have
    // changed which credentials are in use since the last attempt.
    Database::load(host)?.references(host, false)?;
    SYNC_PENDING.store(false, Ordering::Relaxed);
    Ok(())
}

// Only the catalog can be serialized for public clients. Pin maps remain
// private even though all three are committed by the same index swap.
#[derive(Default, Deserialize, Serialize)]
pub struct Catalog {
    revision: i64,
    pub connections: Vec<Connection>,
    tags: Vec<Tag>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Database {
    #[serde(flatten)]
    pub catalog: Catalog,
    pub target_pins: BTreeMap<String, String>,
    pub jump_pins: BTreeMap<String, String>,
    #[serde(skip)]
    document: Document,
}

fn new_id(host: &dyn Host) -> Result<String, Problem> {
    host.uuid().ok().filter(|id| valid_id(id)).ok_or(FAILED)
}

fn now() -> Result<i64, Problem> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FAILED)?
        .as_millis()
        .try_into()
        .map_err(|_| FAILED)
}

fn normalized(name: &str) -> String {
    name.nfkc().collect::<String>().trim().to_lowercase()
}

impl Database {
    pub fn load(host: &dyn Host) -> Result<Self, Problem> {
        let (mut db, document) = Document::load::<Self>(host, "catalog").map_err(|_| FAILED)?;
        db.document = document;
        Ok(db)
    }

    pub fn store(&mut self, host: &dyn Host) -> Result<(), Problem> {
        self.document = self
            .document
            .write(host, "catalog", self)
            .map_err(|_| FAILED)?;
        Ok(())
    }

    pub fn find(&self, id: &str) -> Result<usize, Problem> {
        self.catalog
            .connections
            .iter()
            .position(|c| c.id == id)
            .ok_or(MISSING)
    }

    pub fn publish(&self, host: &dyn Host) {
        let _ = host.invoke(
            c"state.publish",
            json!({"name":"connections","state":{"revision":self.catalog.revision}}),
        );
    }

    fn in_use(&self, id: &str) -> bool {
        self.catalog
            .connections
            .iter()
            .any(|c| c.profile.jumps().iter().any(|key| key == id))
    }

    pub fn valid_jumps(&self, target: &Connection) -> bool {
        target.profile.jumps().iter().all(|id| {
            id != &target.id
                && self.find(id).is_ok_and(|i| {
                    let p = &self.catalog.connections[i].profile;
                    p.kind == Kind::Ssh && p.route.is_none()
                })
        })
    }

    fn references(&self, host: &dyn Host, reserve: bool) -> Result<(), Problem> {
        let mut targets = BTreeSet::new();
        let mut proxies = BTreeSet::new();
        let mut desktops = BTreeSet::new();
        for c in &self.catalog.connections {
            if let Some(id) = &c.profile.credential_id {
                match c.profile.kind {
                    Kind::Ssh => targets.insert(id),
                    Kind::Rdp | Kind::Vnc => desktops.insert(id),
                };
            }
            if let Some(Route::Proxy {
                credential_id: Some(id),
                ..
            }) = &c.profile.route
            {
                proxies.insert(id);
            }
        }
        let (status, body) = call(
            host,
            CREDENTIALS,
            "connections.references",
            json!({"targets":targets,"proxies":proxies,"desktops":desktops,"reserve":reserve}),
        );
        match status {
            200 => Ok(()),
            404 if reserve => Err(Problem(409, "CREDENTIALS_NOT_FOUND")),
            409 if reserve && body["code"] == "CREDENTIALS_KEY_TYPE_UNSUPPORTED" => {
                Err(Problem(409, "CREDENTIALS_KEY_TYPE_UNSUPPORTED"))
            }
            409 if reserve => Err(Problem(409, "CONNECTIONS_PROXY_CREDENTIAL_INVALID")),
            _ => Err(FAILED),
        }
    }

    fn reconcile(&self, host: &dyn Host) {
        // Replacing the entire set is idempotent. Never replay the catalog write.
        let pending =
            self.references(host, false).is_err() && self.references(host, false).is_err();
        SYNC_PENDING.store(pending, Ordering::Relaxed);
    }

    pub fn reconcile_pending(&self, host: &dyn Host) {
        if SYNC_PENDING.load(Ordering::Relaxed) {
            self.reconcile(host);
        }
    }

    pub fn commit(&mut self, host: &dyn Host) -> Result<(), Problem> {
        self.catalog.connections.sort_unstable_by(|a, b| {
            a.profile
                .name
                .cmp(&b.profile.name)
                .then_with(|| a.id.cmp(&b.id))
        });
        self.catalog
            .tags
            .sort_unstable_by(|a, b| a.name.cmp(&b.name));
        let mut counts = HashMap::new();
        for c in &self.catalog.connections {
            for tag in &c.profile.tags {
                *counts.entry(tag).or_default() += 1usize;
            }
        }
        for tag in &mut self.catalog.tags {
            tag.count = counts.get(&tag.name).copied().unwrap_or_default();
        }
        self.catalog.revision = self.catalog.revision.checked_add(1).ok_or(FAILED)?;
        reset_sync();
        if let Err(error) = self.references(host, true) {
            // The reservation itself can have committed before an RPC error.
            if error == FAILED {
                if let Ok(current) = Self::load(host) {
                    current.reconcile(host);
                }
            }
            return Err(error);
        }
        if self.store(host).is_err() {
            // A lost response does not mean a failed commit. Never release a
            // reservation until we can read the authoritative generation.
            let current = Self::load(host)?;
            if current.catalog.revision != self.catalog.revision {
                current.reconcile(host);
                return Err(FAILED);
            }
        }
        self.publish(host);
        self.reconcile(host);
        Ok(())
    }

    pub fn save(&mut self, host: &dyn Host, index: Option<usize>, mut input: Value) -> Response {
        let body = input.as_object_mut().ok_or(BAD)?;
        let request_id = match (index, body.remove("requestId")) {
            (None, Some(Value::String(id))) if valid_id(&id) => Some(id.to_ascii_lowercase()),
            (_, None) => None,
            _ => return Err(BAD),
        };
        if body.len() != 1 {
            return Err(BAD);
        }
        let mut p = Profile::parse(body.remove("connection").ok_or(BAD)?)?;
        if let Some(id) = &request_id {
            if let Ok(i) = self.find(id) {
                let existing = &self.catalog.connections[i];
                let mut saved = existing.profile.clone();
                let keys = |profile: &mut Profile| {
                    profile
                        .tags
                        .drain(..)
                        .map(|name| normalized(&name))
                        .collect::<BTreeSet<_>>()
                };
                if keys(&mut saved) != keys(&mut p) || saved != p {
                    return Err(Problem(409, BAD.1));
                }
                self.reconcile_pending(host);
                return Ok((200, json!(existing)));
            }
        }
        let now = now()?;
        let (id, created_at, updated_at) = if let Some(i) = index {
            let prior = &self.catalog.connections[i];
            if (p.kind != Kind::Ssh || p.route.is_some()) && self.in_use(&prior.id) {
                return Err(Problem(409, "CONNECTIONS_JUMP_IN_USE"));
            }
            if p.kind != Kind::Ssh || prior.profile.host != p.host || prior.profile.port != p.port {
                self.target_pins.remove(&prior.id);
                self.jump_pins.remove(&prior.id);
            }
            (
                prior.id.clone(),
                prior.created_at,
                now.max(prior.updated_at.checked_add(1).ok_or(FAILED)?),
            )
        } else {
            (
                match request_id {
                    Some(id) => id,
                    None => new_id(host)?,
                },
                now,
                now,
            )
        };
        let names: BTreeMap<_, _> = p
            .tags
            .drain(..)
            .map(|name| (normalized(&name), name))
            .collect();
        let mut c = Connection {
            id,
            profile: p,
            created_at,
            updated_at,
        };
        if !self.valid_jumps(&c) {
            return Err(Problem(409, "CONNECTIONS_JUMP_INVALID"));
        }
        for (key, name) in names {
            if let Some(tag) = self
                .catalog
                .tags
                .iter()
                .find(|t| normalized(&t.name) == key)
            {
                c.profile.tags.push(tag.name.clone());
            } else {
                self.catalog.tags.push(Tag {
                    id: new_id(host)?,
                    name: name.clone(),
                    count: 0,
                });
                c.profile.tags.push(name);
            }
        }
        c.profile.tags.sort_unstable();
        let saved = json!(c);
        if let Some(i) = index {
            self.catalog.connections[i] = c;
        } else {
            self.catalog.connections.push(c);
        }
        self.commit(host)?;
        Ok((if index.is_some() { 200 } else { 201 }, saved))
    }

    pub fn remove(&mut self, host: &dyn Host, index: usize) -> Response {
        let id = &self.catalog.connections[index].id;
        if self.in_use(id) {
            return Err(Problem(409, "CONNECTIONS_JUMP_IN_USE"));
        }
        self.target_pins.remove(id);
        self.jump_pins.remove(id);
        self.catalog.connections.remove(index);
        self.commit(host)?;
        Ok((204, Value::Null))
    }

    pub fn remove_tag(&mut self, host: &dyn Host, id: &str) -> Response {
        let index = self
            .catalog
            .tags
            .iter()
            .position(|tag| tag.id == id)
            .ok_or(Problem(404, "CONNECTIONS_TAG_NOT_FOUND"))?;
        let tag = self.catalog.tags.remove(index);
        let now = now()?;
        for c in &mut self.catalog.connections {
            if let Some(i) = c.profile.tags.iter().position(|name| name == &tag.name) {
                c.profile.tags.remove(i);
                c.updated_at = now.max(c.updated_at.checked_add(1).ok_or(FAILED)?);
            }
        }
        self.commit(host)?;
        Ok((204, Value::Null))
    }
}
