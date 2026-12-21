use super::*;
use crate::{
    archive::ArchiveJob,
    direct::{Direct, Method, Outcome},
    remote::{dial, Cursor, Open, Session},
    runtime::State,
    stream::CHUNK,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
};

pub(super) const UPLOAD_INTERRUPTED: Problem = Problem(400, "WORKSPACE_UPLOAD_INTERRUPTED");
const SAME: Problem = Problem(409, "WORKSPACE_TRANSFER_SAME_PATH");
const NO_TASK: Problem = Problem(404, "WORKSPACE_TRANSFER_NOT_FOUND");
const UNSUPPORTED: Problem = Problem(400, "WORKSPACE_FILE_KIND_UNSUPPORTED");

pub struct Task {
    pub owner: String,
    pub view: Value,
    job: Option<Job>,
    retry: Option<CopyPlan>,
    batch_key: String,
}

#[derive(Clone)]
struct CopyPlan {
    source: Session,
    destination: Option<Session>,
    target: Value,
    paths: Arc<[String]>,
    method: Method,
    directory: String,
    overwrite: bool,
    moving: bool,
}
enum Job {
    Copy(Box<Copy>),
    Archive(Box<ArchiveJob>),
}
struct Copy {
    plan: CopyPlan,
    next_root: usize,
    measured: usize,
    root_bytes: u64,
    pending: VecDeque<Work>,
    entry: Option<PendingEntry>,
    // Remove source files only after every destination has committed. Process
    // children first. Never delete directories recursively during a move.
    removals: Vec<Removal>,
}
enum Work {
    Entry(String, String),
    More {
        from: String,
        to: String,
        cursor: Cursor,
    },
}
struct Removal {
    from: String,
    to: String,
    file: Option<[u8; 32]>,
    link: Option<String>,
}
struct PendingEntry {
    tree_move: Option<TreeMove>,
    staged: bool,
    direct: Direct,
    method: Method,
    link: Option<String>,
    base: u64,
    from: String,
    to: String,
    tmp: String,
    attrs: Value,
    offset: u64,
}

// Leave room in a WebSocket frame for the task envelope and progress.
// The complete request remains available to the job and its retry plan.
fn display_paths(paths: &[String], copies: usize) -> &[String] {
    let budget = (1usize << 20) / copies;
    let mut bytes = 0usize;
    for path in paths {
        bytes += path.len() + 3;
        if bytes > budget / 6 {
            return &paths[..1];
        }
    }
    paths
}

fn accepted<'a>(tasks: impl IntoIterator<Item = &'a Task>) -> Value {
    let mut bytes = 0usize;
    let views: Vec<_> = tasks
        .into_iter()
        .map(|t| &t.view)
        .take_while(|v| {
            bytes += v.to_string().len() + 1;
            bytes <= 2 << 20
        })
        .collect();
    reply(202, json!({"tasks":views}))
}

impl Task {
    pub fn new(
        host: &dyn Host,
        s: &Session,
        kind: &str,
        paths: &[String],
        dir: &str,
    ) -> Result<Self, Problem> {
        let stamp = now();
        let view = json!({
            "id":host.uuid()?,"kind":kind,"state":"queued",
            "source":if kind=="upload"{""}else{&s.name},
            "destination":if kind=="download"{""}else{&s.name},
            "sessionIds":[s.id],"sessionIdentity":{"connectionId":s.connection,"serverIdentity":s.identity},
            "destinationPath":dir,"bytes":0,"totalBytes":null,
            "completedItems":0,"currentFile":"","speed":0,"method":"http",
            "fallback":false,"createdAt":stamp,"updatedAt":stamp,"retryable":false
        });
        let mut task = Self {
            owner: s.owner.clone(),
            view,
            job: None,
            retry: None,
            batch_key: String::new(),
        };
        task.set_selection(paths, paths.len());
        Ok(task)
    }

    pub(super) fn set_selection(&mut self, paths: &[String], items: usize) {
        let shown = display_paths(paths, 1);
        let first = paths
            .first()
            .map(String::as_str)
            .unwrap_or_else(|| self.view["destinationPath"].as_str().unwrap_or_default());
        self.view["label"] = json!(filename(first));
        self.view["paths"] = json!(shown);
        self.view["totalItems"] = json!(items);
        if shown.len() < paths.len() {
            self.view["pathCount"] = json!(paths.len());
        } else {
            self.view.as_object_mut().unwrap().remove("pathCount");
        }
    }

