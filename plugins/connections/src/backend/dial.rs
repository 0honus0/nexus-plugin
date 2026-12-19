mod identity;
use crate::{
    call,
    model::{valid_id, within, Connection, Kind, Profile, Route},
    reply,
    storage::Database,
    BAD, CREDENTIALS, FAILED, SSH,
};
use identity::{route_identity, valid_digest, Expected};
use nexus_plugin::{Host, Problem};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
    sync::Mutex,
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

fn issue(code: &str, stage: &str, id: &str, host: &str, port: u16) -> Value {
    let (source, reason) = match code {
        "SSH_CHANNEL_FAILED"
        | "SSH_CONNECTION_CLOSED"
        | "SSH_CONNECTION_FAILED"
        | "SSH_CONNECTION_REFUSED"
        | "SSH_CONNECTION_RESET"
        | "SSH_CONNECTION_TIMEOUT"
        | "SSH_HANDSHAKE_TIMEOUT"
        | "SSH_HOST_LOOKUP_FAILED"
        | "SSH_HOST_UNREACHABLE" => ("ssh", "transient"),
        "SSH_AUTHENTICATION_FAILED" | "SSH_PRIVATE_KEY_REQUIRED" | "SSH_PRIVATE_KEY_INVALID" => {
            ("ssh", "credential")
        }
        "SSH_HOST_KEY_REJECTED" => ("ssh", "hostKey"),
        "SSH_OPERATION_CANCELLED" => ("ssh", "cancelled"),
        "SSH_ALGORITHM_MISMATCH" | "SSH_INVALID_OPTIONS" => ("ssh", "failure"),
        "CREDENTIALS_NOT_FOUND" => ("credentials", "credential"),
        "CREDENTIALS_OPERATION_FAILED" => ("credentials", "failure"),
        "CONNECTIONS_CREDENTIAL_REQUIRED"
        | "CONNECTIONS_PROXY_CREDENTIAL_INVALID"
        | CREDENTIAL_CHANGED => ("connections", "credential"),
        "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
        | "CONNECTIONS_TARGET_HOST_KEY_CHANGED"
        | "CONNECTIONS_JUMP_HOST_KEY_CONFIRM"
        | "CONNECTIONS_JUMP_HOST_KEY_CHANGED" => ("connections", "hostKey"),
        "CONNECTIONS_PROXY_FAILED" => ("connections", "transient"),
        "CONNECTIONS_OPERATION_CANCELLED" => ("connections", "cancelled"),
        _ => ("connections", "failure"),
    };
    let mut out =
        json!({"code":code,"source":source,"reason":reason,"stage":stage,"host":host,"port":port});
    if !id.is_empty() {
        out["connectionId"] = json!(id)
    }
    out
}

const TARGET_CHANGED: &str = "CONNECTIONS_TARGET_CHANGED";
const CREDENTIAL_CHANGED: &str = "CONNECTIONS_CREDENTIAL_CHANGED";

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
    expected_origin: Option<Expected>,
    expected_route: Option<String>,
    terminal: Option<Terminal>,
    #[serde(default)]
    host_key_fingerprint: String,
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
        if self.expected_origin.as_ref().is_some_and(|e| {
            !e.valid()
                || (!e.manual
                    && !self.host_key_fingerprint.is_empty()
                    && self.host_key_fingerprint != e.fingerprint)
        }) || self
            .expected_route
            .as_ref()
            .is_some_and(|value| self.expected_origin.is_none() || !valid_digest(value))
            || (!self.host_key_fingerprint.is_empty() && !fingerprint(&self.host_key_fingerprint))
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
    // Unknown provider codes are not a public connection error contract.
    let problem = issue(code, stage, &c.id, &p.host, p.port);
    if problem["source"] == "ssh" {
        problem
    } else {
        issue("CONNECTIONS_DIAL_FAILED", stage, &c.id, &p.host, p.port)
    }
}

