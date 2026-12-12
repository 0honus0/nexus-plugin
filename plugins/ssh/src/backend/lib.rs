//! Process-local SSH sessions. Only the synchronous RPC invocation borrows the
//! host callback. A plugin image owns its runtime and drains it on plugin.stop.
mod archive;
mod channel;
mod connect;
mod direct;
mod files;
mod terminal;
mod transport;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use channel::{Client, Purpose};
use connect::Verifier;
use nexus_plugin::{export_plugin, Host, Problem, Response, INTERNAL, NOT_FOUND};
use russh::{client, Channel, Disconnect};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tokio::{
    runtime::{Builder, Runtime},
    time::timeout,
};
use tokio_util::sync::DropGuard;

export_plugin!(
    "@nexus-terminal/ssh",
    &["rpc.handle", "plugin.stop"],
    dispatch,
    reset = reset
);

type Session = Channel<client::Msg>;
const INVALID: Problem = Problem(400, "SSH_INVALID_OPTIONS");
const CANCELLED: Problem = Problem(409, "SSH_OPERATION_CANCELLED");
const CHANNEL: Problem = Problem(502, "SSH_CHANNEL_FAILED");
const TIMEOUT: Problem = Problem(504, "SSH_CONNECTION_TIMEOUT");
const CHANNEL_WAIT: Duration = Duration::from_secs(15);

fn token() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("system random unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

fn quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\"'\"'"))
}

fn cancelled(host: &dyn Host) -> bool {
    !host
        .invoke(c"request.cancelled", json!({}))
        .is_ok_and(|v| v["cancelled"] == false)
}

#[derive(Clone)]
struct Peer {
    host: String,
    port: u16,
    user: String,
    key: String,
    indirect: bool,
}

struct Connection {
    client: Arc<Client>,
    peer: Peer,
    jump: Option<String>,
    latency_ms: u64,
    transport: DropGuard,
    files: files::Files,
    archives: archive::Archives,
    terminals: terminal::Terminals,
}

#[derive(Default)]
struct Provider {
    connecting: connect::Jobs,
    connections: HashMap<String, Connection>,
    transfers: direct::Transfers,
}

#[derive(Deserialize)]
struct Rpc {
    method: String,
    input: Value,
}

enum Instance {
    Idle,
    Running(Box<(Runtime, Provider)>),
    Retired,
}

static INSTANCE: Mutex<Instance> = Mutex::new(Instance::Idle);
const THREAD_WAIT: Duration = Duration::from_secs(2);

impl Instance {
    fn stop(&mut self, wait: Duration) -> bool {
        if matches!(self, Self::Idle) {
            return true;
        }
        let Self::Running(active) = std::mem::replace(self, Self::Retired) else {
            return false;
        };
        let (runtime, mut provider) = *active;
        // Leave room for the thread join inside the host's five-second stop budget.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let drained = runtime.block_on(async move {
            timeout(Duration::from_secs(4), provider.stop())
                .await
                .is_ok()
        });
        let wait = wait.min(deadline.saturating_duration_since(std::time::Instant::now()));
        if !shutdown(runtime, wait) || !drained {
            return false;
        }
        *self = Self::Idle;
        true
    }
}

// Tokio's shutdown_timeout does not report whether a blocking worker survived.
// Drop the runtime on a joinable thread and require positive acknowledgment.
// Hand off ownership only after spawning, so a spawn error cannot block the host
// dropping a runtime that still has tasks in the blocking pool.
fn shutdown(runtime: Runtime, wait: Duration) -> bool {
    let (send, receive) = mpsc::channel::<Runtime>();
    let (finished, completion) = mpsc::channel();
    let worker = thread::Builder::new()
        .name("nexus-ssh-stop".into())
        .spawn(move || {
            if let Ok(runtime) = receive.recv() {
                drop(runtime);
                let _ = finished.send(());
            }
        });
    let Ok(worker) = worker else {
        runtime.shutdown_background();
        return false;
    };
    if let Err(err) = send.send(runtime) {
        err.0.shutdown_background();
        return false;
    }
    completion.recv_timeout(wait).is_ok() && worker.join().is_ok()
}