    pub fn id(&self) -> &str {
        self.view["id"].as_str().unwrap()
    }
    pub fn sessions(&self) -> &[Value] {
        self.view["sessionIds"].as_array().unwrap()
    }
    pub fn done(&self) -> bool {
        matches!(
            self.view["state"].as_str(),
            Some("completed" | "skipped" | "failed" | "canceled" | "unknown")
        )
    }
    pub fn progress(&mut self, bytes: u64, file: &str) {
        let time = now();
        let elapsed = time
            .saturating_sub(self.view["createdAt"].as_u64().unwrap_or(time))
            .max(1);
        self.view["updatedAt"] = json!(time);
        self.view["state"] = json!("transferring");
        if !file.is_empty() {
            self.view["currentFile"] = json!(file);
        }
        self.view["bytes"] = json!(bytes);
        self.view["speed"] = json!(bytes.saturating_mul(1000) / elapsed);
    }
    fn set_copy(&mut self, plan: CopyPlan) {
        self.view["retryable"] = json!(true);
        self.view.as_object_mut().unwrap().remove("method");
        if self.view["paths"]
            .as_array()
            .is_some_and(|v| v.len() < plan.paths.len())
        {
            self.view["pathCount"] = json!(plan.paths.len());
        }
        self.view["totalItems"] = json!(plan.paths.len());
        self.retry = Some(plan.clone());
        self.job = Some(Job::Copy(Box::new(Copy {
            plan,
            next_root: 0,
            measured: 0,
            root_bytes: 0,
            pending: VecDeque::new(),
            entry: None,
            removals: vec![],
        })));
    }
}

impl State {
    pub fn enqueue(&mut self, task: Task) -> Result<(), Problem> {
        if self.tasks.iter().any(|t| t.id() == task.id()) {
            return Err(CONFLICT);
        }
        self.push_new(task);
        Ok(())
    }
    fn push_new(&mut self, task: Task) {
        let id = task.id().to_owned();
        if self.job_search_end > 0 || task.job.is_some() {
            self.job_search_end += 1;
        }
        self.tasks.push_front(task);
        self.notify(&id);
    }

    pub fn finish(&mut self, id: &str, state: &str, error: Option<&Problem>) {
        if let Some(task) = self.tasks.iter_mut().find(|t| t.id() == id) {
            task.view["state"] = json!(state);
            task.view["updatedAt"] = json!(now());
            if state == "completed" {
                task.view["completedItems"] = task.view["totalItems"].clone();
                task.retry = None;
            }
            if let Some(e) = error {
                if *e == UNKNOWN {
                    task.view["state"] = json!("unknown");
                    task.retry = None;
                }
                task.view["error"] =
                    json!({"source":"file-manager","operation":"transfer","code":e.1});
            }
            task.view["retryable"] = json!(task.retry.is_some());
        }
        self.notify(id);
    }

    // An aborted body can arrive before the owner's cancel request takes the
    // native slot. A dropped connection by itself must still report a failure.
    pub(super) fn fail_upload(&mut self, host: &dyn Host, id: &str, error: &Problem) {
        let issue = if matches!(*error, SIZE_MISMATCH | INVALID_FILE) && host.request().cancelled()
        {
            &UPLOAD_INTERRUPTED
        } else {
            error
        };
        self.finish(id, "failed", Some(issue));
    }

    pub fn cancel(
        &mut self,
        host: &dyn Host,
        owner: &str,
        id: &str,
        skip: bool,
    ) -> Result<(), Problem> {
        let Some(index) = self
            .tasks
            .iter()
            .position(|t| t.owner == owner && t.id() == id)
        else {
            return Ok(());
        };
        let task = &mut self.tasks[index];
        if task.done() {
            if !skip
                && task.view["state"] == "failed"
                && task.view["error"]["code"] == UPLOAD_INTERRUPTED.1
            {
                task.view.as_object_mut().unwrap().remove("error");
                self.finish(id, "canceled", None);
            }
            return Ok(());
        }
        if skip && task.view["state"] != "conflict" {
            return Err(CONFLICT);
        }
        let result = match task.job.take() {
            Some(Job::Copy(mut job)) => {
                if let Some(dst) = &job.plan.destination {
                    self.changed(dst)
                }
                if job.plan.moving {
                    self.changed(&job.plan.source)
                }
                job.cleanup(host, &mut self.cleanup_unconfirmed)
            }
            Some(Job::Archive(job)) => {
                return self.advance_archive(host, index, job, true).map(|_| ());
            }
            None => Ok(()),
        };
        self.discard_upload(host, id);
        self.bodies.retain(|body| {
            let crate::stream::Body::Download(d) = body else {
                return true;
            };
            if d.task.as_deref() != Some(id) {
                return true;
            }
            d.close_sources(host);
            false
        });
        match result {
            Ok(()) => self.finish(id, if skip { "skipped" } else { "canceled" }, None),
            Err(e) => {
                self.finish(id, "unknown", Some(&UNKNOWN));
                return Err(e);
            }
        }
        Ok(())
    }

