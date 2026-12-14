use crate::{
    call,
    model::{valid_id, within, Connection, Kind, Profile, Route},
    storage::Database,
    BAD, CREDENTIALS, SSH,
};
use nexus_plugin::{Host, Problem, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
    time::{Duration, Instant},
};

fn fingerprint(value: &str) -> bool {
    value.strip_prefix("SHA256:").is_some_and(|hash| {
        hash.len() == 43
            && hash
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/'))
    })
}

fn issue_code(code: &str) -> &str {
    match code.split_once('_') {
        Some(("SSH" | "CONNECTIONS" | "CREDENTIALS", rest))
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') =>
        {
            code
        }
        _ => "CONNECTIONS_DIAL_FAILED",
    }
}

fn issue(code: &str, stage: &str, id: &str, host: &str, port: u16) -> Value {
    let mut out = json!({"code":issue_code(code),"stage":stage,"host":host,"port":port});
    if !id.is_empty() {
        out["connectionId"] = json!(id)
    }
    out
}

const TARGET_CHANGED: &str = "CONNECTIONS_TARGET_CHANGED";
const CREDENTIAL_CHANGED: &str = "CONNECTIONS_CREDENTIAL_CHANGED";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expected {
    host: String,
    port: u16,
    route: Value,
    username: String,
    credential_id: String,
    credential_updated_at: i64,
    manual: bool,
}

impl Expected {
    fn matches_metadata(&self, metadata: &Value) -> bool {
        metadata["updatedAt"] == self.credential_updated_at && metadata["username"] == self.username
    }

