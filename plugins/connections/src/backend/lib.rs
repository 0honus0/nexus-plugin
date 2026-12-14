//! Nexus connection profiles, credential reservations and transport ownership.
mod dial;
mod model;
mod storage;

use model::valid_id;
use nexus_document::streams;
use nexus_plugin::{export_plugin, Host, Problem, Request, INVALID, NOT_FOUND};
use serde::Deserialize;
use serde_json::{json, Value};
use storage::Database;

export_plugin!(
    "@nexus-terminal/connections",
    &[
        "http.handle",
        "rpc.handle",
        "request.resume",
        "stream.handle",
        "plugin.tick",
        "plugin.stop"
    ],
    dispatch,
    reset = reset
);

fn reset() -> bool {
    storage::reset_sync();
    streams::reset() && dial::idle()
}

const BAD: Problem = Problem(400, "CONNECTIONS_INVALID_REQUEST");
const MISSING: Problem = Problem(404, "CONNECTIONS_NOT_FOUND");
const PENDING: Problem = Problem(503, "CONNECTIONS_SAVE_PENDING");
const FAILED: Problem = Problem(500, "CONNECTIONS_OPERATION_FAILED");
const CREDENTIALS: &str = "@nexus-terminal/credentials";
const SSH: &str = "@nexus-terminal/ssh";

fn call(host: &dyn Host, plugin: &str, method: &str, input: Value) -> (u16, Value) {
    let Ok(mut result) = host.invoke(
        c"plugin.call",
        json!({"pluginId":plugin,"method":method,"input":input}),
    ) else {
        return (503, Value::Null);
    };
    let Some(status @ 200..=599) = result["status"].as_u64() else {
        return (503, Value::Null);
    };
    (status as u16, result["body"].take())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rpc {
    method: String,
    #[serde(default)]
    input: Value,
}

fn dispatch(host: &dyn Host, event: &str, input: Value) -> Result<Value, Problem> {
    match event {
        "stream.handle" => streams::event(input).map_err(|_| FAILED),
        "plugin.tick" => {
            storage::tick(host)?;
            Ok(json!({}))
        }
        "plugin.stop" => {
            dial::stop(host)?;
            reset().then(|| json!({})).ok_or(FAILED)
        }
        "request.resume" => dial::resume(host, input),
        "http.handle" => http(host, serde_json::from_value(input).map_err(|_| INVALID)?),
        "rpc.handle" => {
            let req: Rpc = serde_json::from_value(input).map_err(|_| INVALID)?;
            if req.method.is_empty() || !(req.input.is_null() || req.input.is_object()) {
                return Err(INVALID);
            }
            rpc(host, &req.method, req.input)
        }
        _ => Err(NOT_FOUND),
    }
}

fn reply((status, body): (u16, Value)) -> Value {
    json!({"status":status,"body":body})
}

fn http(host: &dyn Host, req: Request) -> Result<Value, Problem> {
    if req.method.is_empty() || req.path.is_empty() || !(req.body.is_null() || req.body.is_object())
    {
        return Err(INVALID);
    }
    if !req.data.is_empty() || !req.upload.is_empty() {
        return Err(Problem(415, "HTTP_UNSUPPORTED_MEDIA_TYPE"));
    }
    if !req.query.is_empty()
        || (matches!(req.method.as_str(), "GET" | "DELETE")
            && req.body.as_object().is_some_and(|obj| !obj.is_empty()))
    {
        return Err(BAD);
    }
    let mut db = Database::load(host)?;
    let read_id = if req.method == "GET" {
        req.path.strip_prefix("/connections/")
    } else {
        None
    };
    db.ensure_ready(host, read_id)?;
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/catalog") => {
            db.reconcile_pending(host);
            db.publish(host);
            return streams::reply(host, &db.catalog).map_err(|e| Problem(e.0, FAILED.1));
        }
        ("POST", "/connections/test") => return db.test_connection(host, req.body),
        ("POST", "/connections") => db.save(host, None, req.body),
        ("DELETE", path) if path.starts_with("/tags/") => {
            let id = &path["/tags/".len()..];
            if !valid_id(id) {
                return Err(BAD);
            }
            db.remove_tag(host, id)
        }
        (method, path) => {
            let id = path.strip_prefix("/connections/").ok_or(NOT_FOUND)?;
            if !valid_id(id) {
                return Err(BAD);
            }
            let index = db.find(id)?;
            match method {
                "GET" => Ok((200, json!(db.catalog.connections[index]))),
                "PUT" => db.save(host, Some(index), req.body),
                "DELETE" => db.remove(host, index),
                _ => Err(NOT_FOUND),
            }
        }
    }
    .map(reply)
}

fn rpc(host: &dyn Host, method: &str, input: Value) -> Result<Value, Problem> {
    if !matches!(method, "get" | "dial") {
        return Err(NOT_FOUND);
    }
    let id = input["id"].as_str().filter(|id| valid_id(id)).ok_or(BAD)?;
    if method == "get" && input.as_object().is_none_or(|fields| fields.len() != 1) {
        return Err(BAD);
    }
    let mut db = Database::load(host)?;
    db.ensure_ready(host, (method == "get").then_some(id))?;
    let i = db.find(id)?;
    if method == "dial" {
        return db.dial_saved(host, i, input);
    }
    // The native desktop consumer only needs a version and the
    // selected endpoint. SSH has its own dial operation.
    let saved = &db.catalog.connections[i];
    let p = &saved.profile;
    let mut result = json!({"id":id,"type":p.kind,"revision":saved.updated_at});
    if matches!(p.kind, model::Kind::Rdp | model::Kind::Vnc) {
        result["host"] = json!(p.host);
        result["port"] = json!(p.port);
        result["domain"] = json!(p.domain);
        result["credentialId"] = json!(p.credential_id);
    }
    Ok(reply((200, result)))
}

#[cfg(test)]
mod tests;