    pub fn controls(
        &mut self,
        host: &dyn Host,
        owner: &str,
        method: &str,
        tail: &[&str],
        body: &Value,
    ) -> ResultValue {
        match (method, tail) {
            ("GET", [id]) => {
                let task = self
                    .tasks
                    .iter()
                    .find(|t| t.id() == *id && t.owner == owner)
                    .ok_or(NO_TASK)?;
                return Ok(reply(200, task.view.clone()));
            }
            ("DELETE", ["history"]) => {
                for i in (0..self.tasks.len()).rev() {
                    if self.tasks[i].owner == owner && self.tasks[i].done() {
                        self.forget(i);
                    }
                }
            }
            ("POST", ["cancel"]) => {
                let ids = body["ids"]
                    .as_array()
                    .filter(|v| !v.is_empty())
                    .ok_or(INVALID)?;
                let ids = ids
                    .iter()
                    .map(|item| {
                        let id = text(item)?;
                        valid_id(id)?;
                        Ok(id)
                    })
                    .collect::<Result<HashSet<_>, Problem>>()?;
                let mut result = Ok(());
                for id in ids {
                    if let Err(e) = self.cancel(host, owner, id, false) {
                        result = Err(e)
                    }
                }
                result?;
            }
            ("POST", [id, mode @ ("cancel" | "skip")]) => {
                self.cancel(host, owner, id, *mode == "skip")?
            }
            ("POST", [id, "retry"]) => {
                let old = self
                    .tasks
                    .iter()
                    .find(|t| t.id() == *id && t.owner == owner)
                    .ok_or(NO_TASK)?;
                if !old.done()
                    || !old.view["replacedBy"].is_null()
                    || old.view["host"]["fingerprint"] != body["fingerprint"]
                {
                    return Err(CONFLICT);
                }
                let mut plan = old.retry.clone().ok_or(CONFLICT)?;
                let refresh = |prior: &Session| {
                    self.sessions
                        .values()
                        .find(|s| {
                            s.owner == owner
                                && s.identity == prior.identity
                                && s.connection == prior.connection
                        })
                        .cloned()
                        .ok_or(MISSING)
                };
                plan.source = refresh(&plan.source)?;
                plan.destination = plan.destination.as_ref().map(refresh).transpose()?;
                plan.overwrite |= body["overwrite"] == true;
                if let Some(fingerprint) = body["fingerprint"].as_str() {
                    if let Some(jump) = old.view["host"]["jump"]["connectionId"].as_str() {
                        plan.target["jumpHostFingerprints"][jump] = json!(fingerprint);
                    } else {
                        plan.target["hostKeyFingerprint"] = json!(fingerprint);
                    }
                }
                let mut task = Task::new(
                    host,
                    &plan.source,
                    text(&old.view["kind"])?,
                    &plan.paths,
                    &plan.directory,
                )?;
                task.view["destination"] = old.view["destination"].clone();
                if let Some(batch) = old.view.get("batchId") {
                    task.view["batchId"] = batch.clone();
                    task.batch_key = old.batch_key.clone();
                }
                if let Some(dst) = &plan.destination {
                    if dst.id != plan.source.id {
                        task.view["sessionIds"] = json!([plan.source.id, dst.id]);
                    }
                }
                task.set_copy(plan);
                let result = task.view.clone();
                self.enqueue(task)?;
                if let Some(old) = self.tasks.iter_mut().find(|t| t.id() == *id) {
                    old.retry = None;
                    old.view["replacedBy"] = result["id"].clone();
                    old.view["retryable"] = json!(false);
                }
                self.notify(id);
                return Ok(reply(202, result));
            }
            _ => return Err(NOT_FOUND),
        }
        Ok(empty_reply())
    }