    fn check(&self, host: &dyn Host, profile: &Profile) -> Result<(), &'static str> {
        if !self.host.eq_ignore_ascii_case(&profile.host)
            || self.port != profile.port
            || !self.manual && self.route != json!(profile.route)
        {
            return Err(TARGET_CHANGED);
        }
        if self.manual {
            return Ok(());
        }
        if profile.credential_id.as_deref() != Some(self.credential_id.as_str())
            || !profile.username.is_empty() && profile.username != self.username
        {
            return Err(CREDENTIAL_CHANGED);
        }
        let (status, metadata) = call(host, CREDENTIALS, "get", json!({"id":self.credential_id}));
        if status != 200 || !self.matches_metadata(&metadata) {
            return Err(CREDENTIAL_CHANGED);
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Terminal {
    term: String,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    expected: Option<Expected>,
    terminal: Option<Terminal>,
    #[serde(default)]
    host_key_fingerprint: String,
    #[serde(default)]
    previous_fingerprint: String,
    #[serde(default)]
    jump_host_fingerprints: BTreeMap<String, String>,
    #[serde(skip)]
    remember_jump_hosts: Vec<String>,
    #[serde(skip)]
    credential: Option<Value>,
    #[serde(skip)]
    test: bool,
}

impl Options {
    fn validate(&self) -> Result<(), Problem> {
        if self.terminal.as_ref().is_some_and(|t| {
            t.term.is_empty()
                || t.term.len() > 128
                || t.term.contains(['\r', '\n', '\0'])
                || !(1..=4096).contains(&t.cols)
                || !(1..=4096).contains(&t.rows)
        }) {
            return Err(BAD);
        }
        if self.expected.as_ref().is_some_and(|e| {
            e.host.is_empty()
                || !within(&e.host, 253)
                || e.port == 0
                || e.username.is_empty()
                || !within(&e.username, 120)
                || !valid_id(&e.credential_id)
                || e.credential_updated_at < 0
                || !e.route.is_null() && !e.route.is_object()
        }) || [&self.host_key_fingerprint, &self.previous_fingerprint]
            .iter()
            .any(|s| !s.is_empty() && !fingerprint(s))
            || self
                .jump_host_fingerprints
                .iter()
                .any(|(id, pin)| !valid_id(id) || !fingerprint(pin))
            || self.remember_jump_hosts.len() > 8
            || self.remember_jump_hosts.iter().any(|id| !valid_id(id))
        {
            return Err(BAD);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Draft {
    connection: Value,
    connection_id: Option<String>,
    credential: Option<Value>,
    target_fingerprint: Option<String>,
    #[serde(default)]
    jump_host_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    remember_jump_hosts: Vec<String>,
}

fn transient(value: &mut Value) -> Result<(), Problem> {
    let username = value["username"].as_str().ok_or(BAD)?.trim();
    if username.is_empty() || !within(username, 120) {
        return Err(BAD);
    }
    value["username"] = json!(username);
    let input = value.as_object().ok_or(BAD)?;
    match value["type"].as_str() {
        Some("password")
            if input.len() == 3
                && value["password"]
                    .as_str()
                    .is_some_and(|p| !p.is_empty() && within(p, 16384)) =>
        {
            Ok(())
        }
        Some("privateKey")
            if input.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "username" | "type" | "privateKey" | "passphrase"
                )
            }) && value["privateKey"]
                .as_str()
                .is_some_and(|p| !p.is_empty() && p.len() <= 65536)
                && (value["passphrase"].is_null()
                    || value["passphrase"]
                        .as_str()
                        .is_some_and(|s| within(s, 1024))) =>
        {
            Ok(())
        }
        _ => Err(BAD),
    }
}

fn resolve(host: &dyn Host, id: Option<&str>) -> Result<Value, &'static str> {
    let id = id.ok_or("CONNECTIONS_CREDENTIAL_REQUIRED")?;
    match call(host, CREDENTIALS, "resolve", json!({"id":id})) {
        (200, body) if body.is_object() => Ok(body),
        (404, _) => Err("CREDENTIALS_NOT_FOUND"),
        _ => Err("CREDENTIALS_OPERATION_FAILED"),
    }
}

fn proxy_options(host: &dyn Host, p: &Profile) -> Result<Option<Value>, Value> {
    let Some(Route::Proxy {
        host: address,
        port,
        protocol,
        credential_id,
    }) = &p.route
    else {
        return Ok(None);
    };
    let mut args = json!({"type":protocol,"host":address,"port":port});
    if let Some(id) = credential_id {
        let failure = |code| issue(code, "proxy", "", address, *port);
        let auth = resolve(host, Some(id)).map_err(failure)?;
        if auth["type"] != "password" {
            return Err(failure("CONNECTIONS_PROXY_CREDENTIAL_INVALID"));
        }
        args["username"] = auth["username"].clone();
        args["password"] = auth["password"].clone();
    }
    Ok(Some(args))
}

fn ssh_failure(c: &Connection, stage: &str, expected: &str, body: &Value) -> Value {
    let p = &c.profile;
    let code = body["code"].as_str().unwrap_or_default();
    let observed = body["fingerprint"].as_str().unwrap_or_default();
    if code == "SSH_HOST_KEY_REJECTED" && fingerprint(observed) {
        let mode = if expected.is_empty() {
            "CONFIRM"
        } else {
            "CHANGED"
        };
        let mut problem = issue(
            &format!("CONNECTIONS_{}_HOST_KEY_{mode}", stage.to_uppercase()),
            stage,
            &c.id,
            &p.host,
            p.port,
        );
        problem["fingerprint"] = json!(observed);
        if !expected.is_empty() {
            problem["previousFingerprint"] = json!(expected);
        }
        return problem;
    }
    if let Some(Route::Proxy {
        host: address,
        port,
        ..
    }) = &p.route
    {
        if matches!(
            code,
            "SSH_CONNECTION_FAILED" | "SSH_CONNECTION_REFUSED" | "SSH_CONNECTION_TIMEOUT"
        ) {
            return issue("CONNECTIONS_PROXY_FAILED", "proxy", "", address, *port);
        }
    }
    issue(code, stage, &c.id, &p.host, p.port)
}

// The SSH instance owns the pending handshake. Close by job ID even on
// malformed polls and cancelled requests. A delivered handle is independent.
struct Handshake<'a> {
    host: &'a dyn Host,
    job: &'a str,
}

impl Drop for Handshake<'_> {
    fn drop(&mut self) {
        call(self.host, SSH, "ssh.connect.close", json!({"job":self.job}));
    }
}

// A successful hop assumes ownership of its predecessor. Any early return
// closes the newest handle, including failures after host-key verification.
struct Transport<'a> {
    host: &'a dyn Host,
    handle: String,
}

