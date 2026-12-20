//! Transfers run on the source peer. The file manager alone publishes the
//! staged destination after it has accepted the result of transfer.close.
mod command;
mod job;
#[cfg(test)]
mod tests;

use crate::protocol::{files, token, Client, Connection, INVALID};
use nexus_plugin::{Problem, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{
    sync::watch,
    task::{JoinHandle, JoinSet},
    time::{timeout_at, Instant},
};
use tokio_util::sync::CancellationToken;

const UNKNOWN: Problem = Problem(409, "OPERATION_OUTCOME_UNKNOWN");
const DISCONNECTED: Problem = Problem(409, "SSH_CONNECTION_CLOSED");
const CLEANUP: Duration = Duration::from_secs(4);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    handle: String,
    target_handle: String,
    method: String,
    path: String,
    destination: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ticket {
    handle: String,
    id: String,
}

fn unavailable() -> Response {
    Ok((200, json!({"state":"unavailable","bytes":0})))
}

fn closed() -> Response {
    Ok((200, json!({"state":"closed"})))
}

struct Job {
    request: Arc<Request>,
    target: Weak<Client>,
    cancel: CancellationToken,
    state: watch::Receiver<Response>,
    worker: JoinHandle<()>,
}

impl Job {
    fn result(&self) -> Response {
        let current = self.state.borrow();
        match &*current {
            Ok((_, body)) if body["state"] == "running" && self.worker.is_finished() => {
                Err(UNKNOWN)
            }
            Ok(data) => Ok(data.clone()),
            Err(e) => Err(Problem(e.0, e.1)),
        }
    }

    async fn stop(mut self, deadline: Instant, disconnect: bool) -> Response {
        self.cancel.cancel();
        match timeout_at(deadline, &mut self.worker).await {
            Ok(Ok(())) => (),
            Ok(Err(_)) => return Err(UNKNOWN),
            Err(_) => {
                self.worker.abort();
                let _ = self.worker.await;
                return Err(UNKNOWN);
            }
        }
        match self.result() {
            Ok((status, body)) if body["state"] == "copied" => {
                if !disconnect {
                    return Ok((status, body));
                }
                // An endpoint closed before handoff. Reclaim only our own
                // confirmed rename; a preexisting destination is never ours.
                if let Some(target) = self.target.upgrade() {
                    let _ = timeout_at(deadline, async {
                        if let Ok(to) = files::open(&target).await {
                            let _ = files::remove_tree(&to, &self.request.destination, true).await;
                            let _ = to.close().await;
                        }
                    })
                    .await;
                }
                closed()
            }
            Err(e) if e == UNKNOWN => Err(UNKNOWN),
            _ => closed(),
        }
    }
}

#[derive(Default)]
pub(in crate::protocol) struct Transfers {
    jobs: HashMap<String, Job>,
}

impl Transfers {
    pub(in crate::protocol) async fn call(
        &mut self,
        connections: &HashMap<String, Connection>,
        method: &str,
        input: Value,
    ) -> Response {
        if method == "transfer.start" {
            return self.start(
                connections,
                serde_json::from_value(input).map_err(|_| INVALID)?,
            );
        }
        let ticket: Ticket = serde_json::from_value(input).map_err(|_| INVALID)?;
        if ticket.handle.is_empty()
            || ticket.id.is_empty()
            || !matches!(method, "transfer.poll" | "transfer.close")
        {
            return Err(INVALID);
        }
        let Some(job) = self
            .jobs
            .get(&ticket.id)
            .filter(|j| j.request.handle == ticket.handle)
        else {
            return if method == "transfer.close" {
                closed()
            } else {
                Err(UNKNOWN)
            };
        };
        if method == "transfer.poll" {
            return job.result();
        }
        let request = job.request.clone();
        let result = self
            .jobs
            .remove(&ticket.id)
            .ok_or(UNKNOWN)?
            .stop(Instant::now() + CLEANUP, false)
            .await?;
        // Only an acknowledged handoff transfers ownership to the target
        // connection. The worker owns its private staging area until then.
        if result.1["state"] == "copied" {
            if let Some(target) = connections.get(&request.target_handle) {
                target.files.adopt_copy(&request.destination);
            }
        }
        Ok(result)
    }

    fn start(&mut self, connections: &HashMap<String, Connection>, r: Request) -> Response {
        if r.handle.is_empty()
            || r.target_handle.is_empty()
            || !matches!(r.method.as_str(), "auto" | "rsync" | "scp" | "local")
            || r.method == "local" && r.handle != r.target_handle
            || !files::mutable_path(&r.path)
            || !files::mutable_path(&r.destination)
            || !files::copy_stage(&r.destination)
        {
            return Err(INVALID);
        }
        let source = connections.get(&r.handle).ok_or(DISCONNECTED)?;
        let target = connections.get(&r.target_handle).ok_or(DISCONNECTED)?;
        if source.client.is_closed() || target.client.is_closed() {
            return Err(DISCONNECTED);
        }
        if (r.method != "local"
            && (r.handle == r.target_handle || !command::supported(&target.peer)))
            || r.path.contains(char::is_control)
            || r.destination.contains(char::is_control)
        {
            return unavailable();
        }
        let request = Arc::new(r);
        let cancel = CancellationToken::new();
        let (report, state) = watch::channel(Ok((200, json!({"state":"running","bytes":0}))));
        let worker = tokio::spawn(job::run(
            request.clone(),
            source.client.clone(),
            target.client.clone(),
            target.peer.clone(),
            cancel.clone(),
            report,
        ));
        let id = token();
        self.jobs.insert(
            id.clone(),
            Job {
                request,
                target: Arc::downgrade(&target.client),
                cancel,
                state,
                worker,
            },
        );
        Ok((202, json!({"state":"running","id":id})))
    }

    pub(in crate::protocol) async fn close(&mut self, handle: &str) {
        let deadline = Instant::now() + CLEANUP;
        let mut draining = JoinSet::new();
        for (_, job) in self.jobs.extract_if(|_, job| {
            job.request.handle == handle || job.request.target_handle == handle
        }) {
            job.cancel.cancel();
            draining.spawn(job.stop(deadline, true));
        }
        while draining.join_next().await.is_some() {}
    }
}