    pub fn start(
        &mut self,
        host: &dyn Host,
        s: &Session,
        operation: &str,
        input: &Value,
    ) -> ResultValue {
        let files = if operation == "extract" {
            vec![path_value(&input["archive"])?.to_owned()]
        } else {
            paths(input)?
        };
        let overwrite = input["overwrite"] == true;
        let method = Method::parse(input.get("method"))?;
        if matches!(operation, "send" | "transfer") {
            // Distinct sources must not overwrite one another, even if the
            // caller has approved replacing existing destination files.
            let mut names = HashSet::new();
            let mut selected = HashSet::new();
            for p in &files {
                if !p.starts_with('/')
                    || p[1..]
                        .split('/')
                        .any(|part| matches!(part, "" | "." | ".."))
                {
                    return Err(INVALID_FILE);
                }
                if !names.insert(filename(p)) {
                    return Err(EXISTS);
                }
                selected.insert(p.as_str());
            }
            if files.iter().any(|p| {
                p.match_indices('/')
                    .skip(1)
                    .any(|(at, _)| selected.contains(&p[..at]))
            }) {
                return Err(CONFLICT);
            }
        }
        if operation == "send" {
            let batch = text(&input["batchId"])?;
            valid_id(batch)?;
            let mut digest = Sha256::new();
            digest.update(s.id.as_bytes());
            serde_json::to_writer(&mut digest, input).map_err(|_| INVALID_FILE)?;
            let key = format!("{:x}", digest.finalize());
            let existing: Vec<_> = self
                .tasks
                .iter()
                .filter(|t| t.owner == s.owner && t.view["batchId"] == batch)
                .collect();
            if !existing.is_empty() {
                if existing.iter().any(|t| t.batch_key != key) {
                    return Err(CONFLICT);
                }
                return Ok(accepted(existing));
            }
            let targets = input["targets"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or(INVALID_FILE)?;
            let files: Arc<[String]> = files.into();
            let visible = display_paths(&files, targets.len());
            let mut ids = HashSet::new();
            let mut queue = Vec::with_capacity(targets.len());
            for target in targets {
                let conn = text(&target["connectionId"])?;
                valid_id(conn)?;
                if conn == s.connection || !ids.insert(conn) {
                    return Err(SAME);
                }
                let directory = path_value(&target["destination"])?;
                // The plan (including its retry clone) must not follow a later
                // edit of the same profile while waiting in the queue.
                let revision = target["expectedUpdatedAt"]
                    .as_i64()
                    .filter(|n| *n >= 0)
                    .ok_or(INVALID_FILE)?;
                let mut task = Task::new(host, s, "copy", visible, directory)?;
                task.view["batchId"] = json!(batch);
                task.view["destination"] = json!(conn);
                task.batch_key = key.clone();
                task.set_copy(CopyPlan {
                    source: s.clone(),
                    destination: None,
                    target: json!({"connectionId":conn,"expectedUpdatedAt":revision}),
                    paths: files.clone(),
                    method,
                    directory: directory.into(),
                    overwrite: false,
                    moving: false,
                });
                queue.push(task);
            }
            let response = accepted(&queue);
            for task in queue {
                self.push_new(task);
            }
            return Ok(response);
        }
        let dir = path_value(&input["destination"])?;
        let mut task = if operation == "transfer" {
            let source = self.session(text(&input["sourceSessionId"])?, &s.owner)?;
            let moving = input["move"] == true;
            let directory = s.resolved(host, dir)?;
            for p in &files {
                let dst = join(&directory, filename(p));
                if source.identity == s.identity && (dst == *p || dst.starts_with(&format!("{p}/")))
                {
                    return Err(SAME);
                }
                if files.len() == 1
                    && !overwrite
                    && s.optional(host, &dst)?
                        .is_some_and(|a| a["kind"] != "directory")
                {
                    return Err(EXISTS);
                }
            }
            let mut t = Task::new(
                host,
                source,
                if moving { "move" } else { "copy" },
                &files,
                &directory,
            )?;
            t.view["destination"] = json!(s.name);
            if source.id != s.id {
                t.view["sessionIds"] = json!([source.id, s.id]);
            }
            t.set_copy(CopyPlan {
                source: source.clone(),
                destination: Some(s.clone()),
                target: Value::Null,
                paths: files.into(),
                method,
                directory,
                overwrite,
                moving,
            });
            t
        } else {
            if operation == "compress" && !overwrite && s.optional(host, dir)?.is_some() {
                return Err(EXISTS);
            }
            let mut t = Task::new(host, s, operation, &files, dir)?;
            t.view["method"] = json!("local");
            t.job = Some(Job::Archive(Box::new(ArchiveJob::new(
                s, operation, input, files,
            )?)));
            t
        };
        if operation == "compress" {
            task.view["label"] = json!(filename(dir));
        }
        let view = task.view.clone();
        self.enqueue(task)?;
        Ok(reply(202, view))
    }

    fn advance_archive(
        &mut self,
        host: &dyn Host,
        index: usize,
        mut job: Box<ArchiveJob>,
        cancel: bool,
    ) -> Result<bool, Problem> {
        let task = &mut self.tasks[index];
        let id = task.id().to_owned();
        let result = match job.advance(host, task, cancel) {
            // The session is removed before its SSH handle is closed. There
            // will be no usable handle for another close poll after that.
            Ok(None) if cancel && !self.sessions.contains_key(&job.session.id) => Err(UNKNOWN),
            Ok(None) => {
                task.job = Some(Job::Archive(job));
                self.notify(&id);
                return Ok(false);
            }
            Ok(Some(state)) => Ok(state),
            Err(issue) => Err(issue),
        };
        self.changed(&job.session);
        self.finish(
            &id,
            result.as_ref().copied().unwrap_or("failed"),
            result.as_ref().err(),
        );
        result.map(|_| true)
    }

    pub fn advance(&mut self, host: &dyn Host) -> bool {
        // New records enter at the front. Removing history can only move a
        // job closer to the front. Skip the already drained tail on every tick.
        let end = self.job_search_end.min(self.tasks.len());
        let Some(i) = self.tasks.range(..end).rposition(|t| t.job.is_some()) else {
            self.job_search_end = 0;
            return false;
        };
        self.job_search_end = i + 1;
        let task = &mut self.tasks[i];
        let mut job = match task.job.take().unwrap() {
            Job::Archive(job) => return self.advance_archive(host, i, job, false).unwrap_or(true),
            Job::Copy(job) => job,
        };
        let id = task.id().to_string();
        let mut result = job
            .connect(host, task, &mut self.cleanup_unconfirmed)
            .and_then(|()| job.step(host, task));
        if let Ok(false) = result {
            let more = task.view["state"] != "connecting"
                && !job.entry.as_ref().is_some_and(|f| f.direct.active());
            task.job = Some(Job::Copy(job));
            self.notify(&id);
            return more;
        }
        if let Some(dst) = &job.plan.destination {
            self.changed(dst);
        }
        if job.plan.moving {
            self.changed(&job.plan.source);
        }
        if job.cleanup(host, &mut self.cleanup_unconfirmed).is_err() {
            result = Err(UNKNOWN)
        }
        self.finish(
            &id,
            if result.is_ok() {
                "completed"
            } else {
                "failed"
            },
            result.as_ref().err(),
        );
        true
    }
}

fn metadata(source: &Value, destination: &Value) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(source.to_string());
    digest.update(destination.to_string());
    digest.finalize().into()
}

