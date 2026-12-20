//! Nexus credentials backend. Secrets are sealed and opened by the host.
mod material;
mod receipt;
mod storage;
mod streams;

use nexus_plugin::{export_plugin, Host, Problem, Request, Response, INVALID, NOT_FOUND};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use storage::{References, Vault};
use uuid::Uuid;

export_plugin!(
    "@nexus-terminal/credentials",
    &[
        "http.handle",
        "rpc.handle",
        nexus_plugin::http::RESPONSE_BODY,
        "plugin.stop"
    ],
    dispatch,
    reset = reset
);

fn reset() -> bool {
    nexus_document_client::streams::reset()
}

const FAILED: Problem = Problem(500, "CREDENTIALS_OPERATION_FAILED");
const BAD: Problem = Problem(400, "CREDENTIALS_INVALID_REQUEST");
const MISSING: Problem = Problem(404, "CREDENTIALS_NOT_FOUND");
const IN_USE: Problem = Problem(409, "CREDENTIALS_IN_USE");

type Object = Map<String, Value>;

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && Uuid::try_parse(id).is_ok_and(|v| {
            (1..=8).contains(&v.get_version_num()) && v.get_variant() == uuid::Variant::RFC4122
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rpc {
    method: String,
    input: Option<Object>,
}

fn dispatch(host: &dyn Host, event: &str, input: Value) -> Result<Value, Problem> {
    match event {
        nexus_plugin::http::RESPONSE_BODY => {
            nexus_document_client::streams::event(host, input).map_err(|_| FAILED)
        }
        "plugin.stop" => reset().then(|| json!({})).ok_or(FAILED),
        "http.handle" => http(host, serde_json::from_value(input).map_err(|_| INVALID)?),
        "rpc.handle" => {
            let req: Rpc = serde_json::from_value(input).map_err(|_| INVALID)?;
            if req.method.is_empty() {
                return Err(INVALID);
            }
            rpc(host, &req.method, req.input.unwrap_or_default()).map(reply)
        }
        _ => Err(NOT_FOUND),
    }
}

fn reply((status, body): (u16, Value)) -> Value {
    json!({"status":status,"body":body})
}

fn payload(body: Value, key: &str) -> Result<Object, Problem> {
    let Value::Object(mut obj) = body else {
        return Err(BAD);
    };
    match obj.remove(key) {
        Some(Value::Object(input)) if obj.is_empty() && !input.is_empty() => Ok(input),
        _ => Err(BAD),
    }
}

fn http(host: &dyn Host, req: Request) -> Result<Value, Problem> {
    if req.method.is_empty() || req.path.is_empty() || !(req.body.is_null() || req.body.is_object())
    {
        return Err(INVALID);
    }
    if !req.upload.is_empty() {
        return Err(Problem(415, "HTTP_UNSUPPORTED_MEDIA_TYPE"));
    }
    if matches!(req.method.as_str(), "GET" | "DELETE")
        && req.body.as_object().is_some_and(|obj| !obj.is_empty())
    {
        return Err(BAD);
    }
    let id = match req.path.strip_prefix("/credentials/") {
        Some(id) if valid_id(id) => Some(id),
        Some(_) => return Err(BAD),
        None if req.path == "/credentials" => None,
        None => return Err(NOT_FOUND),
    };
    let expected = if req.query.is_empty() {
        None
    } else {
        if req.query.len() != 1
            || id.is_none()
            || !matches!(req.method.as_str(), "PATCH" | "DELETE")
        {
            return Err(BAD);
        }
        Some(
            req.query
                .get("expectedUpdatedAt")
                .and_then(|s| s.parse::<i64>().ok())
                .filter(|v| *v >= 0)
                .ok_or(BAD)?,
        )
    };
    let mut vault = Vault::load(host)?;
    let index = id.map(|id| vault.find(id)).transpose()?;
    if let (Some(i), Some(stamp)) = (index, expected) {
        if vault.items[i].metadata.updated_at != stamp {
            return Err(Problem(409, "CREDENTIALS_ITEM_CHANGED"));
        }
    }
    match (req.method.as_str(), index) {
        ("GET", None) => {
            vault.publish(host);
            return streams::list(host, &vault);
        }
        ("GET", Some(i)) => Ok((200, json!(vault.items[i].metadata))),
        ("POST", None) => vault.create(host, serde_json::from_value(req.body).map_err(|_| BAD)?),
        ("PATCH", Some(i)) => vault.save(host, Some(i), payload(req.body, "patch")?, None),
        ("DELETE", Some(i)) => {
            let refs = References::read(host)?;
            let id = &vault.items[i].metadata.id;
            if refs.contains(id) {
                return Err(IN_USE);
            }
            vault.retire(i)?;
            vault.commit(host)?;
            Ok((204, Value::Null))
        }
        _ => Err(NOT_FOUND),
    }
    .map(reply)
}

fn rpc(host: &dyn Host, method: &str, input: Object) -> Response {
    match method {
        "references" => Vault::load(host)?.references(host, input),
        "get" | "resolve" => {
            let id = input.get("id").and_then(Value::as_str).ok_or(BAD)?;
            if !valid_id(id) || input.len() != 1 {
                return Err(BAD);
            }
            let vault = Vault::load(host)?;
            let item = &vault.items[vault.find(id)?];
            if method == "get" {
                let m = &item.metadata;
                Ok((
                    200,
                    json!({"id":m.id, "username":m.username, "updatedAt":m.updated_at}),
                ))
            } else {
                let mut resolved = item.open(host)?;
                resolved.insert("updatedAt".into(), json!(item.metadata.updated_at));
                Ok((200, Value::Object(resolved)))
            }
        }
        _ => Err(NOT_FOUND),
    }
}

#[cfg(test)]
mod tests;
