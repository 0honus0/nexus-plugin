//! Saved SSH connections, status and remote file operations.
mod api;
mod archive;
mod dial;
mod protocol;
mod status;
use std::cell::RefCell;

use nexus_plugin::{export_plugin, Host, Problem, Response, INTERNAL, INVALID, NOT_FOUND};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, TryLockError};

export_plugin!(
    "@nexus-terminal/ssh-tools",
    &["rpc.handle", "request.resume", "plugin.stop"],
    dispatch,
    reset = reset
);

const BAD: Problem = Problem(400, "SSH_INVALID_OPTIONS");

#[derive(Default)]
struct Service {
    dials: dial::Pending,
    operations: HashMap<String, api::Operation>,
    samples: HashMap<String, status::Sample>,
    pending_samples: HashSet<String>,
    archives: HashMap<String, archive::Task>,
    cleanup_unconfirmed: bool,
}

// One lock, one provider and one stop/reset boundary per loaded plugin image.
#[derive(Default)]
struct Plugin {
    tools: Service,
    engine: RefCell<protocol::Engine>,
}
static PLUGIN: LazyLock<Mutex<Plugin>> = LazyLock::new(Default::default);

// Both borrows end when the current SDK callback returns. The background
// runtime has no access to the caller or its storage.
trait Context {
    fn sdk(&self) -> &dyn Host;
    fn ssh(&self, method: &str, input: Value) -> Response;
}

struct Invocation<'a> {
    sdk: &'a dyn Host,
    engine: &'a RefCell<protocol::Engine>,
}
impl Context for Invocation<'_> {
    fn sdk(&self) -> &dyn Host {
        self.sdk
    }
    fn ssh(&self, method: &str, input: Value) -> Response {
        let result = self.engine.borrow_mut().execute(self.sdk, method, input);
        // Preserve domain failures as structured results for the tool's
        // fingerprint, file, archive and sampling policies.
        match result {
            Err(Problem(status, code)) => Ok((status, json!({"code":code}))),
            reply => reply,
        }
    }
}

fn reset() -> bool {
    let mut plugin = match PLUGIN.try_lock() {
        Ok(service) => service,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    let old = std::mem::take(&mut plugin.tools);
    plugin.engine.get_mut().stop()
        && !PLUGIN.is_poisoned()
        && old.dials.idle()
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
    let mut plugin = PLUGIN.lock().map_err(|_| INTERNAL)?;
    let Plugin { tools, engine } = &mut *plugin;
    if event == "plugin.stop" {
        engine.get_mut().begin_stop();
    }
    let result = tools.dispatch(&Invocation { sdk: host, engine }, event, input);
    if event == "plugin.stop" && !engine.get_mut().stop() {
        return Err(INTERNAL);
    }
    result
}

impl Service {
    fn dispatch(
        &mut self,
        host: &dyn Context,
        event: &str,
        input: Value,
    ) -> Result<Value, Problem> {
        match event {
            "request.resume" => self.dials.resume(host, input),
            "plugin.stop" => {
                self.dials.stop(host);
                self.close_archives(host, None);
                self.stop_sampling(host);
                self.operations.clear();
                for (_, session) in std::mem::take(&mut self.dials.sessions) {
                    self.cleanup_unconfirmed |= !matches!(
                        host.ssh("ssh.close", json!({"handle":session.handle})),
                        Ok((200, _))
                    );
                }
                Ok(json!({}))
            }
            "rpc.handle" => {
                let req: Rpc = serde_json::from_value(input).map_err(|_| INVALID)?;
                if req.method.is_empty() || !(req.input.is_null() || req.input.is_object()) {
                    return Err(INVALID);
                }
                match req.method.as_str() {
                    "session.open" | "connection.test" => {
                        return self
                            .dials
                            .start(host, req.input, req.method == "connection.test")
                    }
                    "session.confirm" => return self.dials.confirm(host, req.input),
                    _ => {}
                }
                let (status, body) = self.tool(host, &req.method, req.input)?;
                let mut response = json!({"status":status});
                response["body"] = body;
                Ok(response)
            }
            _ => Err(NOT_FOUND),
        }
    }

    fn run(&mut self, host: &dyn Context, method: &str, input: Value) -> Response {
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
            | "sftp.stage.cancel" | "sftp.stage.write" | "sftp.stage.poll" | "sftp.stage.path"
            | "sftp.list" | "sftp.list.close" | "sftp.read.close" | "sftp.read" | "sftp.write"
            | "sftp.mkdir" | "sftp.remove" | "sftp.rename" | "sftp.chmod" | "sftp.chown"
            | "sftp.close" | "sftp.search" => {}
            _ => return Err(BAD),
        }
        host.ssh(method, input)
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests;