impl Copy {
    fn cleanup(&mut self, host: &dyn Host, cleanup_unconfirmed: &mut bool) -> Result<(), Problem> {
        let captured = self
            .entry
            .as_ref()
            .and_then(|entry| entry.tree_move.as_ref());
        for work in self
            .pending
            .iter()
            .chain(captured.into_iter().flat_map(|tree| &tree.pending))
        {
            if let Work::More { cursor, .. } = work {
                self.plan.source.close_listing(host, &cursor.id);
            }
        }
        let Some(dst) = &self.plan.destination else {
            return Ok(());
        };
        let mut result = Ok(());
        if let Some(f) = &mut self.entry {
            result = f.direct.close(host, &self.plan.source).and_then(|copied| {
                if f.staged || copied {
                    // The session may be about to disconnect. Only retry its
                    // idempotent stage close, never the direct handoff or a write.
                    let owner = f.stage_session(&self.plan.source, dst);
                    owner
                        .close_stage(host, &f.tmp)
                        .or_else(|_| owner.close_stage(host, &f.tmp))
                        .map_err(|_| UNKNOWN)?;
                }
                Ok(())
            });
        }
        *cleanup_unconfirmed |= result.is_err();
        if !self.plan.target.is_null() {
            // A failed disconnect blocks image reuse without changing the
            // known outcome of a transfer already published at the target.
            *cleanup_unconfirmed |= !dst.close(host);
        }
        result
    }

    fn connect(
        &mut self,
        host: &dyn Host,
        t: &mut Task,
        cleanup_unconfirmed: &mut bool,
    ) -> Result<(), Problem> {
        if self.plan.destination.is_none() {
            t.view["state"] = json!("connecting");
            match dial(host, &t.owner, &self.plan.target, cleanup_unconfirmed)? {
                Open::Trust(mut trust) => {
                    trust.as_object_mut().unwrap().remove("state");
                    t.view["host"] = trust;
                    return Err(Problem(409, "WORKSPACE_HOST_KEY_CONFIRM"));
                }
                Open::Ready(s, _) => {
                    t.view["destination"] = json!(s.name);
                    self.plan.destination = Some(s);
                    self.plan.directory = self
                        .plan
                        .destination
                        .as_ref()
                        .unwrap()
                        .resolved(host, &self.plan.directory)?;
                }
            }
        }
        Ok(())
    }

