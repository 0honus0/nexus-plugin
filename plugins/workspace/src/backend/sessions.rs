use crate::{assets, directory::Directory, history::History, now_ms, valid_id, Reply, FAILED};
use nexus_plugin::{Host, Problem, Request, INVALID, NOT_FOUND};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const SSH: &str = "@nexus-terminal/ssh";
pub const TOOLS: &str = "@nexus-terminal/remote-tools";
const CONNECTIONS: &str = "@nexus-terminal/connections";
const SESSION_LIMIT: usize = 64;
const FIRST_ATTACH: Duration = Duration::from_secs(10);
pub const DETACH: Duration = Duration::from_secs(120);
const TARGET_CHANGED: Problem = Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED");
const CREDENTIAL_CHANGED: Problem = Problem(409, "WORKSPACE_RECONNECT_CREDENTIAL_CHANGED");
const LIMIT: Problem = Problem(409, "WORKSPACE_SESSION_LIMIT");
const BUSY: Problem = Problem(409, "WORKSPACE_SESSION_BUSY");
const MISSING: Problem = Problem(404, "WORKSPACE_SESSION_NOT_FOUND");
pub const DISCONNECTED: Problem = Problem(409, "WORKSPACE_SESSION_DISCONNECTED");

#[derive(Serialize, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Attached,
    Suspended,
    #[default]
    Disconnected,
}

#[derive(Serialize, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Terminal {
    Running,
    #[default]
    Closed,
    Lost,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    connection_id: String,
    endpoint: PublicEndpoint,
    name: String,
    pub state: State,
    pub marked_for_suspend: bool,
    created_at: u64,
    pub terminal: Terminal,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub attachment_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub output_log_id: String,
    #[serde(skip_serializing_if = "Value::is_null")]
    presentation: Value,
}

// A file pane must not infer a live terminal's origin from an editable profile.
// Publish only the actual address, public host pin and an opaque equality check.
#[derive(Serialize, Default)]
struct PublicEndpoint {
    host: String,
    port: u64,
    fingerprint: String,
    binding: String,
}

#[derive(Default)]
struct Endpoint {
    host: String,
    port: u64,
    username: String,
    credential: String,
    updated: Value,
    fingerprint: String,
    route: Value,
}

#[derive(Default)]
pub struct Session {
    pub info: Info,
    endpoint: Endpoint,
    pub handle: String,
    pub shell: String,
    pub socket: String,
    pub status_socket: String,
    pub deadline: Option<Instant>,
    pub next_status: Option<Instant>,
    pub cols: u32,
    pub rows: u32,
    pub generation: u32,
    dial_attempt: u64,
    pub send_snapshot: bool,
    pub output: History,
    pub partial: Vec<u8>,
    pub cleanup_unconfirmed: bool,
    pub directory: Directory,
}

pub struct Registry {
    pub items: HashMap<String, Session>,
    pub dirty: bool,
    cleanup_unconfirmed: bool,
}

impl Default for Registry {
    fn default() -> Self {
        Self {
            items: HashMap::new(),
            dirty: true,
            cleanup_unconfirmed: false,
        }
    }
}

pub fn call(host: &dyn Host, plugin: &str, method: &str, input: Value) -> Value {
    host.invoke(
        c"plugin.call",
        json!({"pluginId":plugin,"method":method,"input":input}),
    )
    .unwrap_or_else(|_| json!({"status":503}))
}

pub fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

pub fn ok(body: Value) -> Value {
    json!({"status":200,"body":body})
}

fn result(v: Value) -> Value {
    ok(json!({"result":v}))
}

fn fingerprint(value: &Value) -> bool {
    string(value).strip_prefix("SHA256:").is_some_and(|v| {
        v.len() == 43
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    })
}

fn valid_trust(body: &Value) -> bool {
    body.get("hostKeyFingerprint").is_none_or(fingerprint)
        && body.get("jumpHostFingerprints").is_none_or(|v| {
            v.as_object()
                .is_some_and(|map| map.iter().all(|(id, pin)| valid_id(id) && fingerprint(pin)))
        })
}

