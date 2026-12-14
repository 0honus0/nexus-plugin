use crate::storage::{Metadata, References, Stored, Vault};
use crate::{valid_id, Object, BAD, FAILED, IN_USE};
use nexus_plugin::{Host, Problem, Response};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

fn text(input: &Object, field: &str) -> Result<String, Problem> {
    let value = input.get(field).and_then(Value::as_str).ok_or(BAD)?.trim();
    if value.is_empty() || value.encode_utf16().count() > 120 {
        return Err(BAD);
    }
    Ok(value.to_owned())
}

fn validate_key(host: &dyn Host, input: &Object) -> Result<(), Problem> {
    let reply = host
        .invoke(
            c"plugin.call",
            json!({
                "pluginId":"@nexus-terminal/ssh", "method":"key.validate", "input":input
            }),
        )
        .map_err(|_| FAILED)?;
    match reply["status"].as_u64() {
        Some(200) => Ok(()),
        Some(201..=499) if reply["body"]["code"] == "SSH_PRIVATE_KEY_REQUIRED" => {
            Err(Problem(400, "CREDENTIALS_PRIVATE_KEY_REQUIRED"))
        }
        Some(201..=499) => Err(Problem(400, "CREDENTIALS_KEY_INVALID")),
        _ => Err(FAILED),
    }
}

impl Stored {
    pub fn open(&self, host: &dyn Host) -> Result<Object, Problem> {
        let decoded = host
            .invoke(c"secret.get", json!({"id":self.metadata.id}))
            .map_err(|_| FAILED)?;
        let mut secret: Object =
            serde_json::from_str(decoded["value"].as_str().ok_or(FAILED)?).map_err(|_| FAILED)?;
        let m = &self.metadata;
        if secret.remove("id").as_ref().and_then(Value::as_str) != Some(&m.id)
            || secret.get("type").and_then(Value::as_str) != Some(&m.kind)
        {
            return Err(FAILED);
        }
        let present = |key: &str| {
            secret
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        };
        let valid = match m.kind.as_str() {
            "password" => !m.has_passphrase && secret.len() == 2 && present("password"),
            "privateKey" => {
                secret.len() == 2 + usize::from(m.has_passphrase)
                    && present("privateKey")
                    && (!m.has_passphrase || present("passphrase"))
            }
            _ => false,
        };
        if !valid {
            return Err(FAILED);
        }
        secret.insert("username".into(), json!(m.username));
        Ok(secret)
    }

    fn material(
        &mut self,
        host: &dyn Host,
        input: &Object,
    ) -> Result<nexus_document::SecretChange, Problem> {
        let mut secret = Object::new();
        match self.metadata.kind.as_str() {
            "password" => {
                let password = input.get("password").and_then(Value::as_str).ok_or(BAD)?;
                if input.len() != 4
                    || password.is_empty()
                    || password.encode_utf16().count() > 16384
                {
                    return Err(BAD);
                }
                secret.insert("password".into(), json!(password));
                self.metadata.has_passphrase = false;
            }
            "privateKey" => {
                let key = input.get("privateKey").and_then(Value::as_str).ok_or(BAD)?;
                if input.contains_key("password") || key.is_empty() || key.len() > 65536 {
                    return Err(BAD);
                }
                let phrase = match input.get("passphrase") {
                    None | Some(Value::Null) => "",
                    Some(Value::String(v)) if v.encode_utf16().count() <= 1024 => v,
                    _ => return Err(BAD),
                };
                secret.insert("privateKey".into(), json!(key));
                if !phrase.is_empty() {
                    secret.insert("passphrase".into(), json!(phrase));
                }
                validate_key(host, &secret)?;
                self.metadata.has_passphrase = !phrase.is_empty();
            }
            _ => return Err(BAD),
        }
        secret.insert("id".into(), json!(self.metadata.id));
        secret.insert("type".into(), json!(self.metadata.kind));
        Ok(nexus_document::SecretChange {
            id: self.metadata.id.clone(),
            value: Some(Value::Object(secret).to_string()),
        })
    }
}

impl Vault {
    pub fn save(
        mut self,
        host: &dyn Host,
        index: Option<usize>,
        patch: Object,
        receipt: Option<crate::receipt::Receipt>,
    ) -> Response {
        let (mut item, changed) = self.prepare(host, index, patch, None)?;
        if index.is_none() {
            item.receipt = receipt;
        }
        let metadata = json!(item.metadata);
        if changed {
            self.items.push(item);
            self.commit(host)?;
        }
        Ok((if index.is_some() { 200 } else { 201 }, metadata))
    }

    pub fn new_inline(
        &mut self,
        host: &dyn Host,
        id: String,
        input: Object,
    ) -> Result<Stored, Problem> {
        Ok(self.prepare(host, None, input, Some(id))?.0)
    }

    fn prepare(
        &mut self,
        host: &dyn Host,
        index: Option<usize>,
        patch: Object,
        inline_id: Option<String>,
    ) -> Result<(Stored, bool), Problem> {
        let mut has_secret = false;
        for key in patch.keys() {
            match key.as_str() {
                "password" | "privateKey" | "passphrase" => has_secret = true,
                "name" | "username" | "type" => (),
                _ => return Err(BAD),
            }
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FAILED)?
            .as_millis() as i64;
        let mut input = Object::new();
        let mut item = if let Some(i) = index {
            let old = self.items.remove(i);
            let m = &old.metadata;
            if patch.get("type").is_some_and(|kind| *kind != m.kind) {
                if !has_secret {
                    return Err(BAD);
                }
                if References::read(host)?.requires_password(&m.id) {
                    return Err(IN_USE);
                }
            } else if has_secret {
                input = old.open(host)?;
            }
            input.insert("name".into(), json!(m.name));
            input.insert("username".into(), json!(m.username));
            input.insert("type".into(), json!(m.kind));
            old
        } else {
            let id = match inline_id {
                Some(id) => id,
                None => host.uuid().map_err(|_| FAILED)?,
            };
            if !valid_id(&id) || self.items.iter().any(|item| item.metadata.id == id) {
                return Err(FAILED);
            }
            Stored {
                metadata: Metadata {
                    id,
                    created_at: now,
                    ..Metadata::default()
                },
                receipt: None,
            }
        };
        input.extend(patch);
        let name = text(&input, "name")?;
        let username = text(&input, "username")?;
        let m = &mut item.metadata;
        if index.is_some() && !has_secret && m.name == name && m.username == username {
            return Ok((item, false));
        }
        m.name = name;
        m.username = username;
        m.kind = input
            .get("type")
            .and_then(Value::as_str)
            .ok_or(BAD)?
            .to_owned();
        m.updated_at = now.max(m.updated_at.checked_add(1).ok_or(FAILED)?);
        if index.is_none() || has_secret {
            self.secret = Some(item.material(host, &input)?);
        }
        Ok((item, true))
    }
}