    fn step(&mut self, host: &dyn Host, t: &mut Task) -> Result<bool, Problem> {
        let dst = self.plan.destination.as_ref().ok_or(MISSING)?;
        let src = &self.plan.source;
        // Only measure top-level files. Discovering a folder leaves the total
        // unknown and never triggers a recursive pre-scan.
        if self.plan.paths.len() > 1 && self.measured < self.plan.paths.len() {
            t.view["state"] = json!("preparing");
            let path = &self.plan.paths[self.measured];
            let entry = src.attrs(host, path)?;
            if !self.plan.overwrite
                && dst
                    .optional(host, &join(&self.plan.directory, filename(path)))?
                    .is_some_and(|item| item["kind"] != "directory")
            {
                return Err(EXISTS);
            }
            self.measured += 1;
            if entry["kind"] != "file" {
                self.measured = self.plan.paths.len();
            } else {
                self.root_bytes = self
                    .root_bytes
                    .saturating_add(entry["size"].as_u64().ok_or(FAILED)?);
                if self.measured == self.plan.paths.len() {
                    t.view["totalBytes"] = json!(self.root_bytes);
                }
            }
            return Ok(false);
        }
        let same = src.identity == dst.identity;
        let local_move = same && self.plan.moving && self.plan.method != Method::Sftp;
        if self.entry.is_none() {
            if self.pending.is_empty() {
                if let Some(root) = self.plan.paths.get(self.next_root) {
                    let dest = join(&self.plan.directory, filename(root));
                    self.pending.push_back(Work::Entry(root.clone(), dest));
                    self.next_root += 1;
                } else {
                    if let Some(item) = self.removals.pop() {
                        t.view["state"] = json!("committing");
                        t.retry = None;
                        t.view["retryable"] = json!(false);
                        item.commit(host, src, dst)?;
                    }
                    return Ok(self.removals.is_empty());
                }
            }
            let (from, to) = match self.pending.pop_front().ok_or(FAILED)? {
                Work::More { from, to, cursor } => {
                    load_children(
                        &mut self.pending,
                        host,
                        src,
                        Some(t),
                        (from, to),
                        Some(cursor),
                    )?;
                    return Ok(false);
                }
                Work::Entry(from, to) => (from, to),
            };
            if same && (from == to || to.starts_with(&format!("{from}/"))) {
                return Err(SAME);
            }
            let attrs = src.attrs(host, &from)?;
            let previous = dst.optional(host, &to)?;
            let merge = attrs["kind"] == "directory"
                && previous.as_ref().is_some_and(|a| a["kind"] == "directory");
            if previous.is_some() && !merge && !self.plan.overwrite {
                return Err(EXISTS);
            }
            let base = t.view["bytes"].as_u64().unwrap_or(0);
            t.progress(base, filename(&from));
            let directory = attrs["kind"] == "directory";
            let method = if self.plan.method == Method::Sftp {
                Method::Sftp
            } else if same {
                Method::Local
            } else if !dst.allow_direct_transfer {
                Method::Sftp
            } else {
                self.plan.method
            };
            if method == Method::Sftp && self.plan.method != Method::Sftp {
                t.view["fallback"] = json!(true);
            }
            let renamed = if local_move && !merge {
                match src.rename(host, &from, &to, previous.is_some()) {
                    Ok(()) => true,
                    Err(Problem(501, "WORKSPACE_ATOMIC_SAVE_UNAVAILABLE"))
                        if previous.is_none() =>
                    {
                        if src.attrs(host, &from)? != attrs || dst.optional(host, &to)?.is_some() {
                            return Err(SOURCE_CHANGED);
                        }
                        false
                    }
                    Err(e) => return Err(e),
                }
            } else {
                false
            };
            if renamed {
                t.view["method"] = json!("local");
                t.retry = None;
                t.view["retryable"] = json!(false);
                if !directory {
                    t.progress(
                        base.saturating_add(attrs["size"].as_u64().unwrap_or(0)),
                        filename(&from),
                    );
                }
            } else if directory
                && (merge
                    || matches!(method, Method::Sftp | Method::Scp)
                    || t.view["fallback"] == true)
            {
                if self.plan.moving {
                    self.removals.push(Removal {
                        from: from.clone(),
                        to: to.clone(),
                        file: None,
                        link: None,
                    });
                }
                if !merge {
                    dst.call(host, "file.mkdir", json!({"path":to}))?;
                }
                t.view["method"] = json!("sftp");
                load_children(&mut self.pending, host, src, Some(t), (from, to), None)?;
            } else if matches!(attrs["kind"].as_str(), Some("file" | "link" | "directory")) {
                let tmp = dst.stage_path(host, parent(&to), "copy")?;
                if tmp == to || tmp == from && src.identity == dst.identity {
                    return Err(FAILED);
                }
                if !directory
                    && t.view["totalItems"] == 1
                    && self.next_root == self.plan.paths.len()
                {
                    t.view["totalBytes"] = attrs["size"].clone();
                }
                let tree_move = (directory && self.plan.moving).then(|| TreeMove {
                    pending: VecDeque::from([Work::Entry(from.clone(), to.clone())]),
                    items: VecDeque::new(),
                });
                self.entry = Some(PendingEntry {
                    tree_move,
                    from,
                    to,
                    tmp,
                    attrs,
                    offset: 0,
                    base,
                    staged: false,
                    direct: Direct::default(),
                    method,
                    link: None,
                });
            } else {
                return Err(UNSUPPORTED);
            }
        }
        if let Some(f) = &mut self.entry {
            let directory = f.attrs["kind"] == "directory";
            if let Some(tree) = &mut f.tree_move {
                if tree.capture(host, src)? {
                    t.view["state"] = json!("preparing");
                    return Ok(false);
                }
            }
            if (!directory || !f.staged) && !f.copy(host, src, dst, t)? {
                if directory && t.view["fallback"] == true {
                    // Revisit the same root with the paged SFTP walker only after
                    // the worker has confirmed that it did not start a copy.
                    let entry = self.entry.take().ok_or(FAILED)?;
                    self.pending.push_front(Work::Entry(entry.from, entry.to));
                }
                return Ok(false);
            }
            if let Some(tree) = &mut f.tree_move {
                if let Some(item) = tree.items.pop_front() {
                    let removal = item.verify(host, src, dst, &f.to, &f.tmp)?;
                    self.removals.push(removal);
                    return Ok(false);
                }
            }
            let size = f.attrs["size"].as_u64().unwrap_or_default();
            if src.attrs(host, &f.from)? != f.attrs {
                return Err(SOURCE_CHANGED);
            }
            let staged = dst.attrs(host, &f.tmp)?;
            if directory {
                if staged["kind"] != "directory" {
                    return Err(SIZE_MISMATCH);
                }
            } else if let Some(link) = &f.link {
                if staged["kind"] != "link"
                    || readlink(host, src, &f.from)? != *link
                    || readlink(host, dst, &f.tmp)? != *link
                {
                    return Err(SOURCE_CHANGED);
                }
            } else if staged["kind"] != "file" || staged["size"] != size {
                return Err(SIZE_MISMATCH);
            } else if let Some(mode) = f.attrs["mode"].as_u64() {
                dst.call(host, "file.chmod", json!({"path":f.tmp,"mode":mode&0o777}))?;
            }
            f.stage_session(src, dst)
                .rename(host, &f.tmp, &f.to, self.plan.overwrite)?;
            f.staged = false;
            if self.plan.moving && !directory {
                let copy = dst.attrs(host, &f.to).map_err(|_| UNKNOWN)?;
                if copy["kind"] != f.attrs["kind"] || (f.link.is_none() && copy["size"] != size) {
                    return Err(UNKNOWN);
                }
                self.removals.push(Removal {
                    from: f.from.clone(),
                    to: f.to.clone(),
                    file: Some(metadata(&f.attrs, &copy)),
                    link: f.link.take(),
                });
            }
            self.entry = None;
        }
        t.view["completedItems"] = json!(t.view["completedItems"].as_u64().unwrap_or_default() + 1);
        Ok(self.next_root == self.plan.paths.len()
            && self.pending.is_empty()
            && self.removals.is_empty())
    }
}

