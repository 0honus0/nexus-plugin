//! SSH owns the remote process and private directory. Between RPCs we retain
//! only job identifiers, paths and metadata, never host callbacks or passwords.
mod publication;

use crate::{nonempty, ssh, Service};
use nexus_plugin::{Host, Problem, Response};
use publication::Publication;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

const UNSAFE: Problem = Problem(400, "REMOTE_TOOLS_ARCHIVE_UNSAFE");
const FAILED: Problem = Problem(502, "REMOTE_TOOLS_ARCHIVE_FAILED");
const INVALID: Problem = Problem(400, "REMOTE_TOOLS_INVALID_REQUEST");
const BAD_PASSWORD: Problem = Problem(400, "REMOTE_TOOLS_ARCHIVE_PASSWORD_INVALID");
const EXISTS: Problem = Problem(409, "REMOTE_TOOLS_FILE_EXISTS");
const MISSING: Problem = Problem(404, "REMOTE_TOOLS_FILE_NOT_FOUND");
const UNKNOWN: Problem = Problem(409, "OPERATION_OUTCOME_UNKNOWN");

fn call(host: &dyn Host, method: &str, args: Value) -> Result<Value, Problem> {
    let (status, body) = ssh(host, method, args).map_err(|_| UNKNOWN)?;
    if status == 200 && body.is_object() {
        return Ok(body);
    }
    Err(match body["code"].as_str().unwrap_or("") {
        "SSH_ARCHIVE_TOOL_MISSING" => Problem(400, "REMOTE_TOOLS_ARCHIVE_TOOL_MISSING"),
        "SSH_ARCHIVE_PASSWORD_REQUIRED" => Problem(400, "REMOTE_TOOLS_ARCHIVE_PASSWORD_REQUIRED"),
        "SSH_PERMISSION_DENIED" => Problem(403, "REMOTE_TOOLS_PERMISSION_DENIED"),
        "SSH_ATOMIC_SAVE_UNAVAILABLE" => Problem(501, "REMOTE_TOOLS_ATOMIC_SAVE_UNAVAILABLE"),
        "SSH_FILE_NOT_FOUND" if status == 404 => MISSING,
        "SSH_ARCHIVE_UNSAFE" => UNSAFE,
        "SSH_ARCHIVE_PASSWORD_INVALID" => BAD_PASSWORD,
        "SSH_ARCHIVE_FAILED" => FAILED,
        "SSH_INVALID_OPTIONS" => INVALID,
        "SSH_FILE_EXISTS" => EXISTS,
        _ => UNKNOWN,
    })
}

fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

fn absolute(path: &str) -> bool {
    path == "/"
        || path.len() <= 4096
            && path
                .strip_prefix('/')
                .is_some_and(|p| p.split('/').all(valid_name))
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/')
        .map(|(p, _)| p)
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
}

fn name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or("")
}

fn join(dir: &str, child: &str) -> String {
    format!("{}/{child}", dir.trim_end_matches('/'))
}

