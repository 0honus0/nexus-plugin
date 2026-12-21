use super::*;
use crate::{
    remote::{dial, Cursor, Open, Session},
    stream::Body,
    transfer::Task,
    tree::Ticket,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex, TryLockError};

// Registration alone creates no state. Only a clean stop returns to None.
static STATE: Mutex<Option<State>> = Mutex::new(None);

pub fn reset() -> bool {
    reset_state(&STATE)
}

fn reset_state(state: &Mutex<Option<State>>) -> bool {
    let mut slot = match state.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    // A skipped stop must still drop the streams and join their producers,
    // but there is no longer a host callback to close remote handles.
    let stopped = slot.take().is_none();
    stopped && !state.is_poisoned() && !stream::worker_failed()
}

// Only these fields change while jobs run. Do not copy paths or build a
// second JSON object per subscriber for every task in a large queue.
const PHASE: [&str; 5] = ["state", "method", "fallback", "destination", "retryable"];
const COUNTERS: [&str; 6] = [
    "bytes",
    "totalBytes",
    "completedItems",
    "totalItems",
    "currentFile",
    "speed",
];

#[derive(PartialEq)]
struct Activity {
    phase: [Value; PHASE.len()],
    counters: [Value; COUNTERS.len()],
}

impl Activity {
    fn read(task: &Task) -> Option<Self> {
        (!task.done()).then(|| Self {
            phase: PHASE.map(|key| task.view[key].clone()),
            counters: COUNTERS.map(|key| task.view[key].clone()),
        })
    }

    fn progress(&self, task: &Task) -> Value {
        let mut update = json!({"id":task.id(), "updatedAt":task.view["updatedAt"]});
        for (key, value) in COUNTERS.into_iter().zip(&self.counters) {
            update[key] = value.clone();
        }
        update
    }
}

#[derive(Default)]
struct Observer {
    owner: String,
    snapshot: Option<HashSet<String>>,
    active: HashMap<String, Activity>,
    tasks: HashSet<String>,
    removed: Vec<String>,
    directories: HashSet<String>,
}

#[derive(Default)]
pub struct State {
    pub sessions: HashMap<String, Session>,
    // HTTP clients can disappear before receiving or closing a page.
    pub listings: HashMap<String, (String, u64)>,
    pub bodies: nexus_plugin::http::Bodies<Body>,
    pub(super) uploads: HashMap<String, uploads::Upload>,
    pub(super) writes: HashMap<String, uploads::Write>,
    pub tickets: HashMap<String, Ticket>,
    pub tasks: VecDeque<Task>,
    pub(super) job_search_end: usize,
    pub deferred: Vec<(String, String)>,
    pub(super) cleanup_unconfirmed: bool,
    observers: HashMap<String, Observer>,
    check_at: u64,
    inactive: HashMap<String, u64>,
}

pub fn dispatch(host: &dyn Host, method: &str, input: Value) -> ResultValue {
    let mut slot = STATE.lock().map_err(|_| INTERNAL)?;
    let state = slot.get_or_insert_with(State::default);
    match method {
        "http.handle" => state.http(host, serde_json::from_value(input).map_err(|_| INVALID)?),
        "request.resume" => state.resume_upload(host, input),
        "ws.handle" => state.ws(host, input),
        nexus_plugin::http::RESPONSE_BODY => state.stream(host, input),
        "plugin.tick" => {
            state.tick(host);
            Ok(json!({}))
        }
        "plugin.stop" => {
            if !state.stop(host) {
                return Err(FAILED);
            }
            *slot = None;
            Ok(json!({}))
        }
        _ => Err(NOT_FOUND),
    }
}

impl State {
    pub fn stop(&mut self, host: &dyn Host) -> bool {
        for id in self.sessions.keys().cloned().collect::<Vec<_>>() {
            self.close(host, &id);
        }
        let closed = !self.cleanup_unconfirmed
            && self.deferred.is_empty()
            && self.tasks.iter().all(Task::done);
        *self = Self::default();
        closed && !stream::worker_failed()
    }

    // Only the idempotent close of an owned stage may be attempted again.
    // Do not repeat a write or publication when its reply was lost.
    pub fn cleanup_upload(&mut self, host: &dyn Host, session: &Session, path: String) {
        if session.close_stage(host, &path).is_err() {
            self.deferred.push((session.id.clone(), path));
        }
    }