fn load_children(
    pending: &mut VecDeque<Work>,
    host: &dyn Host,
    src: &Session,
    task: Option<&mut Task>,
    (from, to): (String, String),
    cursor: Option<Cursor>,
) -> Result<(), Problem> {
    let (listing, next) = src.list_page(host, &from, cursor)?;
    let entries = listing["entries"].as_array().ok_or(FAILED)?;
    if let Some(t) = task {
        t.view["totalItems"] =
            json!(t.view["totalItems"].as_u64().unwrap_or_default() + entries.len() as u64);
    }
    // The cursor owns the original order even when moving earlier children.
    if let Some(cursor) = next {
        pending.push_front(Work::More {
            from: from.clone(),
            to: to.clone(),
            cursor,
        });
    }
    for entry in entries.iter().rev() {
        let name = text(&entry["name"])?;
        if name.contains('/') || matches!(name, "." | "..") {
            return Err(INVALID_FILE);
        }
        pending.push_front(Work::Entry(join(&from, name), join(&to, name)));
    }
    Ok(())
}

fn readlink(host: &dyn Host, s: &Session, p: &str) -> Result<String, Problem> {
    let result = s.call(host, "file.readlink", json!({"path":p}))?;
    Ok(path_value(&result["target"])?.to_owned())
}

// A directory move dispatches one remote copy. Only entries recorded before
// dispatch and verified in the stage may later be removed from the source.
struct TreeMove {
    pending: VecDeque<Work>,
    items: VecDeque<MoveItem>,
}

struct MoveItem {
    from: String,
    to: String,
    attrs: Value,
    link: Option<String>,
}

impl TreeMove {
    fn capture(&mut self, host: &dyn Host, src: &Session) -> Result<bool, Problem> {
        match self.pending.pop_front() {
            None => return Ok(false),
            Some(Work::More { from, to, cursor }) => {
                load_children(&mut self.pending, host, src, None, (from, to), Some(cursor))?;
            }
            Some(Work::Entry(from, to)) => {
                let attrs = src.attrs(host, &from)?;
                let link = match attrs["kind"].as_str() {
                    Some("directory") => {
                        load_children(
                            &mut self.pending,
                            host,
                            src,
                            None,
                            (from.clone(), to.clone()),
                            None,
                        )?;
                        None
                    }
                    Some("link") => Some(readlink(host, src, &from)?),
                    Some("file") => None,
                    _ => return Err(UNSUPPORTED),
                };
                self.items.push_back(MoveItem {
                    from,
                    to,
                    attrs,
                    link,
                });
            }
        }
        Ok(true)
    }
}

