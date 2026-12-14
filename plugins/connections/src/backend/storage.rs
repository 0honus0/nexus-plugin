use crate::{
    call,
    model::{valid_id, Connection, Kind, Profile, Route, Tag},
    BAD, CREDENTIALS, FAILED, MISSING, PENDING,
};
use nexus_document::Document;
use nexus_plugin::{Host, Problem, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

// One instance serves one catalog. The previous process may have exited
// between reserving credentials and replacing the final reference set.
static SYNC_PENDING: AtomicBool = AtomicBool::new(true);
// The native loader serializes all callbacks on this instance. On startup
// or after an uncertain inline write, synchronize before serving a catalog
// that may still point at a sealed, unpublished credential.
static INLINE_PENDING: AtomicBool = AtomicBool::new(true);
// The host calls tick every 250 ms. After two failed ticks, retry once
// every four seconds until recovery. Foreground requests need not wait.
static RETRY_TICK: AtomicU8 = AtomicU8::new(0);
const RETRY_INTERVAL: u8 = 16;
const CHANGED: Problem = Problem(409, "CONNECTIONS_EDIT_CHANGED");

pub(crate) fn reset_sync() {
    RETRY_TICK.store(0, Ordering::Relaxed);
    INLINE_PENDING.store(true, Ordering::Relaxed);
    SYNC_PENDING.store(true, Ordering::Relaxed);
}

pub(crate) fn tick(host: &dyn Host) -> Result<(), Problem> {
    if !SYNC_PENDING.load(Ordering::Relaxed) {
        return Ok(());
    }
    let attempt = RETRY_TICK.load(Ordering::Relaxed);
    if attempt > 1 {
        RETRY_TICK.store(attempt - 1, Ordering::Relaxed);
        return Ok(());
    }
    RETRY_TICK.store(
        if attempt == 0 { 1 } else { RETRY_INTERVAL },
        Ordering::Relaxed,
    );
    // Re-read the committed catalog. A failed write or a restore may have
    // changed which credentials are in use since the last attempt.
    let db = Database::load(host)?;
    db.references(host, false, None)?;
    db.synced(host);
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
    // Keep the highest profile stamp even after deletion. A retry can reuse
    // the same requestId, including within the same millisecond.
    pub(super) last_modified_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    inline_id: Option<String>,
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

    pub fn ensure_ready(&self, host: &dyn Host, read_id: Option<&str>) -> Result<(), Problem> {
        // A catalog with no inline marker cannot point at an unpublished
        // item. A lookup of an unrelated profile does not need to wait either.
        let Some(id) = self.inline_id.as_deref() else {
            return Ok(());
        };
        if !INLINE_PENDING.load(Ordering::Relaxed) {
            return Ok(());
        }
        if let Some(read_id) = read_id {
            let profile = &self.catalog.connections[self.find(read_id)?].profile;
            if profile.credential_id.as_deref() != Some(id) {
                return Ok(());
            }
        }
        if self.references(host, false, None).is_ok() {
            self.synced(host);
            return Ok(());
        }
        // Reference cleanup can fail even after publication. A fresh public
        // metadata lookup proves the item was published; never resolve the
        // secret to do this check. Keep background reconciliation armed.
        let (status, metadata) = call(host, CREDENTIALS, "get", json!({"id":id}));
        if status == 200 && metadata["id"].as_str() == Some(id) {
            INLINE_PENDING.store(false, Ordering::Relaxed);
            self.publish(host);
            return Ok(());
        }
        Err(PENDING)
    }

    fn references(
        &self,
        host: &dyn Host,
        reserve: bool,
        inline: Option<Value>,
    ) -> Result<(), Problem> {
        let mut any = BTreeSet::new();
        let mut password = BTreeSet::new();
        let mut proxy_ids = BTreeSet::new();
        for c in &self.catalog.connections {
            if let Some(id) = &c.profile.credential_id {
                match c.profile.kind {
                    Kind::Ssh => any.insert(id),
                    Kind::Rdp | Kind::Vnc => password.insert(id),
                };
            }
            if let Some(Route::Proxy {
                credential_id: Some(id),
                ..
            }) = &c.profile.route
            {
                if inline.is_some() && self.inline_id.as_ref() == Some(id) {
                    return Err(BAD);
                }
                proxy_ids.insert(id.as_str());
                password.insert(id);
            }
        }
        any.retain(|id| !password.contains(id));
        let mut input = json!({"any":any,"password":password,"reserve":reserve});
        let staged = inline.is_some();
        if let Some(credential) = inline {
            input["inline"] = json!({"id": self.inline_id, "revision": self.catalog.revision, "credential": credential});
        }
        let (status, body) = if reserve {
            call(host, CREDENTIALS, "references", input)
        } else {
            let reply = call(host, CREDENTIALS, "references", input.clone());
            if reply.0 == 202 && self.document.size() != 0 {
                let pending = reply.1["pendingInline"]
                    .as_str()
                    .filter(|id| valid_id(id))
                    .ok_or(FAILED)?;
                // Inline material can only be assigned to a target. Never
                // confirm an inconsistent restored proxy reference.
                if proxy_ids.contains(pending) {
                    return Err(FAILED);
                }
                input["snapshot"] = json!({"revision":self.catalog.revision, "inlineId":self.inline_id, "pendingId":pending});
                call(host, CREDENTIALS, "references", input)
            } else {
                reply
            }
        };
        match status {
            200 if staged && body["stagedInline"].as_str() != self.inline_id.as_deref() => {
                Err(FAILED)
            }
            200 if body.is_object() => Ok(()),
            400 if reserve => match body["code"].as_str() {
                Some("CREDENTIALS_PRIVATE_KEY_REQUIRED") => {
                    Err(Problem(400, "CREDENTIALS_PRIVATE_KEY_REQUIRED"))
                }
                Some("CREDENTIALS_KEY_INVALID") => Err(Problem(400, "CREDENTIALS_KEY_INVALID")),
                Some("CREDENTIALS_INVALID_REQUEST") => {
                    Err(Problem(400, "CREDENTIALS_INVALID_REQUEST"))
                }
                _ => Err(FAILED),
            },
            404 if reserve && body["code"] == "CREDENTIALS_NOT_FOUND" => {
                Err(Problem(409, "CREDENTIALS_NOT_FOUND"))
            }
            409 if reserve && body["code"] == "CREDENTIALS_REENTRANT_WRITE" => {
                Err(Problem(409, "CREDENTIALS_REENTRANT_WRITE"))
            }
            409 if reserve && body["code"] == "CREDENTIALS_KEY_TYPE_UNSUPPORTED" => {
                let id = body["id"].as_str().ok_or(FAILED)?;
                if proxy_ids.contains(id) {
                    Err(Problem(409, "CONNECTIONS_PROXY_CREDENTIAL_INVALID"))
                } else if password.iter().any(|entry| entry.as_str() == id) {
                    Err(Problem(409, "CREDENTIALS_KEY_TYPE_UNSUPPORTED"))
                } else {
                    Err(FAILED)
                }
            }
            _ => Err(FAILED),
        }
    }

    fn synced(&self, host: &dyn Host) {
        RETRY_TICK.store(0, Ordering::Relaxed);
        SYNC_PENDING.store(false, Ordering::Relaxed);
        if INLINE_PENDING.swap(false, Ordering::Relaxed) && self.inline_id.is_some() {
            self.publish(host);
        }
    }

    fn reconcile(&self, host: &dyn Host) {
        // Replacing the entire set is idempotent. Never replay the catalog write.
        if self.references(host, false, None).is_ok() || self.references(host, false, None).is_ok()
        {
            self.synced(host);
        }
    }

    pub fn reconcile_pending(&self, host: &dyn Host) {
        if SYNC_PENDING.load(Ordering::Relaxed) {
            self.reconcile(host);
        }
    }

    pub fn commit(&mut self, host: &dyn Host) -> Result<(), Problem> {
        self.commit_with_inline(host, None)
    }

    fn commit_with_inline(
        &mut self,
        host: &dyn Host,
        inline: Option<Value>,
    ) -> Result<(), Problem> {
        let staged = inline.is_some();
        if !staged {
            self.inline_id = None;
        }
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
        RETRY_TICK.store(0, Ordering::Relaxed);
        SYNC_PENDING.store(true, Ordering::Relaxed);
        INLINE_PENDING.store(staged, Ordering::Relaxed);
        if let Err(error) = self.references(host, true, inline) {
            // The reservation itself can have committed before an RPC error.
            if error == FAILED || staged {
                if let Ok(current) = Self::load(host) {
                    current.reconcile(host);
                }
            }
            return Err(error);
        }
        if staged && host.cancelled() {
            Self::load(host)?.reconcile(host);
            return Err(FAILED);
        }
        if self.store(host).is_err() {
            // A lost response does not mean a failed commit. Never release a
            // reservation until we can read the authoritative generation.
            let current = Self::load(host)?;
            if current.catalog.revision != self.catalog.revision
                || current.inline_id != self.inline_id
            {
                current.reconcile(host);
                return Err(FAILED);
            }
        }
        if !staged {
            self.publish(host);
        }
        self.reconcile(host);
        if staged && INLINE_PENDING.load(Ordering::Relaxed) {
            // The catalog committed. Do not expose a dangling reference or
            // undo it: the next tick/read will retry only finalization.
            return Err(PENDING);
        }
        Ok(())
    }

    fn next_stamp(&self) -> Result<i64, Problem> {
        Ok(now()?.max(self.last_modified_at.checked_add(1).ok_or(FAILED)?))
    }

    pub fn save(&mut self, host: &dyn Host, index: Option<usize>, mut input: Value) -> Response {
        let body = input.as_object_mut().ok_or(BAD)?;
        let request_id = match (index, body.remove("requestId")) {
            (None, Some(Value::String(id))) if valid_id(&id) => Some(id.to_ascii_lowercase()),
            (_, None) => None,
            _ => return Err(BAD),
        };
        let inline = body.remove("inlineCredential");
        let expected = body.remove("expectedUpdatedAt");
        if inline.as_ref().is_some_and(|value| !value.is_object()) {
            return Err(BAD);
        }
        match (index, expected) {
            (Some(i), Some(value)) => {
                if self.catalog.connections[i].updated_at != value.as_i64().ok_or(BAD)? {
                    return Err(CHANGED);
                }
            }
            (None, None) if inline.is_none() || request_id.is_some() => {}
            (Some(_), None) if inline.is_none() => {}
            _ => return Err(BAD),
        }
        if body.len() != 1 {
            return Err(BAD);
        }
        let mut p = Profile::parse(body.remove("connection").ok_or(BAD)?)?;
        if inline.is_some() && p.credential_id.is_some() {
            return Err(BAD);
        }
        if let Some(id) = &request_id {
            if let Ok(i) = self.find(id) {
                // Never compare or replay secret material. An existing
                // request ID always requires checking the saved connection.
                if inline.is_some() {
                    return Err(CHANGED);
                }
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
        let stamp = self.next_stamp()?;
        let (id, created_at) = if let Some(i) = index {
            let prior = &self.catalog.connections[i];
            if (p.kind != Kind::Ssh || p.route.is_some()) && self.in_use(&prior.id) {
                return Err(Problem(409, "CONNECTIONS_JUMP_IN_USE"));
            }
            if p.kind != Kind::Ssh || prior.profile.host != p.host || prior.profile.port != p.port {
                self.target_pins.remove(&prior.id);
                self.jump_pins.remove(&prior.id);
            }
            (prior.id.clone(), prior.created_at)
        } else {
            (
                match request_id {
                    Some(id) => id,
                    None => new_id(host)?,
                },
                stamp,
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
            updated_at: stamp,
        };
        if !self.valid_jumps(&c) {
            return Err(Problem(409, "CONNECTIONS_JUMP_INVALID"));
        }
        if inline.is_some() {
            // Even a first write needs a verifiable previous generation for
            // recovery. An absent/unreadable catalog is not rollback proof.
            if self.document.size() == 0 {
                // A missing index after restart must not be replaced with an
                // invented rollback generation while the vault is pending.
                self.references(host, false, None)?;
                self.store(host)?;
            }
            let operation = new_id(host)?;
            c.profile.credential_id = Some(operation.clone());
            self.inline_id = Some(operation);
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
        self.last_modified_at = stamp;
        let saved = json!(c);
        if let Some(i) = index {
            self.catalog.connections[i] = c;
        } else {
            self.catalog.connections.push(c);
        }
        self.commit_with_inline(host, inline)?;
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
        let stamp = self.next_stamp()?;
        for c in &mut self.catalog.connections {
            if let Some(i) = c.profile.tags.iter().position(|name| name == &tag.name) {
                c.profile.tags.remove(i);
                c.updated_at = stamp;
                self.last_modified_at = stamp;
            }
        }
        self.commit(host)?;
        Ok((204, Value::Null))
    }
}
