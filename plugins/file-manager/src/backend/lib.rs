use nexus_plugin::{export_plugin, Host, Problem, Request, Response, INTERNAL, INVALID, NOT_FOUND};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const CONFLICT: Problem = Problem(409, "WORKSPACE_CONFLICT");
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preferences {
    confirm_deletion: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Favorite {
    id: String,
    version: u64,
    name: String,
    path: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    last_used_at: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    name: String,
    path: String,
}

fn parse_input(body: Value) -> Result<Input, Problem> {
    if !body.is_object() {
        return Err(INVALID);
    }
    let mut data: Input = serde_json::from_value(body).map_err(|_| INVALID)?;
    // Match JS trim and Zod string lengths, including astral Unicode characters.
    data.name = data
        .name
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .to_owned();
    if data.name.is_empty()
        || data.name.encode_utf16().count() > 120
        || data.path.is_empty()
        || data.path.encode_utf16().count() > 4096
        || data.path.contains('\0')
    {
        return Err(INVALID);
    }
    Ok(data)
}

fn favorites(host: &dyn Host) -> Result<Vec<Favorite>, Problem> {
    match host.storage().get("favorites")? {
        Value::Null => Ok(Vec::new()),
        value => serde_json::from_value(value).map_err(|_| INTERNAL),
    }
}

fn valid_id(id: &str) -> Result<(), Problem> {
    let value = Uuid::parse_str(id).map_err(|_| INVALID)?;
    if id.len() == 36
        && (value.is_nil()
            || value.is_max()
            || (matches!(value.get_variant(), uuid::Variant::RFC4122)
                && (1..=8).contains(&value.get_version_num())))
    {
        Ok(())
    } else {
        Err(INVALID)
    }
}

fn version(input: Option<u64>) -> Result<u64, Problem> {
    input
        .filter(|v| (1..=MAX_SAFE_INTEGER).contains(v))
        .ok_or(INVALID)
}

fn current(items: &[Favorite], id: &str, expected: u64) -> Result<usize, Problem> {
    valid_id(id)?;
    items
        .iter()
        .position(|f| f.id == id && f.version == expected)
        .ok_or(CONFLICT)
}

fn valid_toolbar(preferences: &Value) -> bool {
    preferences
        .as_object()
        .is_some_and(|fields| fields.len() == 2)
        && valid_tool_ids(&preferences["order"])
        && valid_tool_ids(&preferences["hidden"])
}

fn valid_tool_ids(ids: &Value) -> bool {
    let mut seen = std::collections::HashSet::new();
    ids.as_array().is_some_and(|items| {
        items.len() <= 64
            && items.iter().all(|item| {
                item.as_str().is_some_and(|id| {
                    (1..=64).contains(&id.len())
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                        && seen.insert(id)
                })
            })
    })
}

fn handle(host: &dyn Host, req: Request) -> Response {
    let mut body = req.body;
    let empty = body.is_null() || body.as_object().is_some_and(|m| m.is_empty());
    let segments: Vec<_> = req.path.split('/').collect();
    let route = (req.method.as_str(), segments.as_slice());
    if !req.query.is_empty() && !matches!(route, ("DELETE", ["", "favorites", _])) {
        return Err(INVALID);
    }

    match route {
        ("GET", ["", "preferences", "toolbar"]) => {
            if !empty {
                return Err(INVALID);
            }
            let toolbar = host.storage().get("preferences.toolbarLayout")?;
            if toolbar.is_null() {
                return Ok((200, json!({"order": [], "hidden": []})));
            }
            if !valid_toolbar(&toolbar) {
                return Err(INTERNAL);
            }
            return Ok((200, toolbar));
        }
        ("PUT", ["", "preferences", "toolbar"]) => {
            if !valid_toolbar(&body) {
                return Err(INVALID);
            }
            host.storage().set("preferences.toolbarLayout", &body)?;
            return Ok((200, body));
        }
        ("GET", ["", "preferences"]) if empty => {
            let prefs = match host.storage().get("preferences")? {
                Value::Null => Preferences {
                    confirm_deletion: true,
                },
                value => serde_json::from_value(value).map_err(|_| INTERNAL)?,
            };
            return Ok((200, json!(prefs)));
        }
        ("PUT", ["", "preferences"]) => {
            if !body.is_object() {
                return Err(INVALID);
            }
            let prefs: Preferences = serde_json::from_value(body).map_err(|_| INVALID)?;
            let value = json!(prefs);
            host.storage().set("preferences", &value)?;
            return Ok((200, value));
        }
        ("GET", ["", "favorites"]) if empty => {
            return Ok((200, json!({"items":favorites(host)?})));
        }
        ("GET", ["", "preferences" | "favorites"]) => return Err(INVALID),
        (_, ["", "favorites", ..]) => (),
        _ => return Err(NOT_FOUND),
    }

    let mut items = favorites(host)?;
    match route {
        ("POST", ["", "favorites"]) => {
            let input = parse_input(body)?;
            items.push(Favorite {
                name: input.name,
                path: input.path,
                id: host.uuid()?,
                version: 1,
                last_used_at: None,
            });
        }
        ("PUT", ["", "favorites", id]) => {
            let expected = version(
                body.as_object_mut()
                    .and_then(|m| m.remove("version"))
                    .and_then(|value| value.as_u64()),
            )?;
            let input = parse_input(body)?;
            let i = current(&items, id, expected)?;
            let item = &mut items[i];
            item.version = expected
                .checked_add(1)
                .filter(|v| *v <= MAX_SAFE_INTEGER)
                .ok_or(CONFLICT)?;
            item.name = input.name;
            item.path = input.path;
        }
        ("DELETE", ["", "favorites", id]) => {
            if !empty || req.query.len() != 1 {
                return Err(INVALID);
            }
            let expected = version(req.query.get("version").and_then(|v| v.parse().ok()))?;
            let i = current(&items, id, expected)?;
            items.remove(i);
        }
        ("POST", ["", "favorites", id, "use"]) => {
            if !empty {
                return Err(INVALID);
            }
            valid_id(id)?;
            if let Some(item) = items.iter_mut().find(|item| item.id == *id) {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| INTERNAL)?;
                item.last_used_at = Some(now.as_millis() as u64);
            } else {
                return Ok((200, json!({"items":items})));
            }
        }
        _ => return Err(NOT_FOUND),
    }
    let value = serde_json::to_value(items).map_err(|_| INTERNAL)?;
    host.storage().set("favorites", &value)?;
    Ok((200, json!({"items":value})))
}

