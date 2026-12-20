//! Per-connection archive jobs. No host callback escapes the initiating RPC.
mod listing;
mod process;
#[cfg(test)]
mod tests;

use crate::protocol::INVALID;
use nexus_plugin::{Problem, Response};
use process::Endpoint;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

const UNSAFE: Problem = Problem(400, "SSH_ARCHIVE_UNSAFE");
const FAILED: Problem = Problem(502, "SSH_ARCHIVE_FAILED");
const MISSING: Problem = Problem(400, "SSH_ARCHIVE_TOOL_MISSING");
const PASSWORD_REQUIRED: Problem = Problem(400, "SSH_ARCHIVE_PASSWORD_REQUIRED");
const BAD_PASSWORD: Problem = Problem(400, "SSH_ARCHIVE_PASSWORD_INVALID");
const UNKNOWN: Problem = Problem(409, "OPERATION_OUTCOME_UNKNOWN");
type Result<T> = std::result::Result<T, Problem>;

#[derive(Default)]
pub(in crate::protocol) struct Archives {
    jobs: HashMap<String, Job>,
}

enum Job {
    Collecting(Request),
    Running {
        progress: Arc<Progress>,
        worker: JoinHandle<Result<()>>,
    },
}

struct Progress {
    stage: String,
    artifact: String,
    bytes: AtomicU64,
    ready: AtomicBool,
    release: CancellationToken,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Input {
    #[serde(rename = "handle")]
    _handle: String,
    #[serde(rename = "overwrite")]
    _overwrite: bool,
    archive: String,
    destination: String,
    paths: Vec<String>,
    format: String,
    more: bool,
    password: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    #[serde(default, rename = "handle")]
    _handle: String,
    job: String,
    paths: Vec<String>,
    more: bool,
}

struct Request {
    source: String,
    destination: String,
    archive: String,
    paths: Vec<Arc<str>>,
    names: HashSet<Arc<str>>,
    format: String,
    password: Zeroizing<String>,
}

fn relative(name: &str) -> bool {
    !name.contains('\\')
        && !name.chars().any(char::is_control)
        && name.split('/').all(|s| !matches!(s, "" | "." | ".."))
}

fn absolute(name: &str) -> bool {
    name.len() <= 4096 && (name == "/" || name.strip_prefix('/').is_some_and(relative))
}

fn split(path: &str) -> Result<(&str, &str)> {
    let (dir, name) = path.rsplit_once('/').ok_or(UNSAFE)?;
    if !absolute(path) || name.is_empty() {
        return Err(UNSAFE);
    }
    Ok((if dir.is_empty() { "/" } else { dir }, name))
}

impl Request {
    fn new(create: bool, input: Input) -> Result<Self> {
        let password = Zeroizing::new(input.password);
        if !password.is_empty() && (input.format != "zip" || password.chars().any(char::is_control))
        {
            return Err(BAD_PASSWORD);
        }
        if !matches!(input.format.as_str(), "zip" | "tar.gz" | "tar.bz2")
            || !absolute(&input.destination)
        {
            return Err(UNSAFE);
        }
        let mut request = Self {
            source: input.archive.clone(),
            destination: input.destination,
            archive: input.archive,
            paths: Vec::new(),
            names: HashSet::new(),
            format: input.format,
            password,
        };
        if create {
            if !request.archive.is_empty() || request.destination == "/" {
                return Err(UNSAFE);
            }
            request.append(input.paths)?;
        } else {
            split(&request.archive)?;
            if !input.paths.is_empty() || input.more {
                return Err(UNSAFE);
            }
        }
        Ok(request)
    }

    fn append(&mut self, paths: Vec<String>) -> Result<()> {
        if paths.is_empty() {
            return Err(UNSAFE);
        }
        for path in paths {
            let (parent, name) = split(&path)?;
            if self.source.is_empty() {
                self.source = parent.to_owned();
            }
            let name: Arc<str> = name.into();
            if self.source != parent
                || self
                    .destination
                    .strip_prefix(&path)
                    .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
                || !self.names.insert(name.clone())
            {
                return Err(UNSAFE);
            }
            self.paths.push(name);
        }
        Ok(())
    }