// Only public challenge fields cross into the browser.
fn dial_failure(reply: &Value) -> Reply {
    let body = &reply["body"];
    let code = string(&body["code"]);
    let status = match code {
        "CONNECTIONS_TARGET_CHANGED" => return Err(TARGET_CHANGED),
        "CONNECTIONS_CREDENTIAL_CHANGED" => return Err(CREDENTIAL_CHANGED),
        "CONNECTIONS_NOT_FOUND" | "CONNECTIONS_SSH_ROUTE_UNSUPPORTED" => {
            return Err(Problem(409, "WORKSPACE_CONNECTION_REQUIRED"));
        }
        "CONNECTIONS_CREDENTIAL_REQUIRED" | "CREDENTIALS_NOT_FOUND" if body["stage"] != "jump" => {
            return Err(Problem(409, "WORKSPACE_CREDENTIAL_REQUIRED"));
        }
        "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
        | "CONNECTIONS_TARGET_HOST_KEY_CHANGED"
        | "CONNECTIONS_JUMP_HOST_KEY_CONFIRM"
        | "CONNECTIONS_JUMP_HOST_KEY_CHANGED" => {
            if !fingerprint(&body["fingerprint"]) {
                return Err(FAILED);
            }
            let mut out = json!({"state":"confirm-host","fingerprint":body["fingerprint"]});
            if fingerprint(&body["previousFingerprint"]) {
                out["previousFingerprint"] = body["previousFingerprint"].clone();
            }
            if code.starts_with("CONNECTIONS_JUMP_") {
                if !valid_id(string(&body["connectionId"]))
                    || string(&body["host"]).is_empty()
                    || !matches!(body["port"].as_u64(), Some(1..=65535))
                {
                    return Err(FAILED);
                }
                out["jump"] = json!({"connectionId":body["connectionId"],"host":body["host"],"port":body["port"]});
            }
            return Ok(result(out));
        }
        _ if code.starts_with("SSH_") || code.starts_with("REMOTE_TOOLS_") => 502,
        _ if code.starts_with("CONNECTIONS_") || code.starts_with("CREDENTIALS_") => 409,
        _ => return Err(Problem(502, "WORKSPACE_OPERATION_FAILED")),
    };
    Ok(json!({"status":status,"body":{"code":code}}))
}

// The operation owns the new SSH handle until the shell is accepted.
// Cancellation, rejected metadata and late results all release it.
struct PendingHandle<'a> {
    host: &'a dyn Host,
    cleanup_unconfirmed: &'a mut bool,
    handle: String,
}

impl Drop for PendingHandle<'_> {
    fn drop(&mut self) {
        if !self.handle.is_empty() {
            *self.cleanup_unconfirmed |=
                call(self.host, SSH, "ssh.close", json!({"handle":self.handle}))["status"] != 200;
        }
    }
}

// Record the requested PTY size so a resize during dial can be reconciled.
// There is no reserved session or pending handle while waiting for the RPC.
#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Dial {
    Create {
        connection_id: String,
    },
    Reconnect {
        session_id: String,
        attachment_id: String,
        generation: u32,
        attempt: u64,
        manual: bool,
        cols: u32,
        rows: u32,
    },
}

impl Dial {
    fn dimensions(&self) -> (u32, u32) {
        match self {
            Self::Create { .. } => (80, 24),
            Self::Reconnect { cols, rows, .. } => (*cols, *rows),
        }
    }
}

fn dial_input(body: &Value, allowed: &str, id: &str) -> Reply {
    if !body.as_object().is_some_and(|m| {
        m.keys().all(|key| {
            matches!(key.as_str(), "hostKeyFingerprint" | "jumpHostFingerprints")
                || key == allowed
                || (allowed == "connectionId" && key == "expectedUpdatedAt")
        })
    }) || !valid_trust(body)
    {
        return Err(INVALID);
    }
    let mut input = json!({"id": id});
    if let Some(stamp) = body.get("expectedUpdatedAt") {
        input["expectedUpdatedAt"] = json!(stamp.as_i64().filter(|v| *v >= 0).ok_or(INVALID)?);
    }
    for name in ["hostKeyFingerprint", "jumpHostFingerprints"] {
        if let Some(value) = body.get(name) {
            input[name] = value.clone();
        }
    }
    Ok(input)
}

