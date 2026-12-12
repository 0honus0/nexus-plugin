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
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

export_plugin!(
    "@nexus-terminal/workspace",
    &[
        "http.handle",
        "http.resume",
        "ws.handle",
        "stream.handle",
        "plugin.tick",
        "plugin.stop"
    ],
    dispatch
);

const FAILED: Problem = Problem(500, "WORKSPACE_OPERATION_FAILED");
type Reply = Result<Value, Problem>;

static SESSIONS: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);

fn valid_id(id: &str) -> bool {
    id.len() == 36 && uuid::Uuid::try_parse(id).is_ok()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn dispatch(host: &dyn Host, event: &str, input: Value) -> Reply {
    if event == "stream.handle" {
        return streams::event(input);
    }
    let mut registry = SESSIONS.lock().map_err(|_| FAILED)?;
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
            registry.stop(host);
            return streams::stop();
        }
        _ => Err(NOT_FOUND),
    };
    registry.flush(host);
    reply
}

#[cfg(test)]
mod tests;
