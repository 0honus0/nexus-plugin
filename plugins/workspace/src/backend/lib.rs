//! Native workspace. The SDK serializes all callbacks of a loaded library.
//! Only owned session state and immutable output blocks survive a callback.
mod assets;
mod directory;
mod history;
mod sessions;
mod streams;
mod terminal;

use nexus_plugin::{export_plugin, Host, Problem, Request, INVALID, NOT_FOUND};
use serde_json::{json, Value};
use sessions::Registry;
use std::sync::{Mutex, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::{Uuid, Variant};

export_plugin!(
    "@nexus-terminal/workspace",
    &[
        "http.handle",
        "http.resume",
        "ws.handle",
        nexus_plugin::http::RESPONSE_BODY,
        "plugin.tick",
        "plugin.stop"
    ],
    dispatch,
    reset = reset
);

const FAILED: Problem = Problem(500, "WORKSPACE_OPERATION_FAILED");
type Reply = Result<Value, Problem>;

// None means registration only, or plugin.stop confirmed every close.
static SESSIONS: Mutex<Option<Registry>> = Mutex::new(None);

fn reset() -> bool {
    let mut sessions = match SESSIONS.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    // No host calls are possible after shutdown. Release any local data
    // left by a skipped stop, but refuse reuse without confirmed cleanup.
    let stopped = sessions.take().is_none();
    streams::reset() && stopped && !SESSIONS.is_poisoned()
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && Uuid::try_parse(id).is_ok_and(|v| {
            v.is_nil()
                || v.is_max()
                || (v.get_variant() == Variant::RFC4122 && (1..=8).contains(&v.get_version_num()))
        })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn dispatch(host: &dyn Host, event: &str, input: Value) -> Reply {
    if event == nexus_plugin::http::RESPONSE_BODY {
        return streams::event(host, input);
    }
    let mut sessions = SESSIONS.lock().map_err(|_| FAILED)?;
    let registry = sessions.get_or_insert_with(Registry::default);
    let reply = match event {
        "http.handle" => {
            let req: Request = serde_json::from_value(input).map_err(|_| INVALID)?;
            if req.method.is_empty()
                || req.path.is_empty()
                || !(req.body.is_null() || req.body.is_object())
            {
                return Err(INVALID);
            }
            if !req.upload.is_empty()
                && req.headers.get("content-type").is_some_and(|v| {
                    v.split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .eq_ignore_ascii_case("application/json")
                })
            {
                return Err(Problem(413, "HTTP_PAYLOAD_TOO_LARGE"));
            }
            if req.path != "/sessions" && !req.path.starts_with("/sessions/") {
                return assets::http(host, req);
            }
            registry.http(host, req)
        }
        "http.resume" => registry.resume(host, input),
        "ws.handle" => registry.socket(host, input),
        "plugin.tick" => {
            registry.tick(host);
            Ok(json!({}))
        }
        "plugin.stop" => {
            let closed = registry.stop(host);
            if !streams::reset() || !closed {
                return Err(FAILED);
            }
            *sessions = None;
            return Ok(json!({}));
        }
        _ => Err(NOT_FOUND),
    };
    registry.flush(host);
    reply
}

#[cfg(test)]
mod tests;