    pub fn tick(&mut self, host: &dyn Host) {
        let time = now();
        self.expire_uploads(host, time);
        self.tickets.retain(|_, t| t.expires > time);
        self.listings.retain(|cursor, (sid, expires)| {
            if *expires > time {
                return true;
            }
            if let Some(session) = self.sessions.get(sid) {
                session.close_listing(host, cursor);
            }
            false
        });

        for (sid, path) in std::mem::take(&mut self.deferred) {
            if let Some(s) = self.sessions.get(&sid) {
                self.cleanup_unconfirmed |= s.close_stage(host, &path).is_err();
            }
        }
        let mut expired = Vec::new();
        self.bodies.retain(|body| match body {
            Body::Json(s) => s.expires > time,
            Body::Download(d) if d.expires <= time => {
                d.close_sources(host);
                expired.extend(d.task.take());
                false
            }
            _ => true,
        });
        for id in expired {
            self.finish(&id, "canceled", None);
        }
        let check = time >= self.check_at;
        if check {
            self.check_at = time + 15000;
            // Do not cap active users' history by task or file count. Reclaim
            // abandoned history after a reconnect grace period instead.
            let owners: HashSet<_> = self
                .sessions
                .values()
                .map(|s| &s.owner)
                .chain(self.observers.values().map(|o| &o.owner))
                .collect();
            self.inactive.retain(|owner, _| !owners.contains(owner));
            self.tasks.retain(|t| {
                if !t.done() || owners.contains(&t.owner) {
                    return true;
                }
                let since = self.inactive.entry(t.owner.clone()).or_insert(time);
                time.saturating_sub(*since) < 600000
            });
            self.inactive
                .retain(|_, since| time.saturating_sub(*since) < 600000);
        }
        let closed: Vec<_> = self
            .sessions
            .values()
            .filter(|s| {
                (s.socket.is_none() && s.expires <= time)
                    || check
                        && s.call(host, "session.state", json!({}))
                            .is_ok_and(|v| v["state"] == "closed")
            })
            .map(|s| s.id.clone())
            .collect();
        for id in closed {
            self.close(host, &id);
        }
        // Coalesce cheap local steps without polling an in-flight transfer
        // repeatedly. Slow remote operations naturally yield after one step.
        let start = std::time::Instant::now();
        while !host.request().cancelled() && self.advance(host) && start.elapsed().as_millis() < 12
        {
        }
    }
    pub fn session(&self, id: &str, owner: &str) -> Result<&Session, Problem> {
        self.sessions
            .get(id)
            .filter(|s| s.owner == owner)
            .ok_or(MISSING)
    }
    pub fn changed(&mut self, s: &Session) {
        let ids: Vec<_> = self
            .sessions
            .values()
            .filter(|other| other.identity == s.identity && other.owner == s.owner)
            .map(|other| other.id.clone())
            .collect();
        for observer in self.observers.values_mut().filter(|o| o.owner == s.owner) {
            observer.directories.extend(ids.iter().cloned());
        }
    }
    pub fn notify(&mut self, id: &str) {
        if let Some(task) = self.tasks.iter().find(|t| t.id() == id) {
            for o in self
                .observers
                .values_mut()
                .filter(|o| o.owner == task.owner)
            {
                // A pending snapshot entry will already contain this change.
                if !o.snapshot.as_ref().is_some_and(|page| page.contains(id)) {
                    o.tasks.insert(id.into());
                }
            }
        }
    }
    pub fn forget(&mut self, index: usize) {
        if let Some(task) = self.tasks.remove(index) {
            for o in self
                .observers
                .values_mut()
                .filter(|o| o.owner == task.owner)
            {
                if let Some(snapshot) = &mut o.snapshot {
                    snapshot.remove(task.id());
                }
                o.active.remove(task.id());
                o.tasks.remove(task.id());
                o.removed.push(task.id().into());
            }
        }
    }
    fn close(&mut self, host: &dyn Host, id: &str) {
        if let Some(session) = self.sessions.remove(id) {
            self.deferred.retain(|(sid, path)| {
                if sid != id {
                    return true;
                }
                self.cleanup_unconfirmed |= session.close_stage(host, path).is_err();
                false
            });
            let ids: Vec<_> = self
                .tasks
                .iter()
                .filter(|t| !t.done() && t.sessions().iter().any(|s| s == id))
                .map(|t| t.id().to_owned())
                .collect();
            for id in ids {
                self.cleanup_unconfirmed |= self.cancel(host, &session.owner, &id, false).is_err();
            }
            self.tickets.retain(|_, t| t.session_id != id);
            self.listings.retain(|_, (sid, _)| sid != id);
            self.bodies
                .retain(|body| !matches!(body,Body::Download(d) if d.session.id==id));
            self.cleanup_unconfirmed |= !session.close(host);
        }
    }

