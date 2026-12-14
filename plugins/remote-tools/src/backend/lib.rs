//! Private RPC adapter for consumers holding live SSH handles.
mod archive;
mod status;

use nexus_plugin::{export_plugin, Host, Problem, Response, INTERNAL, INVALID, NOT_FOUND};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, TryLockError};

export_plugin!(
    "@nexus-terminal/remote-tools",
    &["rpc.handle", "plugin.stop"],
    dispatch,
    reset = reset
);

const SSH: &str = "@nexus-terminal/ssh";
const BAD: Problem = Problem(400, "SSH_INVALID_OPTIONS");
const UNAVAILABLE: Problem = Problem(503, "PLUGIN_DEPENDENCY_NOT_RUNNING");

#[derive(Default)]
struct Service {
    samples: HashMap<String, status::Sample>,
    pending_samples: HashSet<String>,
    archives: HashMap<String, archive::Task>,
    cleanup_unconfirmed: bool,
}

static SERVICE: LazyLock<Mutex<Service>> = LazyLock::new(Default::default);

fn reset() -> bool {
    let mut service = match SERVICE.try_lock() {
        Ok(service) => service,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    // Only plugin.stop may use host callbacks to cancel work owned by SSH.
    let old = std::mem::take(&mut *service);
    !SERVICE.is_poisoned()
        && old.archives.is_empty()
        && old.pending_samples.is_empty()
        && !old.cleanup_unconfirmed
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rpc {
    method: String,
    #[serde(default)]
    input: Value,
}

fn dispatch(host: &dyn Host, event: &str, input: Value) -> Result<Value, Problem> {
    SERVICE
        .lock()
        .map_err(|_| INTERNAL)?
        .dispatch(host, event, input)
}

impl Service {
    fn dispatch(&mut self, host: &dyn Host, event: &str, input: Value) -> Result<Value, Problem> {
        match event {
            "plugin.stop" => {
                self.close_archives(host, None);
                self.stop_sampling(host);
                Ok(json!({}))
            }
            "rpc.handle" => {
                let req: Rpc = serde_json::from_value(input).map_err(|_| INVALID)?;
                if req.method.is_empty() || !(req.input.is_null() || req.input.is_object()) {
                    return Err(INVALID);
                }
                let (status, body) = self.rpc(host, &req.method, req.input)?;
                let mut response = json!({"status":status});
                response["body"] = body;
                Ok(response)
            }
            _ => Err(NOT_FOUND),
        }
    }

    fn rpc(&mut self, host: &dyn Host, method: &str, input: Value) -> Response {
        let handle = nonempty(&input["handle"]).ok_or(BAD)?;
        match method {
            "status.poll" => return self.status(host, handle),
            "archive.start" | "archive.append" | "archive.poll" | "archive.close" => {
                return self.archive(host, method, input);
            }
            "ssh.close" | "status.close" => {
                if method == "ssh.close" {
                    self.close_archives(host, Some(handle));
                }
                return self.end_sampling(host, method, handle);
            }
            "transfer.start" | "transfer.poll" | "transfer.close" => {
                // Never pass caller-supplied credentials, commands or hosts to direct transfer.
                let keys: &[&str] = if method == "transfer.start" {
                    &["handle", "targetHandle", "method", "path", "destination"]
                } else {
                    &["handle", "id"]
                };
                if input.as_object().is_none_or(|m| m.len() != keys.len())
                    || keys.iter().any(|k| nonempty(&input[*k]).is_none())
                {
                    return Err(BAD);
                }
            }
            "sftp.stage.close" => {
                if input.as_object().is_none_or(|args| args.len() != 2)
                    || nonempty(&input["path"]).is_none()
                {
                    return Err(BAD);
                }
            }
            "ssh.state" | "shell.open" | "shell.poll" | "shell.input" | "shell.resize"
            | "shell.close" | "sftp.realpath" | "sftp.stat" | "sftp.readlink" | "sftp.symlink"
            | "sftp.stage.path" | "sftp.list" | "sftp.list.close" | "sftp.read" | "sftp.write"
            | "sftp.mkdir" | "sftp.remove" | "sftp.rename" | "sftp.chmod" | "sftp.chown"
            | "sftp.close" | "sftp.search" => {}
            _ => return Err(BAD),
        }
        ssh(host, method, input)
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn ssh(host: &dyn Host, method: &str, input: Value) -> Response {
    let mut request = json!({"pluginId":SSH,"method":method});
    request["input"] = input;
    let mut reply = host
        .invoke(c"plugin.call", request)
        .map_err(|_| UNAVAILABLE)?;
    let status = reply["status"]
        .as_u64()
        .filter(|v| (200..600).contains(v))
        .ok_or(UNAVAILABLE)?;
    Ok((status as u16, reply["body"].take()))
}

#[cfg(test)]
mod tests;