fn valid_sources(paths: &[String], destination: &str) -> bool {
    !paths.is_empty()
        && paths.iter().all(|src| {
            absolute(src)
                && src != "/"
                && src != destination
                && !destination
                    .strip_prefix(src)
                    .is_some_and(|p| p.starts_with('/'))
        })
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Request {
    handle: String,
    operation: String,
    format: String,
    destination: String,
    archive: String,
    password: String,
    paths: Vec<String>,
    more: bool,
    overwrite: bool,
}

#[derive(PartialEq)]
enum Phase {
    Collecting,
    Executing,
    Inspecting,
    Checking,
    Publishing,
    Cleaning,
    Closing(&'static str),
    Finished,
}

pub(super) struct Task {
    handle: String,
    job: String,
    artifact: String,
    archive: String,
    destination: String,
    root: String,
    overwrite: bool,
    phase: Phase,
    stage: String,
    publication: Publication,
    completed: usize,
    bytes: u64,
    current: String,
    issue: Option<Problem>,
    cleanup_unconfirmed: bool,
}

impl Service {
    pub(super) fn archive(&mut self, host: &dyn Host, method: &str, input: Value) -> Response {
        if method == "archive.start" {
            // Allocate locally before starting any work so a failed UUID callback
            // cannot strand an accepted SSH task.
            let id = host.uuid()?;
            if id.is_empty() || self.archives.contains_key(&id) {
                return Err(FAILED);
            }
            let req = serde_json::from_value(input).map_err(|_| INVALID)?;
            self.archives.insert(id.clone(), Task::start(host, req)?);
            return Ok((200, json!({"id":id})));
        }
        let id = nonempty(&input["id"]).ok_or(UNKNOWN)?;
        let task = self
            .archives
            .get_mut(id)
            .filter(|task| input["handle"] == task.handle)
            .ok_or(UNKNOWN)?;
        let body = match method {
            "archive.append" => {
                let paths: Vec<String> =
                    serde_json::from_value(input["paths"].clone()).map_err(|_| INVALID)?;
                let more = input["more"].as_bool().ok_or(INVALID)?;
                if task.phase != Phase::Collecting || !valid_sources(&paths, &task.destination) {
                    return Err(INVALID);
                }
                let result = call(
                    host,
                    method,
                    json!({"handle":task.handle,"job":task.job,"paths":paths,"more":more}),
                )?;
                if result["job"] != task.job {
                    return Err(UNKNOWN);
                }
                if !more {
                    task.phase = Phase::Executing;
                }
                json!({"id":id})
            }
            "archive.poll" => task.poll(host)?,
            "archive.close" => {
                let state = task.close(host);
                let completed = if state == "closed" { 0 } else { task.completed };
                if state != "pending" {
                    self.cleanup_unconfirmed |= task.cleanup_unconfirmed;
                    self.archives.remove(id);
                }
                json!({"state":state,"completedItems":completed})
            }
            _ => return Err(INVALID),
        };
        Ok((200, body))
    }

    pub(super) fn close_archives(&mut self, host: &dyn Host, handle: Option<&str>) {
        self.archives.retain(|_, task| {
            if handle.is_some_and(|h| h != task.handle) {
                return true;
            }
            task.close(host);
            self.cleanup_unconfirmed |= task.cleanup_unconfirmed;
            false
        });
    }
}

impl Task {
    fn start(host: &dyn Host, req: Request) -> Result<Self, Problem> {
        if !absolute(&req.destination)
            || !matches!(req.format.as_str(), "zip" | "tar.gz" | "tar.bz2")
        {
            return Err(INVALID);
        }
        if !req.password.is_empty() && (req.format != "zip" || req.password.contains('\0')) {
            return Err(BAD_PASSWORD);
        }
        let (method, dir) = match req.operation.as_str() {
            "create"
                if req.archive.is_empty()
                    && req.destination != "/"
                    && valid_sources(&req.paths, &req.destination) =>
            {
                ("archive.create", parent(&req.destination))
            }
            "extract"
                if absolute(&req.archive)
                    && req.archive != "/"
                    && !req.more
                    && req.paths.is_empty() =>
            {
                ("archive.extract", req.destination.as_str())
            }
            "create" | "extract" => return Err(UNSAFE),
            _ => return Err(INVALID),
        };
        let real = call(
            host,
            "sftp.realpath",
            json!({"handle":req.handle,"path":dir}),
        )?;
        let root = real["path"]
            .as_str()
            .filter(|p| absolute(p))
            .ok_or(UNSAFE)?;
        let mut args = json!({"handle":req.handle,"format":req.format,"overwrite":req.overwrite});
        let destination = if req.operation == "create" {
            let file = join(root, name(&req.destination));
            if !absolute(&file) || !valid_sources(&req.paths, &file) {
                return Err(UNSAFE);
            }
            args["paths"] = json!(req.paths);
            args["more"] = json!(req.more);
            file
        } else {
            args["archive"] = json!(req.archive);
            root.into()
        };
        args["destination"] = json!(destination);
        if !req.password.is_empty() {
            args["password"] = Value::String(req.password);
        }
        let result = call(host, method, args)?;
        Ok(Self {
            handle: req.handle,
            job: nonempty(&result["job"]).ok_or(UNKNOWN)?.into(),
            artifact: String::new(),
            archive: req.archive,
            destination,
            root: root.into(),
            overwrite: req.overwrite,
            phase: if req.more {
                Phase::Collecting
            } else {
                Phase::Executing
            },
            stage: String::new(),
            publication: Publication::default(),
            completed: 0,
            bytes: 0,
            current: String::new(),
            issue: None,
            cleanup_unconfirmed: false,
        })
    }

    fn poll(&mut self, host: &dyn Host) -> Result<Value, Problem> {
        // Return control between batches. No overall deadline or member limit.
        let started = Instant::now();
        while self.phase != Phase::Finished && started.elapsed() < Duration::from_millis(40) {
            let result = match self.phase {
                Phase::Collecting | Phase::Closing(_) => return Err(INVALID),
                Phase::Executing => match self.remote_ready(host) {
                    Ok(false) => break,
                    Ok(true) => self.inspect_stage(host),
                    Err(issue) => {
                        self.issue = Some(issue);
                        self.phase = Phase::Finished;
                        break;
                    }
                },
                Phase::Inspecting => self.inspect_page(host),
                Phase::Checking => self.check_next(host),
                Phase::Publishing => self.publish_next(host),
                Phase::Cleaning => {
                    match self.cleanup(host) {
                        Ok(false) => break,
                        Ok(true) => {}
                        Err(_) => self.issue = Some(UNKNOWN),
                    }
                    self.phase = Phase::Finished;
                    break;
                }
                Phase::Finished => break,
            };
            if let Err(issue) = result {
                self.issue = Some(issue);
                self.phase = Phase::Cleaning;
            }
        }
        let state = if self.phase == Phase::Finished {
            self.publication = Publication::default();
            if let Some(Problem(status, code)) = self.issue {
                return Err(Problem(status, code));
            }
            "completed"
        } else {
            "running"
        };
        Ok(
            json!({"state":state,"currentFile":self.current,"completedItems":self.completed,"bytes":self.bytes}),
        )
    }

    fn remote_ready(&mut self, host: &dyn Host) -> Result<bool, Problem> {
        let result = call(
            host,
            "archive.poll",
            json!({"handle":self.handle,"job":self.job}),
        )?;
        if result["job"] != self.job {
            return Err(UNKNOWN);
        }
        self.bytes = self.bytes.max(result["bytes"].as_u64().ok_or(UNKNOWN)?);
        if result["pending"] == true && result.get("executed").is_none() {
            return Ok(false);
        }
        let stage = nonempty(&result["stage"]).ok_or(UNKNOWN)?;
        let artifact = nonempty(&result["artifact"]).ok_or(UNKNOWN)?;
        if result["executed"] != true
            || result.get("pending").is_some()
            || !absolute(stage)
            || stage == "/"
            || parent(stage) != self.root
            || stage == self.destination
            || stage == self.archive
            || !absolute(artifact)
            || parent(artifact) != stage
            || artifact == self.archive
        {
            return Err(UNKNOWN);
        }
        self.artifact = artifact.into();
        self.stage = stage.into();
        Ok(true)
    }

    fn cleanup(&mut self, host: &dyn Host) -> Result<bool, Problem> {
        // The publication result can be unknown even after SSH confirms
        // cleanup. Keep the latter independent until the task is discarded.
        self.cleanup_unconfirmed = true;
        if let Some(cursor) = self.publication.cursor.take() {
            let _ = call(
                host,
                "sftp.list.close",
                json!({"handle":self.handle,"cursor":cursor}),
            );
        }
        let result = call(
            host,
            "archive.job.close",
            json!({"handle":self.handle,"job":self.job}),
        )?;
        self.cleanup_unconfirmed = match result.get("pending") {
            Some(Value::Bool(pending)) => *pending,
            None if result.as_object().is_some_and(|body| body.is_empty()) => false,
            _ => return Err(UNKNOWN),
        };
        Ok(!self.cleanup_unconfirmed)
    }

    fn close(&mut self, host: &dyn Host) -> &'static str {
        // A closing task can only poll its cleanup. Never resume inspection
        // or publish another member, even on duplicate close requests.
        let outcome = match self.phase {
            Phase::Closing(outcome) => outcome,
            Phase::Finished if self.issue.is_none() => return "completed",
            Phase::Finished if self.issue != Some(UNKNOWN) => return "closed",
            Phase::Finished if !self.stage.is_empty() => return "unknown",
            // The SSH worker can own a stage even if the ready reply was lost.
            _ if self.issue == Some(UNKNOWN) => "unknown",
            Phase::Cleaning if self.issue.is_none() => "completed",
            Phase::Publishing if self.publication.fully_published(self.completed) => "completed",
            _ if self.publication.published => "partial",
            _ => "closed",
        };
        match self.cleanup(host) {
            Ok(true) => outcome,
            Ok(false) => {
                self.phase = Phase::Closing(outcome);
                self.publication = Publication::default();
                "pending"
            }
            Err(_) => "unknown",
        }
    }
}