impl Transport<'_> {
    fn connect(&mut self, args: Value) -> Result<Value, Value> {
        let aborted = || json!({"code":"SSH_OPERATION_CANCELLED"});
        if self.host.cancelled() {
            return Err(aborted());
        }
        let (status, started) = call(self.host, SSH, "ssh.connect", args);
        if status != 202 {
            return Err(started);
        }
        let job = started["job"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(Value::Null)?;
        let _pending = Handshake {
            host: self.host,
            job,
        };
        loop {
            if self.host.cancelled() {
                return Err(aborted());
            }
            // No SSH invocation is held while waiting on the network.
            std::thread::sleep(Duration::from_millis(20));
            if self.host.cancelled() {
                return Err(aborted());
            }
            let (status, body) = call(self.host, SSH, "ssh.connect.poll", json!({"job":job}));
            match status {
                202 if body["job"] == job => continue,
                200 => {
                    // The provider transfers ownership on the successful poll,
                    // even when cancellation raced with that reply.
                    let handle = body["handle"]
                        .as_str()
                        .filter(|h| !h.is_empty())
                        .ok_or(Value::Null)?;
                    self.handle = handle.to_owned();
                    if self.host.cancelled() {
                        return Err(aborted());
                    }
                    return Ok(body);
                }
                _ => return Err(body),
            }
        }
    }
}

impl Drop for Transport<'_> {
    fn drop(&mut self) {
        if !self.handle.is_empty() {
            call(self.host, SSH, "ssh.close", json!({"handle":self.handle}));
        }
    }
}

impl Database {
    pub fn dial_saved(&mut self, host: &dyn Host, i: usize, mut input: Value) -> Response {
        if ["terminal", "expected"]
            .iter()
            .any(|field| input.get(*field).is_some_and(|value| !value.is_object()))
        {
            return Err(BAD);
        }
        let fields = input.as_object_mut().ok_or(BAD)?;
        fields.remove("id");
        let revision = fields
            .remove("expectedUpdatedAt")
            .map(|v| v.as_i64().filter(|n| *n >= 0).ok_or(BAD))
            .transpose()?;
        let opts: Options = serde_json::from_value(input).map_err(|_| BAD)?;
        opts.validate()?;
        let target = self.catalog.connections[i].clone();
        // Compare inside the same catalog snapshot used for this dial. A
        // separate lookup in the caller could race the first network hop.
        if revision.is_some_and(|stamp| stamp != target.updated_at) {
            return Ok((
                409,
                issue(
                    TARGET_CHANGED,
                    "target",
                    &target.id,
                    &target.profile.host,
                    target.profile.port,
                ),
            ));
        }
        self.dial(host, &target, opts)
    }

    pub fn test_connection(&mut self, host: &dyn Host, input: Value) -> Response {
        if input
            .as_object()
            .is_none_or(|m| m.values().any(Value::is_null))
        {
            return Err(BAD);
        }
        let draft: Draft = serde_json::from_value(input).map_err(|_| BAD)?;
        if draft.connection_id.as_deref().is_some_and(|v| !valid_id(v))
            || draft
                .target_fingerprint
                .as_deref()
                .is_some_and(|v| !fingerprint(v))
        {
            return Err(BAD);
        }
        let target = Connection {
            id: draft.connection_id.unwrap_or_default(),
            profile: Profile::parse(draft.connection)?,
            created_at: 0,
            updated_at: 0,
        };
        let mut opts = Options {
            host_key_fingerprint: draft.target_fingerprint.unwrap_or_default(),
            jump_host_fingerprints: draft.jump_host_fingerprints,
            remember_jump_hosts: draft.remember_jump_hosts,
            credential: draft.credential,
            test: true,
            ..Default::default()
        };
        opts.validate()?;
        if let Some(value) = &mut opts.credential {
            transient(value)?;
        }
        let start = Instant::now();
        let outcome = if target.profile.kind == Kind::Ssh {
            self.dial(host, &target, opts)?
        } else {
            test_desktop(host, &target)
        };
        let result = if outcome.0 == 200 {
            json!({"ok":true,"durationMs":start.elapsed().as_millis()})
        } else {
            json!({"ok":false,"issue":outcome.1})
        };
        Ok((200, json!({"result":result})))
    }

