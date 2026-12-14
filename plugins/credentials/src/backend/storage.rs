use crate::{valid_id, Object, BAD, FAILED, MISSING};
use nexus_document::{Document, SecretChange};
use nexus_plugin::{Host, Problem, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

// Only this projection may leave the vault through HTTP or the public get RPC.
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub id: String,
    pub name: String,
    pub username: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub has_passphrase: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Stored {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<crate::receipt::Receipt>,
    pub metadata: Metadata,
}

// The consumer proves whether this operation committed. Its private record
// was stored atomically with the marker and stays hidden until completion.
#[derive(Deserialize, Serialize)]
pub struct PendingInline {
    id: String,
    revision: i64,
    updated_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stage {
    id: String,
    revision: i64,
    credential: Object,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Snapshot {
    revision: i64,
    inline_id: Option<String>,
    pending_id: String,
}

#[derive(Default, Deserialize, Serialize)]
pub struct Vault {
    // One bounded watermark instead of a permanent log of deleted credential ids.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retired_before: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_inline: Option<PendingInline>,
    pub items: Vec<Stored>,
    pub revision: i64,
    #[serde(skip)]
    pub document: Document,
    #[serde(skip)]
    pub secret: Option<SecretChange>,
}

// Only the consumer knows where each ID is used. If an ID is required
// both ways the password restriction wins, including during reservation.
#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct References {
    any: BTreeSet<String>,
    password: BTreeSet<String>,
}

impl References {
    pub fn contains(&self, id: &str) -> bool {
        self.any.contains(id) || self.password.contains(id)
    }

    pub fn requires_password(&self, id: &str) -> bool {
        self.password.contains(id)
    }

    fn merge(&mut self, other: Self) {
        self.any.extend(other.any);
        self.password.extend(other.password);
    }

    fn current(host: &dyn Host) -> Result<Self, Problem> {
        let mut result = host
            .invoke(c"references.get", json!({}))
            .map_err(|_| FAILED)?;
        let value = result.get_mut("value").ok_or(FAILED)?.take();
        if value.is_null() {
            return Ok(Self::default());
        }
        serde_json::from_value(value).map_err(|_| FAILED)
    }

    pub fn read(host: &dyn Host) -> Result<Self, Problem> {
        let mut result = host
            .invoke(c"references.list", json!({}))
            .map_err(|_| FAILED)?;
        let values = result
            .get_mut("values")
            .and_then(Value::as_array_mut)
            .ok_or(FAILED)?;
        let mut all = Self::default();
        for value in values {
            all.merge(serde_json::from_value(value.take()).map_err(|_| FAILED)?);
        }
        Ok(all)
    }
}

impl Vault {
    pub fn load(host: &dyn Host) -> Result<Self, Problem> {
        let (mut vault, doc) = Document::load::<Self>(host, "vault").map_err(|_| FAILED)?;
        vault.document = doc;
        Ok(vault)
    }

    pub fn visible(&self, id: &str) -> bool {
        self.pending_inline.as_ref().is_none_or(|p| p.id != id)
    }

    pub fn find(&self, id: &str) -> Result<usize, Problem> {
        if !self.visible(id) {
            return Err(MISSING);
        }
        self.items
            .iter()
            .position(|item| item.metadata.id == id)
            .ok_or(MISSING)
    }

    pub fn publish(&self, host: &dyn Host) {
        let _ = host.invoke(
            c"state.publish",
            json!({"name":"credentials","state":{"revision":self.revision}}),
        );
    }

    pub fn commit(&mut self, host: &dyn Host) -> Result<(), Problem> {
        self.items.sort_unstable_by(|a, b| {
            let (a, b) = (&a.metadata, &b.metadata);
            a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id))
        });
        self.revision = self.revision.checked_add(1).ok_or(FAILED)?;
        self.persist(host)?;
        self.publish(host);
        Ok(())
    }

    fn persist(&mut self, host: &dyn Host) -> Result<(), Problem> {
        let secret = self.secret.take();
        self.document = self
            .document
            .write_with_secret(host, "vault", self, secret)
            .map_err(|_| FAILED)?;
        Ok(())
    }

    fn stage(&mut self, host: &dyn Host, stage: Stage, refs: &References) -> Result<(), Problem> {
        if !valid_id(&stage.id)
            || stage.revision < 1
            || !refs.contains(&stage.id)
            || self.items.iter().any(|item| item.metadata.id == stage.id)
        {
            return Err(BAD);
        }
        let item = self.new_inline(host, stage.id.clone(), stage.credential)?;
        self.pending_inline = Some(PendingInline {
            id: stage.id,
            revision: stage.revision,
            updated_at: item.metadata.updated_at,
        });
        self.items.push(item);
        Ok(())
    }

    // Validate the exact committed generation before changing reservations.
    // The previous generation can only discard this hidden operation; an
    // unknown generation, changed item or conflicting reference cannot.
    fn completion(
        &self,
        refs: &References,
        snapshot: Option<Snapshot>,
    ) -> Result<Option<(usize, bool)>, Problem> {
        let Some(pending) = &self.pending_inline else {
            return Ok(None);
        };
        let snapshot = snapshot.ok_or(FAILED)?;
        let index = self
            .items
            .iter()
            .position(|item| item.metadata.id == pending.id)
            .ok_or(FAILED)?;
        let item = &self.items[index].metadata;
        if snapshot.pending_id != pending.id || item.updated_at != pending.updated_at {
            return Err(FAILED);
        }
        let linked = refs.contains(&pending.id);
        let applied = snapshot.inline_id.as_ref() == Some(&pending.id);
        if !(applied && linked && snapshot.revision == pending.revision
            || !applied && !linked && snapshot.revision.checked_add(1) == Some(pending.revision))
        {
            return Err(FAILED);
        }
        Ok(Some((index, applied)))
    }

    pub fn references(mut self, host: &dyn Host, mut input: Object) -> Response {
        let stage = input
            .remove("inline")
            .map(serde_json::from_value::<Stage>)
            .transpose()
            .map_err(|_| BAD)?;
        let snapshot = input
            .remove("snapshot")
            .map(serde_json::from_value::<Snapshot>)
            .transpose()
            .map_err(|_| BAD)?;
        if input.len() != 3 {
            return Err(BAD);
        }
        let reserve = input
            .remove("reserve")
            .and_then(|v| v.as_bool())
            .ok_or(BAD)?;
        let mut refs: References = serde_json::from_value(Value::Object(input)).map_err(|_| BAD)?;
        if reserve && snapshot.is_some() || !reserve && stage.is_some() {
            return Err(BAD);
        }
        if reserve && self.pending_inline.is_some() {
            return Err(Problem(409, "CREDENTIALS_REENTRANT_WRITE"));
        }
        // Normal reference synchronization has no extra fields. A pending
        // operation requires proof from a loaded catalog before mutating
        // anything, including the reference set itself.
        if !reserve && snapshot.is_none() {
            if let Some(pending) = &self.pending_inline {
                return Ok((202, json!({"pendingInline":pending.id})));
            }
        }
        let completion = if reserve {
            None
        } else {
            self.completion(&refs, snapshot)?
        };
        if let Some(stage) = stage {
            self.stage(host, stage, &refs)?;
        }
        let types: HashMap<_, _> = self
            .items
            .iter()
            .map(|item| (&item.metadata.id, item.metadata.kind.as_str()))
            .collect();
        for id in &refs.any {
            if !types.contains_key(id) {
                return Err(MISSING);
            }
        }
        for id in &refs.password {
            if *types.get(id).ok_or(MISSING)? != "password" {
                return Ok((
                    409,
                    json!({"code":"CREDENTIALS_KEY_TYPE_UNSUPPORTED","id":id}),
                ));
            }
        }
        // Keep the current caller's old and new requirements until publication.
        if reserve {
            let old = References::current(host)?;
            if let Some(stage) = &self.pending_inline {
                if old.contains(&stage.id) || References::read(host)?.contains(&stage.id) {
                    return Err(FAILED);
                }
                self.persist(host)?;
            }
            refs.merge(old);
        }
        refs.any.retain(|id| !refs.password.contains(id));
        let value = (!refs.any.is_empty() || !refs.password.is_empty()).then_some(refs);
        host.invoke(c"references.set", json!({"value":value}))
            .map_err(|_| FAILED)?;
        // A failed or uncertain references.set never makes a provisional item
        // public and never drops it. A later sync repeats from the same catalog.
        if let Some((index, applied)) = completion {
            self.pending_inline = None;
            if applied {
                self.commit(host)?;
            } else {
                self.retire(index)?;
                self.persist(host)?;
            }
        }
        if let Some(pending) = &self.pending_inline {
            return Ok((200, json!({"stagedInline":pending.id})));
        }
        Ok((200, json!({})))
    }
}