fn defer(mut input: Value, state: Dial) -> Value {
    let (cols, rows) = state.dimensions();
    input["terminal"] = json!({"term":"xterm-256color","cols":cols,"rows":rows});
    json!({
        "rpc": {"pluginId": CONNECTIONS, "method": "dial", "input": input},
        "state": state,
        "discard": {"pluginId": SSH, "method": "ssh.close"}
    })
}

impl Session {
    fn reconnect(&mut self, body: &Value) -> Reply {
        let mut input = dial_input(body, "manual", &self.info.connection_id)?;
        let manual = body["manual"].as_bool().ok_or(INVALID)?;
        if self.info.state != State::Attached || self.socket.is_empty() {
            return Err(DISCONNECTED);
        }
        if !self.handle.is_empty() {
            return Ok(result(json!({"state":"reconnected"})));
        }
        let old = &self.endpoint;
        input["previousFingerprint"] = json!(old.fingerprint);
        input["expected"] = json!({
            "manual": manual, "host": old.host, "port": old.port, "route": old.route,
            "credentialId": old.credential, "credentialUpdatedAt": old.updated, "username": old.username
        });
        self.dial_attempt = self.dial_attempt.wrapping_add(1);
        Ok(defer(
            input,
            Dial::Reconnect {
                session_id: self.info.id.clone(),
                attachment_id: self.info.attachment_id.clone(),
                generation: self.generation,
                attempt: self.dial_attempt,
                manual,
                cols: self.cols,
                rows: self.rows,
            },
        ))
    }

    fn accept(&mut self, mut pending: PendingHandle<'_>, reply: &Value, dial: &Dial) -> Reply {
        if reply["status"] != 200 {
            return dial_failure(reply);
        }
        let data = &reply["body"];
        let shell = string(&data["shell"]);
        if pending.handle.is_empty() || shell.is_empty() {
            return Err(DISCONNECTED);
        }
        let next = Endpoint {
            host: string(&data["host"]).to_owned(),
            port: data["port"].as_u64().unwrap_or_default(),
            username: string(&data["username"]).to_owned(),
            credential: string(&data["credentialId"]).to_owned(),
            updated: data["credentialUpdatedAt"].clone(),
            fingerprint: string(&data["fingerprint"]).to_owned(),
            route: data["route"].clone(),
        };
        if data["connectionId"] != self.info.connection_id
            || next.host.is_empty()
            || !(1..=65535).contains(&next.port)
            || !fingerprint(&data["fingerprint"])
            || !valid_id(&next.credential)
            || !matches!(next.updated.as_i64(), Some(0..))
            || next.username.is_empty()
            || string(&data["name"]).is_empty()
            || data.get("route").is_none()
            || !(next.route.is_null() || next.route.is_object())
        {
            return Err(FAILED);
        }
        if let Dial::Reconnect { manual, .. } = *dial {
            let old = &self.endpoint;
            if !next.host.eq_ignore_ascii_case(&old.host)
                || next.port != old.port
                || (!manual && old.route != next.route)
            {
                return Err(TARGET_CHANGED);
            }
            if !manual
                && (next.username != old.username
                    || next.credential != old.credential
                    || next.updated != old.updated)
            {
                return Err(CREDENTIAL_CHANGED);
            }
        }
        if dial.dimensions() != (self.cols, self.rows)
            && !crate::terminal::resize(pending.host, &pending.handle, shell, self.cols, self.rows)
        {
            return Err(DISCONNECTED);
        }
        if pending.host.cancelled() {
            return Err(DISCONNECTED);
        }
        self.handle = std::mem::take(&mut pending.handle);
        self.shell = shell.to_owned();
        // The order is part of the file manager's /terminal-sessions contract.
        let binding = json!([
            self.info.connection_id,
            next.host.to_ascii_lowercase(),
            next.port,
            next.username,
            next.credential,
            next.updated,
            next.route,
            next.fingerprint
        ]);
        self.info.endpoint = PublicEndpoint {
            host: next.host.clone(),
            port: next.port,
            fingerprint: next.fingerprint.clone(),
            binding: format!("{:x}", Sha256::digest(binding.to_string())),
        };
        self.endpoint = next;
        self.info.terminal = Terminal::Running;
        self.directory = Directory::default();
        if matches!(dial, Dial::Create { .. }) {
            self.info.name = string(&data["name"]).to_owned();
            self.deadline = Some(Instant::now() + FIRST_ATTACH);
            Ok(result(json!({"state":"created","session":self.info})))
        } else {
            self.output.append(
                "\x1b[?1049l\x1b[?2004l\x1b[0m\r\n",
                self.info.marked_for_suspend,
            );
            self.generation = self.generation.wrapping_add(1);
            self.send_snapshot = true;
            Ok(result(json!({"state":"reconnected"})))
        }
    }

