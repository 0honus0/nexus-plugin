//! Passkey management and the host's WebAuthn login method.
mod ceremony;
mod records;
mod wire;

use ceremony::Ceremonies;
use nexus_plugin::{export_plugin, Host, Problem, Request, INVALID, NOT_FOUND};
use serde_json::{json, Map, Value};
use std::sync::{LazyLock, Mutex, TryLockError};

export_plugin!(
    "@nexus-terminal/passkey",
    &["http.handle", "rpc.handle", "plugin.stop"],
    dispatch,
    reset = reset
);

type ResultValue = Result<Value, Problem>;
type Object = Map<String, Value>;
const FAILED: Problem = Problem(500, "PASSKEY_OPERATION_FAILED");
const EXPIRED: Problem = Problem(400, "PASSKEY_CHALLENGE_EXPIRED");
const DENIED: Problem = Problem(401, "PASSKEY_LOGIN_FAILED");
const REJECTED: Problem = Problem(400, "PASSKEY_REGISTRATION_FAILED");
const UNAVAILABLE: Problem = Problem(400, "PASSKEY_UNAVAILABLE");

static PENDING: LazyLock<Mutex<Ceremonies>> = LazyLock::new(Default::default);

fn reset() -> bool {
    let mut pending = match PENDING.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *pending = Ceremonies::default();
    !PENDING.is_poisoned()
}

fn dispatch(host: &dyn Host, method: &str, input: Value) -> ResultValue {
    match method {
        "http.handle" => {
            let req = serde_json::from_value(input).map_err(|_| INVALID)?;
            PENDING.lock().map_err(|_| FAILED)?.http(host, req)
        }
        "rpc.handle" if input["method"] == "auth.status" => {
            let origin = input["input"]["origin"].as_str().ok_or(INVALID)?;
            if input != json!({"method":"auth.status","input":{"origin":origin}}) {
                return Err(INVALID);
            }
            let ready = records::load(host)?
                .iter()
                .any(|r| origin.is_empty() || r.info.origin == origin);
            Ok(json!({"status":200,"body":{"ready":ready}}))
        }
        "plugin.stop" => reset().then(|| json!({})).ok_or(FAILED),
        _ => Err(NOT_FOUND),
    }
}

impl Ceremonies {
    fn http(&mut self, host: &dyn Host, mut req: Request) -> ResultValue {
        if !req.query.is_empty()
            || !req.data.is_empty()
            || !req.upload.is_empty()
            || req.method.is_empty()
            || req.path.is_empty()
        {
            return Err(INVALID);
        }
        if req.session.is_empty() {
            return Err(if req.path == "/auth/verify" {
                EXPIRED
            } else {
                Problem(401, "AUTH_REQUIRED")
            });
        }
        let body = match req.body.take() {
            Value::Object(obj) => obj,
            Value::Null => Object::new(),
            _ => return Err(INVALID),
        };
        match (req.method.as_str(), req.path.as_str()) {
            ("POST", "/passkeys/options" | "/auth/options") => {
                if body.len() != 1
                    || body.get("origin").and_then(Value::as_str) != Some(&req.origin)
                {
                    return Err(INVALID);
                }
                self.begin(host, &req)
            }
            ("POST", "/passkeys/verify" | "/auth/verify") => self.finish(host, &req, body),
            ("GET", "/passkeys") => {
                if !body.is_empty() {
                    return Err(INVALID);
                }
                let items: Vec<_> = records::load(host)?.into_iter().map(|r| r.info).collect();
                Ok(json!({"status":200,"body":{"items":items}}))
            }
            ("PATCH" | "DELETE", path) => {
                let id = path.strip_prefix("/passkeys/").ok_or(NOT_FOUND)?;
                if !wire::valid_base64(id) {
                    return Err(INVALID);
                }
                let rename = match req.method.as_str() {
                    "PATCH" if body.len() == 1 => Some(
                        body.get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| valid_name(s))
                            .ok_or(INVALID)?,
                    ),
                    "DELETE" if body.is_empty() => None,
                    _ => return Err(INVALID),
                };
                let mut records = records::load(host)?;
                let index = records
                    .iter()
                    .position(|r| r.info.id == id)
                    .ok_or(Problem(404, "PASSKEY_NOT_FOUND"))?;
                if let Some(name) = rename {
                    records[index].info.name = name.to_string();
                    records::save(host, &records)?;
                    Ok(json!({"status":200,"body":records[index].info}))
                } else {
                    records.remove(index);
                    records::save(host, &records)?;
                    Ok(json!({"status":204,"body":null}))
                }
            }
            _ => Err(NOT_FOUND),
        }
    }
}

fn valid_name(value: &str) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= 80
}

#[cfg(test)]
mod tests;