    pub fn http(&mut self, host: &dyn Host, mut req: Request) -> ResultValue {
        // Large JSON requests arrive through the same scoped upload callback
        // as files. Binary file and multipart routes consume their own bytes.
        if !req.upload.is_empty()
            && req.headers.get("content-type").is_some_and(|v| {
                v.split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
            && !(req.method == "PUT" && req.path.ends_with("/file"))
        {
            if req.method == "PUT" && req.path.ends_with("/text") {
                return Err(INVALID_FILE);
            }
            stream::json_input(host, &mut req)?;
        }
        let result = self.route(host, req)?;
        self.json_response(host, result)
    }

    fn route(&mut self, host: &dyn Host, req: Request) -> ResultValue {
        let parts: Vec<_> = req.path.split('/').collect();
        let owner = &req.session;
        match (req.method.as_str(), parts.as_slice()) {
            (_, ["", "path-history"]) => history(host, &req),
            ("GET", ["", "sessions"]) => {
                let items: Vec<_> = self
                    .sessions
                    .values()
                    .filter(|s| &s.owner == owner)
                    .map(Session::info)
                    .collect();
                Ok(reply(200, json!({"items":items})))
            }
            ("POST", ["", kind @ ("sessions" | "terminal-sessions")]) => {
                if owner.is_empty() {
                    return Err(INVALID);
                }
                let endpoint = req.body.get("endpoint");
                if (*kind == "terminal-sessions") != endpoint.is_some() {
                    return Err(INVALID);
                }
                let result = match dial(host, owner, &req.body, &mut self.cleanup_unconfirmed)? {
                    Open::Trust(value) => value,
                    Open::Ready(session, origin) => {
                        let result =
                            json!({"state":"opened","session":session.info(),"origin":origin});
                        self.sessions.insert(session.id.clone(), session);
                        result
                    }
                };
                Ok(reply(200, json!({"result":result})))
            }
            ("DELETE", ["", "sessions", id]) => {
                if self.session(id, owner).is_ok() {
                    self.close(host, id);
                }
                Ok(empty_reply())
            }
            (method, ["", "sessions", id, tail @ ..]) => {
                let session = self.session(id, owner)?.clone();
                match (method, tail) {
                    ("GET" | "DELETE", ["directory"]) => self.directory(host, &session, &req),
                    ("GET" | "HEAD", ["file"]) => self.download(host, &session, &req),
                    ("POST", ["uploads"]) => self.upload(host, &session, &req, None),
                    ("DELETE", ["uploads", task]) => self.abort_multipart(
                        host,
                        &session,
                        task,
                        req.query.get("reason").map(String::as_str),
                    ),
                    ("PUT", ["uploads", task, "parts", index]) => {
                        self.upload_part(host, &session, task, index, &req)
                    }
                    ("POST", ["uploads", task, "complete"]) => {
                        self.complete_upload(host, &session, task)
                    }
                    ("PUT", ["file"]) => self.upload(host, &session, &req, None),
                    ("GET", ["text"]) => self.read_text(host, &session, &req),
                    ("PUT", ["text"]) => {
                        self.upload(host, &session, &req, Some(text_file::Save::parse(&req)?))
                    }
                    ("POST", ["files", "upload-tree", "preview"]) => {
                        tree::preview(host, &session, req.body)
                    }
                    ("POST", ["files", "upload-tree"]) => self.upload_tree(host, &session, &req),
                    ("POST", ["files", "download-archive"]) => {
                        self.ticket(host, &session, &req.body)
                    }
                    ("GET" | "HEAD", ["files", "download-archive", ticket]) => {
                        self.archive(host, &session, ticket, method == "HEAD")
                    }
                    ("GET", _) => session.query(host, &req, tail),
                    (
                        "POST",
                        ["files", operation @ ("transfer" | "send" | "compress" | "extract")],
                    ) => self.start(host, &session, operation, &req.body),
                    ("POST", _) => {
                        let result = session.mutate(host, &req.body, tail);
                        self.changed(&session);
                        result
                    }
                    _ => Err(NOT_FOUND),
                }
            }
            (method, ["", "transfers", tail @ ..]) => {
                self.controls(host, owner, method, tail, &req.body)
            }
            _ => handle(host, req).map(|(status, body)| reply(status, body)),
        }
    }

    fn directory(&mut self, host: &dyn Host, session: &Session, req: &Request) -> ResultValue {
        let cursor = req.query.get("cursor");
        let closing = req.method == "DELETE";
        if let Some(id) = cursor {
            if self
                .listings
                .get(id)
                .is_none_or(|(sid, _)| sid != &session.id)
            {
                return if closing {
                    Ok(empty_reply())
                } else {
                    Err(INVALID_FILE)
                };
            }
            self.listings.remove(id);
            if closing {
                session.close_listing(host, id);
                return Ok(empty_reply());
            }
        } else if closing {
            return Err(INVALID_FILE);
        }
        let query = || {
            let dir = path(req.query.get("path").ok_or(INVALID_FILE)?)?;
            let offset = req
                .query
                .get("offset")
                .map(|s| s.parse::<usize>())
                .transpose()
                .map_err(|_| INVALID_FILE)?
                .unwrap_or_default();
            if cursor.is_some() != (offset > 0) {
                return Err(INVALID_FILE);
            }
            Ok((
                dir,
                cursor.map(|id| Cursor {
                    id: id.clone(),
                    offset,
                }),
            ))
        };
        let (dir, next) = query().inspect_err(|_| {
            if let Some(id) = cursor {
                session.close_listing(host, id);
            }
        })?;
        let page = session.browser_directory(host, dir, next)?;
        if let Some(id) = page["cursor"].as_str() {
            if host.request().cancelled() {
                session.close_listing(host, id);
                return Err(FAILED);
            }
            self.listings
                .insert(id.into(), (session.id.clone(), now() + 120000));
        }
        Ok(reply(200, page))
    }

    pub fn ws(&mut self, host: &dyn Host, req: Value) -> ResultValue {
        let id = text(&req["id"])?;
        let owner = text(&req["session"])?;
        let event = text(&req["event"])?;
        let send =
            |payload: Value| json!({"frames":[{"data":STANDARD.encode(payload.to_string())}]});
        match text(&req["path"])? {
            "/file-session" => {
                let sid = text(&req["query"]["sessionId"])?;
                let Some(session) = self.sessions.get_mut(sid).filter(|s| s.owner == owner) else {
                    return Ok(json!({"close":1008}));
                };
                match event {
                    "open" => {
                        // A reconnect can arrive before the old close event. Only the
                        // holder of that attachment may replace a still active socket.
                        let replaces = req["query"]["replaces"].as_str();
                        if replaces.is_some_and(|value| valid_id(value).is_err())
                            || (session.socket.is_some() && session.socket.as_deref() != replaces)
                        {
                            return Ok(json!({"close":1008}));
                        }
                        session.socket = Some(id.into());
                        return Ok(send(json!({"type":"attached","attachmentId":id})));
                    }
                    "close" if session.socket.as_deref() == Some(id) => {
                        if req["code"] == 1000 {
                            self.close(host, sid);
                        } else {
                            session.socket = None;
                            session.expires = now() + 120000;
                        }
                    }
                    // This socket only tracks attachment.
                    "poll" if session.socket.as_deref() == Some(id) => {
                        return Ok(json!({"pollAfterMs":1000}));
                    }
                    _ => return Ok(json!({"close":1008})),
                }
            }
            "/transfers" => {
                match event {
                    "open" => {
                        let pending = self
                            .tasks
                            .iter()
                            .filter(|t| t.owner == owner)
                            .map(|t| t.id().to_owned())
                            .collect();
                        self.observers.insert(
                            id.into(),
                            Observer {
                                owner: owner.into(),
                                snapshot: Some(pending),
                                ..Default::default()
                            },
                        );
                    }
                    "poll" => {}
                    "close" => {
                        self.observers.remove(id);
                        return Ok(json!({}));
                    }
                    _ => return Ok(json!({"close":1008})),
                };
                let Some(o) = self.observers.get_mut(id).filter(|o| o.owner == owner) else {
                    return Ok(json!({"close":1008}));
                };
                if o.snapshot.is_none()
                    && o.tasks.is_empty()
                    && o.directories.is_empty()
                    && o.removed.is_empty()
                {
                    // Keep watching for other windows. An active job uses
                    // the host's low-latency backoff for progress and cancel.
                    return Ok(if o.active.is_empty() {
                        json!({"pollAfterMs":250})
                    } else {
                        json!({})
                    });
                }
                // Changes queue separately so a busy transfer cannot keep
                // earlier snapshot pages cycling ahead of the remaining IDs.
                let snapshot = o.snapshot.is_some();
                let pending = o.snapshot.as_mut().unwrap_or(&mut o.tasks);
                // Leave room for Base64 and framing in the 4 MiB ABI call.
                let mut budget = 2usize << 20;
                let mut tasks = Vec::new();
                let mut progress = Vec::new();
                for task in &self.tasks {
                    if pending.is_empty() {
                        break;
                    }
                    if task.owner != owner || !pending.contains(task.id()) {
                        continue;
                    }
                    let next = Activity::read(task);
                    // A snapshot starts with an empty active map. Only
                    // previously delivered jobs can use a progress patch.
                    let patch = match (o.active.get(task.id()), &next) {
                        (Some(last), Some(current)) if last == current => {
                            pending.remove(task.id());
                            continue;
                        }
                        (Some(last), Some(current)) if last.phase == current.phase => {
                            Some(current.progress(task))
                        }
                        _ => None,
                    };
                    let bytes = patch.as_ref().unwrap_or(&task.view).to_string().len() + 1;
                    if bytes > budget && (!tasks.is_empty() || !progress.is_empty()) {
                        break;
                    }
                    budget = budget.saturating_sub(bytes);
                    if let Some(update) = patch {
                        progress.push(update);
                    } else {
                        tasks.push(&task.view);
                    }
                    if let Some(current) = next {
                        o.active.insert(task.id().into(), current);
                    } else {
                        o.active.remove(task.id());
                    }
                    pending.remove(task.id());
                }
                if snapshot {
                    let more = !pending.is_empty();
                    if !more {
                        o.snapshot = None;
                    }
                    return Ok(send(json!({"type":"snapshot","tasks":tasks,"more":more})));
                }
                let removed = o
                    .removed
                    .drain(..o.removed.len().min(budget / 40))
                    .collect::<Vec<_>>();
                budget -= removed.len() * 40;
                let directories: Vec<_> = o.directories.iter().take(budget / 40).cloned().collect();
                for id in &directories {
                    o.directories.remove(id);
                }
                if tasks.is_empty()
                    && progress.is_empty()
                    && removed.is_empty()
                    && directories.is_empty()
                {
                    return Ok(json!({}));
                }
                return Ok(send(
                    json!({"type":"changed","tasks":tasks,"progress":progress,"removed":removed,"directorySessions":directories}),
                ));
            }
            _ => return Ok(json!({"close":1008})),
        }
        Ok(json!({}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::sync_channel;

    #[test]
    fn poisoned_state_still_joins_its_worker_but_cannot_be_reused() {
        let (signal, ready) = sync_channel(0);
        let (completed, joined) = sync_channel(1);
        let worker = stream::ChunkStream::spawn(move |sender| {
            sender.send(Ok((vec![1], false))).unwrap();
            signal.send(()).unwrap();
            completed
                .send(sender.send(Ok((vec![2], false))).is_err())
                .unwrap();
            Ok(vec![])
        })
        .unwrap();
        ready.recv().unwrap();
        let mut state = State::default();
        let pending = state
            .bodies
            .reserve(&crate::integration::Fixture::default())
            .unwrap();
        state
            .bodies
            .respond(
                pending,
                json!({"status":200}),
                crate::stream::Body::Json(worker),
            )
            .unwrap();
        let slot = Mutex::new(Some(state));
        assert!(std::panic::catch_unwind(|| {
            let _guard = slot.lock().unwrap();
            panic!("interrupted callback");
        })
        .is_err());
        assert!(!reset_state(&slot));
        assert!(joined.try_recv().unwrap());
        assert!(!reset_state(&slot));
    }
}