    pub fn close(&mut self, host: &dyn Host) {
        self.close_status(host);
        if !self.handle.is_empty() {
            self.cleanup_unconfirmed |=
                call(host, SSH, "ssh.close", json!({"handle":self.handle}))["status"] != 200;
            self.handle.clear();
            self.shell.clear();
        }
    }

    pub fn suspend(&mut self, host: &dyn Host) {
        self.info.state = State::Suspended;
        self.deadline = None;
        self.socket.clear();
        self.close_status(host);
        self.directory.input();
    }

    fn mark(&mut self, host: &dyn Host, marked: bool) -> Result<(), Problem> {
        if marked && !self.info.marked_for_suspend {
            self.info.output_log_id = host.uuid()?;
        } else if !marked && self.info.marked_for_suspend {
            self.info.output_log_id.clear();
            self.output.unmark();
        }
        self.info.marked_for_suspend = marked;
        Ok(())
    }
}

impl Registry {
    fn list(&self) -> Value {
        let mut items: Vec<_> = self.items.values().map(|s| &s.info).collect();
        items.sort_unstable_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
        json!({"items":items})
    }

    pub fn flush(&mut self, host: &dyn Host) {
        if self.dirty
            && host
                .invoke(
                    c"state.publish",
                    json!({"name":"sessions","state":self.list()}),
                )
                .is_ok()
        {
            self.dirty = false;
        }
    }

    pub fn tick(&mut self, host: &dyn Host) {
        let now = Instant::now();
        self.items.retain(|_, s| {
            if !s.socket.is_empty() {
                return true;
            }
            if s.deadline.is_some_and(|t| now >= t) {
                self.dirty = true;
                if s.info.marked_for_suspend && !s.handle.is_empty() {
                    s.suspend(host);
                } else {
                    s.close(host);
                    self.cleanup_unconfirmed |= s.cleanup_unconfirmed;
                    return false;
                }
            } else if s.info.terminal == Terminal::Running {
                s.poll(host, &mut self.dirty);
            }
            true
        });
    }

    pub fn stop(&mut self, host: &dyn Host) -> bool {
        for (_, mut session) in self.items.drain() {
            session.close(host);
            self.cleanup_unconfirmed |= session.cleanup_unconfirmed;
        }
        self.dirty = true;
        !self.cleanup_unconfirmed
    }

    pub fn remove(&mut self, host: &dyn Host, id: &str) {
        if let Some(mut s) = self.items.remove(id) {
            s.close(host);
            self.cleanup_unconfirmed |= s.cleanup_unconfirmed;
            self.dirty = true;
        }
    }

    pub fn release(&mut self, host: &dyn Host, id: &str) {
        let Some(s) = self.items.get_mut(id) else {
            return;
        };
        if s.info.state == State::Suspended {
            return;
        }
        if s.info.marked_for_suspend && !s.handle.is_empty() {
            s.suspend(host);
            self.dirty = true;
        } else {
            self.remove(host, id);
        }
    }

    fn create(&self, body: &Value) -> Reply {
        let connection_id = string(&body["connectionId"]);
        if !valid_id(connection_id) {
            return Err(INVALID);
        }
        if self.items.len() >= SESSION_LIMIT {
            return Err(LIMIT);
        }
        Ok(defer(
            dial_input(body, "connectionId", connection_id)?,
            Dial::Create {
                connection_id: connection_id.to_owned(),
            },
        ))
    }