impl Database {
    pub fn dial_saved(
        &mut self,
        host: &dyn Host,
        i: usize,
        mut input: Value,
    ) -> Result<Value, Problem> {
        if ["terminal", "expectedOrigin"]
            .iter()
            .any(|field| input.get(*field).is_some_and(|value| !value.is_object()))
            || input.get("expectedRoute").is_some_and(|v| !v.is_string())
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
            return Ok(reply((
                409,
                issue(
                    TARGET_CHANGED,
                    "target",
                    &target.id,
                    &target.profile.host,
                    target.profile.port,
                ),
            )));
        }
        self.dial(host, target, opts)
    }

    pub fn test_connection(&mut self, host: &dyn Host, input: Value) -> Result<Value, Problem> {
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

        if target.profile.kind == Kind::Ssh {
            self.dial(host, target, opts)
        } else {
            let start = Instant::now();
            Ok(finish(Some(start), test_desktop(host, &target)))
        }
    }

    fn dial(&self, host: &dyn Host, target: Connection, opts: Options) -> Step {
        let p = &target.profile;
        let test = opts.test.then(Instant::now);
        let fail = |code: &str, stage: &str| {
            Ok(finish(
                test,
                (409, issue(code, stage, &target.id, &p.host, p.port)),
            ))
        };
        if p.kind != Kind::Ssh {
            return fail("CONNECTIONS_SSH_ROUTE_UNSUPPORTED", "route");
        }
        if !self.valid_jumps(&target) {
            return fail("CONNECTIONS_JUMP_INVALID", "route");
        }
        if host.request().cancelled() {
            return fail("SSH_OPERATION_CANCELLED", "target");
        }
        let route = route_identity(self, &target)?;
        if let Some(expected) = &opts.expected_origin {
            if let Err(code) = expected.check(host, &target, &route, opts.expected_route.as_deref())
            {
                return fail(code, "target");
            }
        }
        if p.credential_id.is_none() && opts.credential.is_none() {
            return fail("CONNECTIONS_CREDENTIAL_REQUIRED", "target");
        }
        if pending()?.len() >= MAX_PENDING {
            return Err(BUSY);
        }
        let proxy = match proxy_options(host, p) {
            Ok(v) => v,
            Err(problem) => return Ok(finish(test, (409, problem))),
        };
        let mut hops = Vec::new();
        for id in p.jumps() {
            let jump = self.catalog.connections[self.find(id)?].clone();
            let supplied = opts.jump_host_fingerprints.get(id);
            let pin = self.jump_pins.get(id);
            hops.push(Hop {
                version: Some(jump.updated_at),
                connection: jump,
                expected: supplied.or(pin).cloned().unwrap_or_default(),
                pin: pin.cloned(),
                remember: opts.test
                    && opts.remember_jump_hosts.contains(id)
                    && supplied.is_some()
                    && supplied != pin,
            });
        }
        let saved = self
            .find(&target.id)
            .ok()
            .map(|i| &self.catalog.connections[i]);
        let pin = self.target_pins.get(&target.id);
        let expected = if !opts.host_key_fingerprint.is_empty() {
            opts.host_key_fingerprint.clone()
        } else if opts.test
            && !saved.is_some_and(|s| s.profile.host == p.host && s.profile.port == p.port)
        {
            String::new()
        } else if let Some(previous) = &opts.expected_origin {
            previous.fingerprint.clone()
        } else {
            pin.cloned().unwrap_or_default()
        };
        hops.push(Hop {
            version: saved.map(|s| s.updated_at),
            connection: target,
            expected,
            pin: pin.cloned(),
            remember: !opts.test
                && !opts.host_key_fingerprint.is_empty()
                && Some(&opts.host_key_fingerprint) != pin,
        });
        let dial = Dial {
            ticket: host.uuid().ok().filter(|id| valid_id(id)).ok_or(FAILED)?,
            hops,
            index: 0,
            test,
            terminal: opts.terminal,
            previous: opts.expected_origin.filter(|e| !e.manual),
            route,
            transient: opts.credential,
            identity: None,
        };
        dial.start(
            Transport {
                host,
                owned: Default::default(),
            },
            proxy,
        )
    }
}

type Step = Result<Value, Problem>;

fn finish(test: Option<Instant>, response: (u16, Value)) -> Value {
    let Some(start) = test else {
        return reply(response);
    };
    let result = if response.0 == 200 {
        json!({"ok":true,"durationMs":start.elapsed().as_millis()})
    } else {
        let mut problem = response.1;
        if let Some(fields) = problem.as_object_mut() {
            fields.remove("source");
            fields.remove("reason");
        }
        json!({"ok":false,"issue":problem})
    };
    reply((200, json!({"result":result})))
}

// The host serializes each native turn, not the entire handshake. Keep
// only bounded, owned state between turns, never a database snapshot,
// host callback, request buffer or the resolved password / private key.
const MAX_PENDING: usize = 32;
const BUSY: Problem = Problem(503, "CONNECTIONS_OPERATION_FAILED");
type Pending = BTreeMap<String, (Dial, Owned)>;
static PENDING: Mutex<Pending> = Mutex::new(BTreeMap::new());

fn pending() -> Result<std::sync::MutexGuard<'static, Pending>, Problem> {
    PENDING.lock().map_err(|_| FAILED)
}

pub(super) fn idle() -> bool {
    PENDING.lock().is_ok_and(|jobs| jobs.is_empty())
}

