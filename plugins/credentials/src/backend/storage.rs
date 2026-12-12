use crate::{Object, BAD, FAILED, MISSING};
use nexus_document::Document;
use nexus_plugin::{Host, Problem, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

const CONSUMER: &str = "@nexus-terminal/connections";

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
pub struct Stored {
    pub metadata: Metadata,
    pub sealed: String,
}

#[derive(Default, Deserialize, Serialize)]
pub struct Vault {
    pub items: Vec<Stored>,
    pub revision: i64,
    #[serde(skip)]
    pub document: Document,
}

#[derive(Default, Deserialize, Serialize)]
pub struct References {
    pub targets: Vec<String>,
    pub proxies: Vec<String>,
    pub desktops: Vec<String>,
}

impl References {
    pub fn requires_password(&self, id: &str) -> bool {
        self.proxies
            .iter()
            .chain(&self.desktops)
            .any(|item| item == id)
    }

    pub fn read(host: &dyn Host) -> Result<Self, Problem> {
        let mut result = host
            .invoke(c"references.get", json!({"consumer":CONSUMER}))
            .map_err(|_| FAILED)?;
        let value = result.get_mut("value").ok_or(FAILED)?.take();
        if value.is_null() {
            return Ok(Self::default());
        }
        serde_json::from_value(value).map_err(|_| FAILED)
    }
}

impl Vault {
    pub fn load(host: &dyn Host) -> Result<Self, Problem> {
        let (mut vault, doc) = Document::load::<Self>(host, "vault").map_err(|_| FAILED)?;
        vault.document = doc;
        Ok(vault)
    }

    pub fn find(&self, id: &str) -> Result<usize, Problem> {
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
        self.document = self
            .document
            .write(host, "vault", self)
            .map_err(|_| FAILED)?;
        self.publish(host);
        Ok(())
    }

    pub fn references(&self, host: &dyn Host, mut input: Object) -> Response {
        if input.len() != 4 {
            return Err(BAD);
        }
        let reserve = input
            .remove("reserve")
            .and_then(|v| v.as_bool())
            .ok_or(BAD)?;
        let mut refs: References = serde_json::from_value(Value::Object(input)).map_err(|_| BAD)?;
        let types: HashMap<_, _> = self
            .items
            .iter()
            .map(|item| (&item.metadata.id, item.metadata.kind.as_str()))
            .collect();
        for id in &refs.targets {
            if !types.contains_key(id) {
                return Err(MISSING);
            }
        }
        for id in &refs.desktops {
            if *types.get(id).ok_or(MISSING)? != "password" {
                return Err(Problem(409, "CREDENTIALS_KEY_TYPE_UNSUPPORTED"));
            }
        }
        for id in &refs.proxies {
            if *types.get(id).ok_or(MISSING)? != "password" {
                return Err(Problem(409, "CONNECTIONS_PROXY_CREDENTIAL_INVALID"));
            }
        }
        // Keep both sets protected until the connections write commits.
        if reserve {
            let old = References::read(host)?;
            refs.targets.extend(old.targets);
            refs.proxies.extend(old.proxies);
            refs.desktops.extend(old.desktops);
        }
        for ids in [&mut refs.targets, &mut refs.proxies, &mut refs.desktops] {
            ids.sort_unstable();
            ids.dedup();
        }
        let value =
            (!refs.targets.is_empty() || !refs.proxies.is_empty() || !refs.desktops.is_empty())
                .then_some(refs);
        host.invoke(
            c"references.set",
            json!({"consumer":CONSUMER,"value":value}),
        )
        .map_err(|_| FAILED)?;
        Ok((200, json!({})))
    }
}