impl MoveItem {
    fn verify(
        self,
        host: &dyn Host,
        src: &Session,
        dst: &Session,
        root: &str,
        stage: &str,
    ) -> Result<Removal, Problem> {
        if src.attrs(host, &self.from)? != self.attrs {
            return Err(SOURCE_CHANGED);
        }
        let path = format!("{stage}{}", self.to.strip_prefix(root).ok_or(INVALID_FILE)?);
        let mut copy = dst.attrs(host, &path)?;
        if copy["kind"] != self.attrs["kind"] {
            return Err(SIZE_MISMATCH);
        }
        if let Some(link) = &self.link {
            if readlink(host, src, &self.from)? != *link || readlink(host, dst, &path)? != *link {
                return Err(SOURCE_CHANGED);
            }
        } else if copy["kind"] == "file" && copy["size"] != self.attrs["size"] {
            return Err(SIZE_MISMATCH);
        }
        copy["path"] = json!(self.to);
        let file = (copy["kind"] != "directory").then(|| metadata(&self.attrs, &copy));
        Ok(Removal {
            from: self.from,
            to: self.to,
            file,
            link: self.link,
        })
    }
}

impl Removal {
    fn commit(self, host: &dyn Host, src: &Session, dst: &Session) -> Result<(), Problem> {
        let current = src.attrs(host, &self.from)?;
        let published = dst.attrs(host, &self.to)?;
        if let Some(expected) = self.file {
            if metadata(&current, &published) != expected {
                return Err(SOURCE_CHANGED);
            }
        } else if current["kind"] != "directory" || published["kind"] != "directory" {
            return Err(CONFLICT);
        }
        if let Some(link) = self.link {
            if readlink(host, src, &self.from)? != link || readlink(host, dst, &self.to)? != link {
                return Err(SOURCE_CHANGED);
            }
        }
        // Never recursively remove a folder. New children must survive.
        src.remove(host, &self.from, false).map_err(|_| UNKNOWN)
    }
}

impl PendingEntry {
    // Local direct copies use the source handle even when the same server
    // is also open in a second session. All SFTP writes use the destination.
    fn stage_session<'a>(&self, src: &'a Session, dst: &'a Session) -> &'a Session {
        if self.method == Method::Local {
            src
        } else {
            dst
        }
    }

    fn copy(
        &mut self,
        host: &dyn Host,
        src: &Session,
        dst: &Session,
        t: &mut Task,
    ) -> Result<bool, Problem> {
        let method = self.method;
        if self.attrs["kind"] == "link" {
            // Recreate the link itself, including relative or dangling targets.
            // Following it here could copy a different tree or alter its target.
            let link = readlink(host, src, &self.from)?;
            self.method = Method::Sftp;
            self.staged = true;
            dst.call(
                host,
                "file.symlink",
                json!({"path":self.tmp,"target":link,"stage":true}),
            )?;
            self.link = Some(link);
            t.view["method"] = json!("sftp");
            return Ok(true);
        }
        let directory = self.attrs["kind"] == "directory";
        let size = if directory {
            0
        } else {
            self.attrs["size"].as_u64().ok_or(FAILED)?
        };
        if method != Method::Sftp && t.view["fallback"] != true {
            match self
                .direct
                .step(host, src, dst, method, &self.from, &self.tmp)?
            {
                Outcome::Running { bytes, method } => {
                    if let Some(actual) = method {
                        t.view["method"] = json!(actual.name());
                        let progress = if directory { bytes } else { bytes.min(size) };
                        t.progress(self.base.saturating_add(progress), "");
                    } else {
                        t.view["state"] = json!("connecting")
                    }
                    return Ok(false);
                }
                Outcome::Copied {
                    method: actual,
                    bytes,
                } => {
                    if !self.direct.close(host, src)? {
                        return Err(UNKNOWN);
                    }
                    self.staged = true;
                    t.view["method"] = json!(actual.name());
                    t.progress(
                        self.base
                            .saturating_add(if directory { bytes } else { size }),
                        "",
                    );
                    return Ok(true);
                }
                Outcome::Unavailable => {
                    if self.direct.close(host, src)? {
                        self.staged = true;
                        return Err(UNKNOWN);
                    }
                    t.view["fallback"] = json!(true);
                }
            }
        }
        if directory {
            return Ok(false);
        }
        t.view["method"] = json!("sftp");
        let data = if size == 0 {
            vec![]
        } else {
            src.read(
                host,
                &self.from,
                self.offset,
                (size - self.offset).min(CHUNK),
            )?
        };
        self.method = Method::Sftp;
        self.staged = true;
        if let Err(error) = dst.write(host, &self.tmp, self.offset, &data, true) {
            if self.offset == 0 && error == EXISTS {
                self.staged = false;
            }
            return Err(error);
        }
        self.offset += data.len() as u64;
        t.progress(self.base.saturating_add(self.offset), filename(&self.from));
        Ok(self.offset == size)
    }
}