    pub fn resume(&mut self, host: &dyn Host, mut input: Value) -> Reply {
        // The host transfers a successful result exactly once. Own it before
        // checking cancellation or stale state, including malformed requests.
        let reply = &input["reply"];
        let pending = PendingHandle {
            host,
            cleanup_unconfirmed: &mut self.cleanup_unconfirmed,
            handle: if matches!(reply["status"].as_u64(), Some(200..=299)) {
                string(&reply["body"]["handle"]).to_owned()
            } else {
                String::new()
            },
        };
        if host.cancelled() {
            return Err(DISCONNECTED);
        }
        let state: Dial = serde_json::from_value(input.get_mut("state").ok_or(INVALID)?.take())
            .map_err(|_| INVALID)?;
        let reply = &input["reply"];
        match &state {
            Dial::Create { connection_id } => {
                if !valid_id(connection_id) {
                    return Err(INVALID);
                }
                if self.items.len() >= SESSION_LIMIT {
                    return Err(LIMIT);
                }
                if reply["status"] != 200 {
                    return dial_failure(reply);
                }
                let id = host.uuid()?;
                if !valid_id(&id) || self.items.contains_key(&id) {
                    return Err(FAILED);
                }
                let (cols, rows) = state.dimensions();
                let mut session = Session {
                    cols,
                    rows,
                    info: Info {
                        id: id.clone(),
                        connection_id: connection_id.clone(),
                        created_at: now_ms(),
                        ..Info::default()
                    },
                    ..Session::default()
                };
                let response = session.accept(pending, reply, &state)?;
                if !session.handle.is_empty() {
                    self.items.insert(id, session);
                    self.dirty = true;
                }
                Ok(response)
            }
            Dial::Reconnect {
                session_id,
                attachment_id,
                generation,
                attempt,
                ..
            } => {
                let session = self.items.get_mut(session_id).ok_or(MISSING)?;
                if session.info.state != State::Attached
                    || session.socket.is_empty()
                    || session.info.attachment_id != *attachment_id
                    || session.generation != *generation
                    || session.dial_attempt != *attempt
                    || !session.handle.is_empty()
                {
                    return Err(BUSY);
                }
                let response = session.accept(pending, reply, &state)?;
                self.dirty |= session.send_snapshot;
                Ok(response)
            }
        }
    }