pub(super) fn stop(host: &dyn Host) -> Result<(), Problem> {
    let jobs = std::mem::take(&mut *pending()?);
    for (_, (_, owned)) in jobs {
        drop(Transport { host, owned });
    }
    Ok(())
}

pub(super) fn resume(host: &dyn Host, input: Value) -> Step {
    let id = input["id"].as_str().ok_or(BAD)?;
    let cancelled = input["cancel"] == true;
    let Some((dial, owned)) = pending()?.remove(id) else {
        return if cancelled {
            Ok(json!({}))
        } else {
            Err(FAILED)
        };
    };
    let transport = Transport { host, owned };
    if cancelled {
        return Ok(json!({}));
    }
    dial.poll(transport)
}

#[derive(Default)]
struct Owned {
    job: String,
    handle: String,
}

// A successful poll transfers ownership even when cancellation races it.
// On yield move both resources into the ticket. Every other exit drops them.
struct Transport<'a> {
    host: &'a dyn Host,
    owned: Owned,
}

impl Transport<'_> {
    fn close_job(&mut self) {
        if !self.owned.job.is_empty() {
            call(
                self.host,
                SSH,
                "ssh.connect.close",
                json!({"job":std::mem::take(&mut self.owned.job)}),
            );
        }
    }
}

impl Drop for Transport<'_> {
    fn drop(&mut self) {
        self.close_job();
        if !self.owned.handle.is_empty() {
            call(
                self.host,
                SSH,
                "ssh.close",
                json!({"handle":self.owned.handle}),
            );
        }
    }
}

struct Hop {
    connection: Connection,
    version: Option<i64>,
    pin: Option<String>,
    expected: String,
    remember: bool,
}

struct Dial {
    ticket: String,
    hops: Vec<Hop>,
    index: usize,
    test: Option<Instant>,
    terminal: Option<Terminal>,
    previous: Option<Expected>,
    route: String,
    transient: Option<Value>,
    identity: Option<(String, i64)>,
}

impl Dial {
    fn jump(&self) -> bool {
        self.index + 1 < self.hops.len()
    }