    fn dial(&mut self, host: &dyn Host, target: &Connection, mut opts: Options) -> Response {
        let p = &target.profile;
        if p.kind != Kind::Ssh || !self.valid_jumps(target) {
            let code = if p.kind != Kind::Ssh {
                "CONNECTIONS_SSH_ROUTE_UNSUPPORTED"
            } else {
                "CONNECTIONS_JUMP_INVALID"
            };
            return Ok((409, issue(code, "route", &target.id, &p.host, p.port)));
        }
        let target_failure = |code: &str| (409, issue(code, "target", &target.id, &p.host, p.port));
        if host.cancelled() {
            return Ok(target_failure("SSH_OPERATION_CANCELLED"));
        }
        if let Some(expected) = &opts.expected {
            if let Err(code) = expected.check(host, p) {
                return Ok(target_failure(code));
            }
        }
        if p.credential_id.is_none() && opts.credential.is_none() {
            return Ok(target_failure("CONNECTIONS_CREDENTIAL_REQUIRED"));
        }
        let automatic = opts.expected.as_ref().filter(|e| !e.manual);
        let mut proxy = match proxy_options(host, p) {
            Ok(proxy) => proxy,
            Err(problem) => return Ok((409, problem)),
        };

        let mut transport = Transport {
            host,
            handle: String::new(),
        };
        let mut output = Value::Null;
        let mut pins = Vec::new();
        let chain = p
            .jumps()
            .iter()
            .map(|id| self.find(id).map(|i| &self.catalog.connections[i]))
            .collect::<Result<Vec<_>, _>>()?;
        for (i, c) in chain.into_iter().chain(std::iter::once(target)).enumerate() {
            let jump = i < p.jumps().len();
            let stage = if jump { "jump" } else { "target" };
            let cp = &c.profile;
            let failure = |code: &str| issue(code, stage, &c.id, &cp.host, cp.port);
            let provided = if jump {
                opts.jump_host_fingerprints
                    .get(&c.id)
                    .map_or("", String::as_str)
            } else {
                &opts.host_key_fingerprint
            };
            let saved = if jump {
                self.jump_pins.get(&c.id)
            } else if opts.test
                && !self.find(&c.id).is_ok_and(|i| {
                    let saved = &self.catalog.connections[i].profile;
                    saved.host == cp.host && saved.port == cp.port
                })
            {
                None
            } else if !opts.previous_fingerprint.is_empty() {
                Some(&opts.previous_fingerprint)
            } else {
                self.target_pins.get(&c.id)
            };
            let expected = if !provided.is_empty() {
                provided
            } else {
                saved.map_or("", String::as_str)
            };
            let credential = if !jump { opts.credential.take() } else { None };
            let auth =
                match credential.map_or_else(|| resolve(host, cp.credential_id.as_deref()), Ok) {
                    Ok(v) => v,
                    Err(code) => return Ok((409, failure(code))),
                };
            let mut args = json!({"host":cp.host,"port":cp.port,"username":auth["username"],"hostKeyFingerprint":expected});
            if !jump {
                // The target credential can change while earlier hops connect.
                if automatic.is_some_and(|old| !old.matches_metadata(&auth)) {
                    return Ok(target_failure(CREDENTIAL_CHANGED));
                }
                if !opts.test
                    && (auth["updatedAt"].as_i64().is_none() || !auth["username"].is_string())
                {
                    return Ok(target_failure("CREDENTIALS_OPERATION_FAILED"));
                }
                if let Some(terminal) = &opts.terminal {
                    args["terminal"] = json!(terminal);
                }
            }
            for key in ["password", "privateKey", "passphrase"] {
                if auth[key].is_string() {
                    args[key] = auth[key].clone();
                }
            }
            if !transport.handle.is_empty() {
                args["jumpHandle"] = json!(transport.handle);
                args["ownJump"] = json!(true);
            }
            if let Some(proxy) = proxy.take() {
                args["proxy"] = proxy;
            }
            let current = match transport.connect(args) {
                Ok(body) => body,
                Err(body) => return Ok((409, ssh_failure(c, stage, expected, &body))),
            };
            let observed = current["fingerprint"].as_str().unwrap_or_default();
            if observed != expected || !fingerprint(observed) {
                return Ok((409, failure("SSH_HOST_KEY_REJECTED")));
            }
            if !jump && !opts.test {
                let Some(id) = &p.credential_id else {
                    return Ok(target_failure("CONNECTIONS_CREDENTIAL_REQUIRED"));
                };
                let (status, metadata) = call(host, CREDENTIALS, "get", json!({"id":id}));
                if host.cancelled() {
                    return Ok(target_failure("SSH_OPERATION_CANCELLED"));
                }
                if status != 200
                    || metadata["updatedAt"] != auth["updatedAt"]
                    || metadata["username"] != auth["username"]
                    || current["username"] != auth["username"]
                {
                    return Ok(target_failure(CREDENTIAL_CHANGED));
                }
                output = json!({
                    "connectionId":target.id,"name":p.name,"route":p.route,
                    "username":current["username"],"fingerprint":observed,
                    "credentialId":id,"credentialUpdatedAt":auth["updatedAt"],"host":p.host,"port":p.port
                });
                if opts.terminal.is_some() {
                    let Some(shell) = current["shell"].as_str().filter(|s| !s.is_empty()) else {
                        return Ok(target_failure("SSH_CHANNEL_FAILED"));
                    };
                    output["shell"] = json!(shell);
                }
            }
            if !provided.is_empty() {
                let remember = if jump {
                    opts.test
                        && opts.remember_jump_hosts.contains(&c.id)
                        && self.jump_pins.get(&c.id).map(String::as_str) != Some(observed)
                } else {
                    !opts.test && self.target_pins.get(&c.id).map(String::as_str) != Some(observed)
                };
                if remember {
                    pins.push((jump, c.id.clone(), observed.to_owned()));
                }
            }
        }
        if host.cancelled() {
            return Ok(target_failure("SSH_OPERATION_CANCELLED"));
        }
        if !pins.is_empty() {
            for (jump, id, pin) in pins {
                let table = if jump {
                    &mut self.jump_pins
                } else {
                    &mut self.target_pins
                };
                table.insert(id, pin);
            }
            self.store(host)?;
        }
        if !opts.test {
            if host.cancelled() {
                return Ok(target_failure("SSH_OPERATION_CANCELLED"));
            }
            output["handle"] = json!(std::mem::take(&mut transport.handle));
        }
        Ok((200, output))
    }
}