fn reset() -> bool {
    match INSTANCE.lock() {
        Ok(mut slot) => slot.stop(THREAD_WAIT),
        Err(poisoned) => {
            poisoned.into_inner().stop(THREAD_WAIT);
            false
        }
    }
}

fn dispatch(host: &dyn Host, method: &str, input: Value) -> Result<Value, Problem> {
    if method == "plugin.stop" {
        return reset().then(|| json!({})).ok_or(INTERNAL);
    }
    let mut slot = INSTANCE.lock().map_err(|_| INTERNAL)?;
    if method != "rpc.handle" {
        return Err(NOT_FOUND);
    }
    let rpc: Rpc = serde_json::from_value(input).map_err(|_| INVALID)?;
    if !rpc.input.is_object() {
        return Err(INVALID);
    }
    if matches!(*slot, Instance::Idle) {
        let runtime = Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("nexus-ssh")
            .build()
            .map_err(|_| INTERNAL)?;
        *slot = Instance::Running(Box::new((runtime, Provider::default())));
    }
    let Instance::Running(active) = &mut *slot else {
        return Err(INTERNAL);
    };
    let (runtime, provider) = active.as_mut();
    let (status, body) = runtime.block_on(provider.call(host, &rpc.method, rpc.input))?;
    Ok(json!({"status":status,"body":body}))
}

impl Provider {
    async fn stop(&mut self) {
        self.connecting.clear();
        // Close a destination before the jump it owns, so queued remote
        // cleanup still has a live route to the destination.
        let upstream: HashSet<_> = self
            .connections
            .values()
            .filter_map(|c| c.jump.as_ref())
            .collect();
        let leaves: Vec<_> = self
            .connections
            .keys()
            .filter(|id| !upstream.contains(*id))
            .cloned()
            .collect();
        for id in leaves {
            self.disconnect(id).await;
        }
    }

    async fn disconnect(&mut self, handle: String) {
        // Each successful jump owns its upstream handle. The loop also tolerates
        // an already disconnected upstream without recursion or double release.
        let mut next = Some(handle);
        while let Some(id) = next {
            self.connecting.cancel_upstream(&id);
            self.transfers.close(&id).await;
            let Some(mut conn) = self.connections.remove(&id) else {
                break;
            };
            next = conn.jump.take();
            conn.archives.close().await;
            conn.terminals.close().await;
            conn.files.close().await;
            let _ = timeout(
                Duration::from_secs(1),
                conn.client
                    .handle
                    .disconnect(Disconnect::ByApplication, "", ""),
            )
            .await;
            drop(conn.transport);
        }
    }

    async fn call(&mut self, host: &dyn Host, method: &str, input: Value) -> Response {
        if method == "key.validate" {
            return connect::validate(input);
        }
        if matches!(
            method,
            "ssh.connect" | "ssh.connect.poll" | "ssh.connect.close"
        ) {
            return self.connect(host, method, input);
        }
        let handle = input["handle"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(INVALID)?
            .to_owned();
        match method {
            "ssh.close" => {
                self.disconnect(handle).await;
                return Ok((200, json!({})));
            }
            "ssh.state" => {
                return Ok((
                    200,
                    match self.connections.get(&handle) {
                        Some(c) if !c.client.is_closed() => {
                            json!({"state":"connected","latencyMs":c.latency_ms})
                        }
                        _ => json!({"state":"closed"}),
                    },
                ))
            }
            _ => {}
        }
        if !method.ends_with(".close") && cancelled(host) {
            return Err(CANCELLED);
        }
        if method.starts_with("transfer.") {
            return self.transfers.call(&self.connections, method, input).await;
        }
        let c = self
            .connections
            .get_mut(&handle)
            .ok_or(Problem(404, "SSH_CONNECTION_CLOSED"))?;
        if c.client.is_closed() && method != "shell.poll" && !method.ends_with(".close") {
            return Err(Problem(409, "SSH_CONNECTION_CLOSED"));
        }
        if method.starts_with("sftp.") {
            return c.files.call(&c.client, method, input, host).await;
        }
        if method.starts_with("archive.") {
            return c.archives.call(c.client.clone(), method, input).await;
        }
        if matches!(method, "status.poll" | "status.close") || method.starts_with("shell.") {
            return c.terminals.call(&c.client, method, input, host).await;
        }
        Err(INVALID)
    }
}

#[cfg(test)]
mod tests;