    fn stage(&self) -> &'static str {
        if self.jump() {
            "jump"
        } else {
            "target"
        }
    }

    fn failure(&self, code: &str) -> Step {
        let c = &self.hops[self.index].connection;
        Ok(finish(
            self.test,
            (
                409,
                issue(code, self.stage(), &c.id, &c.profile.host, c.profile.port),
            ),
        ))
    }

    fn ssh_failure(&self, body: &Value) -> Step {
        let hop = &self.hops[self.index];
        Ok(finish(
            self.test,
            (
                409,
                ssh_failure(&hop.connection, self.stage(), &hop.expected, body),
            ),
        ))
    }

    fn park(self, mut transport: Transport<'_>) -> Step {
        if transport.host.request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let mut jobs = pending()?;
        if jobs.len() >= MAX_PENDING || jobs.contains_key(&self.ticket) {
            return Err(BUSY);
        }
        let wait = json!({"wait":self.ticket});
        jobs.insert(
            self.ticket.clone(),
            (self, std::mem::take(&mut transport.owned)),
        );
        Ok(wait)
    }

    fn start(mut self, mut transport: Transport<'_>, proxy: Option<Value>) -> Step {
        let host = transport.host;
        if host.request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let hop = &self.hops[self.index];
        let p = &hop.connection.profile;
        let credential = if self.jump() {
            None
        } else {
            self.transient.take()
        };
        let auth = match credential.map_or_else(|| resolve(host, p.credential_id.as_deref()), Ok) {
            Ok(v) => v,
            Err(code) => return self.failure(code),
        };
        let mut args = json!({"host":p.host,"port":p.port,"username":auth["username"],"hostKeyFingerprint":hop.expected});
        if !self.jump() {
            if self
                .previous
                .as_ref()
                .is_some_and(|old| !old.matches_metadata(&hop.connection, &self.route, &auth))
            {
                return self.failure(CREDENTIAL_CHANGED);
            }
            if self.test.is_none() {
                let (Some(name), Some(stamp)) =
                    (auth["username"].as_str(), auth["updatedAt"].as_i64())
                else {
                    return self.failure("CREDENTIALS_OPERATION_FAILED");
                };
                self.identity = Some((name.to_owned(), stamp));
            }
            if let Some(terminal) = &self.terminal {
                args["terminal"] = json!(terminal);
            }
        }
        for key in ["password", "privateKey", "passphrase"] {
            if auth[key].is_string() {
                args[key] = auth[key].clone();
            }
        }
        if !transport.owned.handle.is_empty() {
            args["jumpHandle"] = json!(transport.owned.handle);
            args["ownJump"] = json!(true);
        }
        if let Some(proxy) = proxy {
            args["proxy"] = proxy;
        }
        if host.request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let (status, started) = call(host, SSH, "ssh.connect", args);
        if status != 202 {
            return self.ssh_failure(&started);
        }
        let Some(job) = started["job"].as_str().filter(|s| !s.is_empty()) else {
            return self.ssh_failure(&Value::Null);
        };
        transport.owned.job = job.to_owned();
        self.park(transport)
    }

    // A turn performs at most one poll. No catalog read is needed for
    // "still waiting". Before acting on a result, validate every dependency
    // in the dial path and merge trust into the latest committed document.
    fn poll(mut self, mut transport: Transport<'_>) -> Step {
        let host = transport.host;
        if host.request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let (status, current) = call(
            host,
            SSH,
            "ssh.connect.poll",
            json!({"job":transport.owned.job}),
        );
        if status == 202 && current["job"] == transport.owned.job {
            return self.park(transport);
        }
        if status == 200 {
            let Some(handle) = current["handle"].as_str().filter(|s| !s.is_empty()) else {
                return self.ssh_failure(&Value::Null);
            };
            transport.owned.handle = handle.to_owned();
        }
        transport.close_job();
        if host.request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let mut db = Database::load(host)?;
        db.ensure_ready(host, None)?;
        if !self.matches(&db) {
            return self.failure(TARGET_CHANGED);
        }
        if status != 200 {
            return self.ssh_failure(&current);
        }
        let hop = &self.hops[self.index];
        let observed = current["fingerprint"].as_str().unwrap_or_default();
        if observed != hop.expected || !fingerprint(observed) {
            return self.failure("SSH_HOST_KEY_REJECTED");
        }
        if self.jump() {
            self.index += 1;
            return self.start(transport, None);
        }
        let target = &hop.connection;
        let p = &target.profile;
        let mut output = Value::Null;
        if self.test.is_none() {
            let (name, stamp) = self.identity.as_ref().ok_or(FAILED)?;
            let id = p.credential_id.as_ref().ok_or(FAILED)?;
            let (status, metadata) = call(host, CREDENTIALS, "get", json!({"id":id}));
            if host.request().cancelled() {
                return self.failure("SSH_OPERATION_CANCELLED");
            }
            if status != 200
                || metadata["id"] != *id
                || metadata["updatedAt"] != *stamp
                || metadata["username"] != *name
                || current["username"] != *name
            {
                return self.failure(CREDENTIAL_CHANGED);
            }
            output = identity::result(target, &self.route, observed, name, *stamp);
            if self.terminal.is_some() {
                let Some(shell) = current["shell"].as_str().filter(|s| !s.is_empty()) else {
                    return self.failure("SSH_CHANNEL_FAILED");
                };
                output["shell"] = json!(shell);
            }
        }
        if host.request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        if self.hops.iter().any(|h| h.remember) {
            for (i, stage) in self.hops.iter().enumerate().filter(|(_, h)| h.remember) {
                let pins = if i == self.index {
                    &mut db.target_pins
                } else {
                    &mut db.jump_pins
                };
                pins.insert(stage.connection.id.clone(), stage.expected.clone());
            }
            db.store(host)?;
        }
        if self.test.is_none() {
            if host.request().cancelled() {
                return self.failure("SSH_OPERATION_CANCELLED");
            }
            output["handle"] = json!(std::mem::take(&mut transport.owned.handle));
        }
        Ok(finish(self.test, (200, output)))
    }

    fn matches(&self, db: &Database) -> bool {
        self.hops.iter().enumerate().all(|(i, hop)| {
            let id = &hop.connection.id;
            let latest = db.find(id).ok().map(|j| &db.catalog.connections[j]);
            let jump = i + 1 < self.hops.len();
            let pin = if jump {
                db.jump_pins.get(id)
            } else {
                db.target_pins.get(id)
            };
            latest.map(|c| c.updated_at) == hop.version
                && (!jump && self.test.is_some()
                    || latest.is_some_and(|c| {
                        c.profile == hop.connection.profile
                            && c.created_at == hop.connection.created_at
                    }))
                && (pin == hop.pin.as_ref() || pin == Some(&hop.expected))
        })
    }
}

fn test_desktop(host: &dyn Host, c: &Connection) -> (u16, Value) {
    let p = &c.profile;
    let failure = |code: &str| (409, issue(code, "target", &c.id, &p.host, p.port));
    let cancelled = || failure("CONNECTIONS_OPERATION_CANCELLED");
    if host.request().cancelled() {
        return cancelled();
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let addresses = (p.host.as_str(), p.port).to_socket_addrs();
    if host.request().cancelled() {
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
        if host.request().cancelled() {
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