    fn start(mut self, client: Endpoint) -> Result<Job> {
        let parent = if self.archive.is_empty() {
            split(&self.destination)?.0
        } else {
            &self.destination
        };
        let mut random = [0u8; 26];
        getrandom::fill(&mut random).map_err(|_| FAILED)?;
        let suffix: String = random
            .iter()
            .map(|byte| b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(byte & 31) as usize] as char)
            .collect();
        let stage = format!("{}/.nexus-{suffix}", parent.trim_end_matches('/'));
        let artifact = if self.archive.is_empty() {
            format!("{stage}/packed.{}", self.format)
        } else {
            format!("{stage}/output")
        };
        if !absolute(&artifact) || stage == self.destination || stage == self.archive {
            return Err(UNSAFE);
        }
        self.names = HashSet::new();
        let progress = Arc::new(Progress {
            stage,
            artifact,
            bytes: AtomicU64::new(0),
            ready: AtomicBool::new(false),
            release: CancellationToken::new(),
        });
        let worker = tokio::spawn(process::run(client, self, progress.clone()));
        Ok(Job::Running { progress, worker })
    }
}

impl Archives {
    pub(in crate::protocol) async fn call(
        &mut self,
        client: Arc<crate::protocol::Client>,
        method: &str,
        input: Value,
    ) -> Response {
        self.dispatch(Endpoint::Ssh(client), method, input).await
    }

    async fn dispatch(&mut self, client: Endpoint, method: &str, input: Value) -> Response {
        let mut id = input["job"].as_str().unwrap_or_default().to_owned();
        let (request, more) = match method {
            "archive.job.close" => {
                if id.is_empty()
                    || input
                        .as_object()
                        .is_none_or(|v| v.keys().any(|k| !matches!(k.as_str(), "job" | "handle")))
                {
                    return Err(INVALID);
                }
                return self.release(&id).await;
            }
            "archive.poll" => return self.poll(&id).await,
            "archive.create" | "archive.extract" => {
                // A finished worker may still hold a cleanup error for its owner's
                // next close poll. Only release() or disconnect consumes that result.
                let input: Input = serde_json::from_value(input).map_err(|_| UNSAFE)?;
                id = crate::protocol::token();
                let more = input.more;
                (Request::new(method == "archive.create", input)?, more)
            }
            "archive.append" => {
                let part: Batch = serde_json::from_value(input).map_err(|_| INVALID)?;
                if !matches!(self.jobs.get(&part.job), Some(Job::Collecting(_))) {
                    return Err(INVALID);
                }
                let Some(Job::Collecting(mut request)) = self.jobs.remove(&id) else {
                    return Err(INVALID);
                };
                request.append(part.paths)?;
                (request, part.more)
            }
            _ => return Err(INVALID),
        };
        let job = if more {
            Job::Collecting(request)
        } else {
            request.start(client)?
        };
        self.jobs.insert(id.clone(), job);
        Ok((200, json!({"job":id})))
    }

    async fn poll(&mut self, id: &str) -> Response {
        let Some(Job::Running { progress, worker }) = self.jobs.get(id) else {
            return Err(INVALID);
        };
        if progress.release.is_cancelled() {
            return Err(INVALID);
        }
        if worker.is_finished() {
            let Some(Job::Running { worker, .. }) = self.jobs.remove(id) else {
                return Err(INVALID);
            };
            worker.await.map_err(|_| UNKNOWN)??;
            return Err(UNKNOWN);
        }
        let bytes = progress.bytes.load(Ordering::Relaxed);
        if progress.ready.load(Ordering::Acquire) {
            // Only a live worker on this connection can supply the publication paths.
            Ok((
                200,
                json!({"job":id,"executed":true,"stage":progress.stage,"artifact":progress.artifact,"bytes":bytes}),
            ))
        } else {
            Ok((200, json!({"job":id,"pending":true,"bytes":bytes})))
        }
    }

    async fn release(&mut self, id: &str) -> Response {
        if let Some(Job::Running { worker, progress }) = self.jobs.get(id) {
            progress.release.cancel();
            if !worker.is_finished() {
                return Ok((200, json!({"pending":true})));
            }
        }
        if let Some(Job::Running { worker, .. }) = self.jobs.remove(id) {
            worker.await.map_err(|_| UNKNOWN)??;
        }
        Ok((200, json!({})))
    }

    pub(in crate::protocol) async fn close(&mut self) {
        for job in self.jobs.values() {
            if let Job::Running { progress, .. } = job {
                progress.release.cancel()
            }
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        for (_, job) in self.jobs.drain() {
            if let Job::Running { mut worker, .. } = job {
                if tokio::time::timeout_at(deadline, &mut worker)
                    .await
                    .is_err()
                {
                    worker.abort();
                    let _ = worker.await;
                }
            }
        }
    }
}