fn test_desktop(host: &dyn Host, c: &Connection) -> (u16, Value) {
    let p = &c.profile;
    let failure = |code: &str| (409, issue(code, "target", &c.id, &p.host, p.port));
    let cancelled = || failure("CONNECTIONS_OPERATION_CANCELLED");
    if host.cancelled() {
        return cancelled();
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let addresses = (p.host.as_str(), p.port).to_socket_addrs();
    if host.cancelled() {
        return cancelled();
    }
    let Ok(addresses) = addresses else {
        return failure("CONNECTIONS_HOST_LOOKUP_FAILED");
    };
    let mut code = "CONNECTIONS_HOST_LOOKUP_FAILED";
    for address in addresses {
        let Some(timeout) = deadline.checked_duration_since(Instant::now()) else {
            return failure("CONNECTIONS_PORT_TIMEOUT");
        };
        let attempt = TcpStream::connect_timeout(&address, timeout);
        if host.cancelled() {
            return cancelled();
        }
        match attempt {
            Ok(_) => return (200, Value::Null),
            Err(e) => {
                code = match e.kind() {
                    ErrorKind::TimedOut => "CONNECTIONS_PORT_TIMEOUT",
                    ErrorKind::ConnectionRefused => "CONNECTIONS_PORT_REFUSED",
                    ErrorKind::NetworkUnreachable | ErrorKind::HostUnreachable => {
                        "CONNECTIONS_HOST_UNREACHABLE"
                    }
                    _ => "CONNECTIONS_PORT_PROBE_FAILED",
                }
            }
        }
    }
    failure(code)
}