#[cfg(test)]
mod tests;

mod archive;
mod codec;
mod direct;
mod remote;
mod runtime;
mod stream;
mod text_file;
mod transfer;
mod tree;
mod uploads;

use runtime::{dispatch, reset};

export_plugin!(
    "@nexus-terminal/file-manager",
    &[
        "http.handle",
        "ws.handle",
        "request.resume",
        nexus_plugin::http::RESPONSE_BODY,
        "plugin.tick",
        "plugin.stop"
    ],
    dispatch,
    reset = reset
);

type ResultValue = Result<Value, Problem>;
const FAILED: Problem = Problem(502, "WORKSPACE_OPERATION_FAILED");
const REMOTE_UNAVAILABLE: Problem = Problem(503, FAILED.1);
const EXISTS: Problem = Problem(409, "WORKSPACE_FILE_EXISTS");
const INVALID_FILE: Problem = Problem(400, "WORKSPACE_INVALID_REQUEST");
const MISSING: Problem = Problem(404, "WORKSPACE_SESSION_NOT_FOUND");
const METHOD_UNAVAILABLE: Problem = Problem(409, "WORKSPACE_TRANSFER_METHOD_UNAVAILABLE");
const SOURCE_CHANGED: Problem = Problem(409, "WORKSPACE_TRANSFER_SOURCE_CHANGED");
const UNKNOWN: Problem = Problem(409, "WORKSPACE_TRANSFER_UNKNOWN");
const SIZE_MISMATCH: Problem = Problem(400, "WORKSPACE_TRANSFER_SIZE_MISMATCH");

// After dispatch, a lost reply cannot prove that a remote write never ran.
fn dispatch_error(err: Problem) -> Problem {
    if err == INTERNAL || err == REMOTE_UNAVAILABLE || err.1 == "WORKSPACE_SESSION_DISCONNECTED" {
        UNKNOWN
    } else {
        err
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn reply(status: u16, body: Value) -> Value {
    json!({"status":status,"body":body})
}
fn empty_reply() -> Value {
    reply(204, Value::Null)
}
fn text(v: &Value) -> Result<&str, Problem> {
    v.as_str().filter(|s| !s.is_empty()).ok_or(INVALID_FILE)
}
fn path(v: &str) -> Result<&str, Problem> {
    if v.is_empty() || v.contains('\0') || v.encode_utf16().count() > 4096 {
        Err(INVALID_FILE)
    } else {
        Ok(v)
    }
}
fn path_value(v: &Value) -> Result<&str, Problem> {
    path(text(v)?)
}
fn paths(input: &Value) -> Result<Vec<String>, Problem> {
    let a = input["paths"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or(INVALID_FILE)?;
    a.iter().map(|v| path_value(v).map(str::to_owned)).collect()
}
fn filename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}
fn parent(path: &str) -> &str {
    match path.trim_end_matches('/').rsplit_once('/') {
        Some(("", _)) => "/",
        Some((dir, _)) => dir,
        None => ".",
    }
}
fn join(dir: &str, base: &str) -> String {
    format!("{}/{}", dir.trim_end_matches('/'), base)
}

fn trim_history(items: &mut Vec<String>) {
    items.truncate(2000);
    // storage.set limits the whole JSON request, including escapes and commas.
    let envelope = br#"{"key":"path-history","value":[]}"#;
    let mut budget = stream::InlineBudget((1 << 20) - envelope.len());
    for (index, entry) in items.iter().enumerate() {
        if index != 0 {
            budget.0 = budget.0.saturating_sub(1);
        }
        if serde_json::to_writer(&mut budget, entry).is_err() {
            items.truncate(index);
            break;
        }
    }
}

fn history(host: &dyn Host, req: &Request) -> ResultValue {
    let mut items: Vec<String> = match host.storage().get("path-history")? {
        Value::Null => vec![],
        value => serde_json::from_value(value).map_err(|_| INTERNAL)?,
    };
    match req.method.as_str() {
        "GET" => return Ok(reply(200, json!({"paths":items}))),
        "POST" | "DELETE" => {
            let path = match (req.query.get("path"), req.body.get("path")) {
                (Some(s), None) if req.method == "DELETE" => path(s)?,
                (None, Some(s)) if req.method == "POST" => path_value(s)?,
                _ => return Err(INVALID_FILE),
            };
            items.retain(|v| v != path);
            if req.method == "POST" {
                items.insert(0, path.into());
                trim_history(&mut items);
            }
            host.storage().set("path-history", &json!(items))?;
        }
        _ => return Err(NOT_FOUND),
    }
    Ok(empty_reply())
}

#[cfg(test)]
mod integration;