    pub fn http(&mut self, host: &dyn Host, mut req: Request) -> Reply {
        let method = req.method.as_str();
        if req.path == "/sessions" {
            if !req.query.is_empty() {
                return Err(INVALID);
            }
            return match method {
                "GET" if req.body.as_object().is_some_and(|m| !m.is_empty()) => Err(INVALID),
                "GET" => Ok(ok(self.list())),
                "POST" => self.create(&req.body),
                _ => Err(NOT_FOUND),
            };
        }
        let rest = req.path.strip_prefix("/sessions/").ok_or(NOT_FOUND)?;
        let (id, action) = rest.split_once('/').unwrap_or((rest, ""));
        if !valid_id(id) {
            return Err(INVALID);
        }
        let empty = json!({"status":204});
        let Some(s) = self.items.get_mut(id) else {
            return if matches!(
                (method, action),
                ("DELETE", "" | "suspended") | ("POST", "release")
            ) {
                Ok(empty)
            } else {
                Err(MISSING)
            };
        };
        match (method, action) {
            ("POST", "reconnect") => s.reconnect(&req.body),
            ("DELETE", "") => {
                self.remove(host, id);
                Ok(empty)
            }
            ("GET" | "POST", "terminal-directory") => s.terminal_directory(host, &req),
            ("PATCH", "mark") | ("POST", "release" | "suspend") => {
                if action == "release" && s.info.state == State::Suspended {
                    return Ok(empty);
                }
                let attachment = string(&req.body["attachmentId"]);
                if req.body.get("attachmentId").is_some() && !valid_id(attachment) {
                    return Err(INVALID);
                }
                if attachment != s.info.attachment_id {
                    return Err(BUSY);
                }
                if action == "mark" {
                    let marked = req.body["marked"].as_bool().ok_or(INVALID)?;
                    if s.info.state != State::Attached || s.info.terminal != Terminal::Running {
                        return Err(BUSY);
                    }
                    s.mark(host, marked)?;
                    self.dirty = true;
                    return Ok(ok(json!(s.info)));
                }
                let mut presentation = Value::Null;
                if let Some(v) = req.body.get_mut("presentation") {
                    if !valid_presentation(v) {
                        return Err(INVALID);
                    }
                    presentation = v.take();
                }
                if action == "release" {
                    if !presentation.is_null() {
                        s.info.presentation = presentation;
                    }
                    self.release(host, id);
                    return Ok(empty);
                }
                if s.info.state != State::Suspended {
                    if s.handle.is_empty() || s.info.terminal != Terminal::Running {
                        return Err(DISCONNECTED);
                    }
                    s.mark(host, true)?;
                    if !presentation.is_null() {
                        s.info.presentation = presentation;
                    }
                    s.suspend(host);
                    self.dirty = true;
                }
                Ok(ok(json!(s.info)))
            }
            ("GET", "history" | "history/export")
            | ("HEAD", "history/export")
            | ("PATCH" | "DELETE", "suspended") => {
                let log_id = if method == "PATCH" {
                    string(&req.body["logId"])
                } else {
                    req.query
                        .get("logId")
                        .map(String::as_str)
                        .unwrap_or_default()
                };
                if !valid_id(log_id) {
                    return Err(INVALID);
                }
                if log_id != s.info.output_log_id {
                    return Err(MISSING);
                }
                match (method, action) {
                    ("PATCH", _) => {
                        let name = string(&req.body["name"]).trim();
                        if name.is_empty() || name.encode_utf16().count() > 160 {
                            return Err(INVALID);
                        }
                        s.info.name = name.to_owned();
                        self.dirty = true;
                        Ok(ok(json!(s.info)))
                    }
                    ("DELETE", _) => {
                        if s.info.state != State::Suspended {
                            return Err(BUSY);
                        }
                        self.remove(host, id);
                        Ok(empty)
                    }
                    (_, "history/export") => {
                        let mut name = String::new();
                        for ch in s.info.name.chars().take(60) {
                            if ch.is_alphanumeric() || matches!(ch, '_' | '-') {
                                name.push(ch);
                            } else if !name.ends_with('-') {
                                name.push('-');
                            }
                        }
                        let headers = json!({
                            "content-length":s.output.len().to_string(),
                            "content-type":"application/octet-stream",
                            "content-disposition":format!("attachment; filename*=UTF-8''ssh-{}-{id}.log",utf8_percent_encode(&name,NON_ALPHANUMERIC)),
                            "cache-control":"no-store",
                        });
                        if method == "HEAD" {
                            return Ok(json!({"status":200,"headers":headers}));
                        }
                        s.output.export(host, headers)
                    }
                    _ => {
                        let before = req
                            .query
                            .get("before")
                            .map(|v| v.parse::<usize>())
                            .transpose()
                            .map_err(|_| INVALID)?;
                        Ok(ok(s.output.page(before)))
                    }
                }
            }
            _ => Err(NOT_FOUND),
        }
    }
}

fn valid_presentation(value: &mut Value) -> bool {
    let Some(profiles) = value.as_object_mut() else {
        return false;
    };
    profiles.iter_mut().all(|(name, profile)| {
        if !matches!(name.as_str(), "wide" | "compact") {
            return false;
        }
        let Some(fields) = profile.as_object_mut() else {
            return false;
        };
        fields.retain(|key, _| matches!(key.as_str(), "sizes" | "scales"));
        profile["sizes"].as_object().is_some_and(|sizes| {
            sizes.len() <= 32
                && sizes.iter().all(|(key, n)| {
                    key.encode_utf16().count() <= 48
                        && n.as_f64().is_some_and(|v| (0.0..=1.0).contains(&v))
                })
        }) && assets::valid_scales(&mut profile["scales"])
    })
}
