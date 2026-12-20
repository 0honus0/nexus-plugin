mod identity;
#[cfg(test)]
mod tests;
use crate::{protocol::Pty, Context, BAD};
use identity::{route_identity, valid_digest, Expected};
use nexus_plugin::Problem;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const CONNECTIONS: &str = "@nexus-terminal/connections";
const CREDENTIALS: &str = "@nexus-terminal/credentials";
const FAILED: Problem = Problem(500, "CONNECTIONS_DIAL_FAILED");

fn call(host: &dyn Context, plugin: &str, method: &str, input: Value) -> (u16, Value) {
    host.sdk()
        .rpc()
        .call(plugin, method, input)
        .unwrap_or((503, Value::Null))
}

fn transport_call(ctx: &dyn Context, method: &str, args: Value) -> (u16, Value) {
    ctx.ssh(method, args).unwrap_or((503, Value::Null))
}

fn reply((status, body): (u16, Value)) -> Value {
    json!({"status":status,"body":body})
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && Uuid::try_parse(id).is_ok_and(|v| {
            (1..=8).contains(&v.get_version_num()) && v.get_variant() == uuid::Variant::RFC4122
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proxy {
    protocol: String,
    host: String,
    port: u16,
    credential_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Endpoint {
    id: String,
    revision: i64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    username: String,
    host: String,
    port: u16,
    credential_id: Option<String>,
    pin: Option<String>,
    proxy: Option<Proxy>,
}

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

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    expected_origin: Option<Expected>,
    expected_route: Option<String>,
    terminal: Option<Pty>,
    #[serde(default)]
    host_key_fingerprint: String,
    #[serde(default)]
    jump_host_fingerprints: BTreeMap<String, String>,
    #[serde(default)]
    remember_jump_hosts: Vec<String>,
    remember_target: Option<bool>,
}

impl Options {
    fn validate(&self) -> Result<(), Problem> {
        if let Some(terminal) = &self.terminal {
            terminal.validate()?;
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

fn resolve(host: &dyn Context, id: Option<&str>) -> Result<Value, &'static str> {
    let id = id.ok_or("CONNECTIONS_CREDENTIAL_REQUIRED")?;
    match call(host, CREDENTIALS, "resolve", json!({"id":id})) {
        (200, body) if body.is_object() => Ok(body),
        (404, _) => Err("CREDENTIALS_NOT_FOUND"),
        _ => Err("CREDENTIALS_OPERATION_FAILED"),
    }
}

fn proxy_options(host: &dyn Context, p: &Endpoint) -> Result<Option<Value>, Value> {
    let Some(Proxy {
        host: address,
        port,
        protocol,
        credential_id,
    }) = &p.proxy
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

fn ssh_failure(p: &Endpoint, stage: &str, expected: &str, body: &Value) -> Value {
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
            &p.id,
            &p.host,
            p.port,
        );
        problem["fingerprint"] = json!(observed);
        if !expected.is_empty() {
            problem["previousFingerprint"] = json!(expected);
        }
        return problem;
    }
    if let Some(Proxy {
        host: address,
        port,
        ..
    }) = &p.proxy
    {
        if matches!(
            code,
            "SSH_CONNECTION_FAILED" | "SSH_CONNECTION_REFUSED" | "SSH_CONNECTION_TIMEOUT"
        ) {
            return issue("CONNECTIONS_PROXY_FAILED", "proxy", "", address, *port);
        }
    }
    // Unknown provider codes are not a public connection error contract.
    let problem = issue(code, stage, &p.id, &p.host, p.port);
    if problem["source"] == "ssh" {
        problem
    } else {
        issue("CONNECTIONS_DIAL_FAILED", stage, &p.id, &p.host, p.port)
    }
}

type Step = Result<Value, Problem>;
const MAX_PENDING: usize = 32;
const BUSY: Problem = Problem(503, "CONNECTIONS_OPERATION_FAILED");

// Retain only owned routing metadata and handles between turns.
#[derive(Default)]
pub(super) struct Pending {
    pub sessions: BTreeMap<String, super::api::Session>,
    challenges: BTreeMap<String, Challenge>,
    jobs: BTreeMap<String, (Dial, Owned)>,
}

impl Pending {
    pub(super) fn start(&mut self, host: &dyn Context, mut input: Value, test: bool) -> Step {
        let fields = input.as_object_mut().ok_or(BAD)?;
        let id = fields
            .remove("connectionId")
            .filter(|v| v.as_str().is_some_and(valid_id))
            .ok_or(BAD)?;
        let revision = fields
            .remove("expectedUpdatedAt")
            .map(|v| v.as_i64().filter(|n| *n >= 0).ok_or(BAD))
            .transpose()?;
        if fields.values().any(Value::is_null) {
            return Err(BAD);
        }
        let opts: Options = serde_json::from_value(input).map_err(|_| BAD)?;
        opts.validate()?;
        if test && opts.terminal.is_some() {
            return Err(BAD);
        }
        if self.jobs.len() >= MAX_PENDING {
            return Err(BUSY);
        }
        let (status, mut body) = call(host, CONNECTIONS, "ssh.route", json!({"id":id}));
        if status != 200 {
            return match body["code"].as_str() {
                Some(
                    "CONNECTIONS_NOT_FOUND"
                    | "CONNECTIONS_SSH_ROUTE_UNSUPPORTED"
                    | "CONNECTIONS_SAVE_PENDING"
                    | "CONNECTIONS_JUMP_INVALID",
                ) => Ok(reply((status, json!({"code":body["code"]})))),
                _ => Err(FAILED),
            };
        }
        let endpoints: Vec<Endpoint> =
            serde_json::from_value(body["hops"].take()).map_err(|_| FAILED)?;
        let (target, jumps) = endpoints.split_last().ok_or(FAILED)?;
        if target.id != id
            || jumps.len() > 8
            || endpoints
                .iter()
                .any(|h| !valid_id(&h.id) || h.pin.as_deref().is_some_and(|p| !fingerprint(p)))
        {
            return Err(FAILED);
        }
        let fail = |code: &str| {
            Ok(reply((
                409,
                issue(code, "target", &target.id, &target.host, target.port),
            )))
        };
        if revision.is_some_and(|v| v != target.revision) {
            return fail(TARGET_CHANGED);
        }
        if host.sdk().request().cancelled() {
            return fail("SSH_OPERATION_CANCELLED");
        }
        let route = route_identity(target, jumps);
        if let Some(previous) = &opts.expected_origin {
            if let Err(code) = previous.check(host, target, &route, opts.expected_route.as_deref())
            {
                return fail(code);
            }
        }
        if target.credential_id.is_none() {
            return fail("CONNECTIONS_CREDENTIAL_REQUIRED");
        }
        let proxy = match proxy_options(host, target) {
            Ok(v) => v,
            Err(problem) => return Ok(reply((409, problem))),
        };
        let count = endpoints.len();
        let hops = endpoints
            .into_iter()
            .enumerate()
            .map(|(i, connection)| {
                let (supplied, previous, save) = if i + 1 == count {
                    (
                        (!opts.host_key_fingerprint.is_empty())
                            .then_some(&opts.host_key_fingerprint),
                        opts.expected_origin.as_ref().map(|v| &v.fingerprint),
                        opts.remember_target.unwrap_or(!test),
                    )
                } else {
                    (
                        opts.jump_host_fingerprints.get(&connection.id),
                        None,
                        opts.remember_jump_hosts.contains(&connection.id),
                    )
                };
                let expected = supplied
                    .or(previous)
                    .or(connection.pin.as_ref())
                    .cloned()
                    .unwrap_or_default();
                let remember = save && supplied.is_some() && supplied != connection.pin.as_ref();
                Hop {
                    connection,
                    expected,
                    remember,
                }
            })
            .collect();
        let dial = Dial {
            test,
            versions: BTreeMap::new(),
            ticket: host
                .sdk()
                .uuid()
                .ok()
                .filter(|id| valid_id(id))
                .ok_or(FAILED)?,
            hops,
            index: 0,
            terminal: opts.terminal,
            previous: opts.expected_origin.filter(|v| !v.manual),
            route,
            identity: None,
        };
        dial.start(
            self,
            Transport {
                host,
                owned: Owned::default(),
            },
            proxy,
        )
    }

    pub(super) fn discard(&mut self, id: &str) {
        self.challenges.remove(id);
    }
    pub(super) fn idle(&self) -> bool {
        self.jobs.is_empty() && self.sessions.is_empty()
    }

    pub(super) fn stop(&mut self, host: &dyn Context) {
        self.challenges.clear();
        let jobs = std::mem::take(&mut self.jobs);
        for (_, (_, owned)) in jobs {
            drop(Transport { host, owned });
        }
    }

    pub(super) fn resume(&mut self, host: &dyn Context, input: Value) -> Step {
        let id = input["id"].as_str().ok_or(BAD)?;
        let cancelled = input["cancel"] == true;
        let Some((dial, owned)) = self.jobs.remove(id) else {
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
        dial.poll(self, transport)
    }
}

#[derive(Default)]
struct Owned {
    job: String,
    handle: String,
}

// A successful poll transfers ownership even when cancellation races it.
// On yield move both resources into the ticket. Every other exit drops them.
struct Transport<'a> {
    host: &'a dyn Context,
    owned: Owned,
}

impl Transport<'_> {
    fn close_job(&mut self) {
        if !self.owned.job.is_empty() {
            transport_call(
                self.host,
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
            transport_call(self.host, "ssh.close", json!({"handle":self.owned.handle}));
        }
    }
}

struct Hop {
    connection: Endpoint,
    expected: String,
    remember: bool,
}

struct Dial {
    test: bool,
    versions: BTreeMap<String, i64>,
    ticket: String,
    hops: Vec<Hop>,
    index: usize,
    terminal: Option<Pty>,
    previous: Option<Expected>,
    route: String,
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
        Ok(reply((
            409,
            issue(code, self.stage(), &c.id, &c.host, c.port),
        )))
    }

    fn ssh_failure(mut self, pending: &mut Pending, host: &dyn Context, body: &Value) -> Step {
        let hop = &self.hops[self.index];
        let mut issue = ssh_failure(&hop.connection, self.stage(), &hop.expected, body);
        if issue["reason"] != "hostKey" || !issue["fingerprint"].is_string() {
            return Ok(reply((409, issue)));
        }
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let now = Instant::now();
        pending.challenges.retain(|_, c| c.expires > now);
        if pending.challenges.len() >= 128 {
            return Err(BUSY);
        }
        if !self.check_versions(host)? {
            return self.failure(CREDENTIAL_CHANGED);
        }
        let ttl = Duration::from_secs(90);
        let expires = (SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| FAILED)?
            + ttl)
            .as_millis() as u64;
        let id = host.sdk().uuid()?;
        issue["kind"] = json!("confirmation");
        issue["challengeId"] = json!(id);
        issue["expiresAt"] = json!(expires);
        issue["target"] =
            json!({"host":issue["host"],"port":issue["port"],"connectionId":issue["connectionId"]});
        let fingerprint = issue["fingerprint"].as_str().ok_or(FAILED)?.to_owned();
        pending.challenges.insert(
            id,
            Challenge {
                dial: self,
                fingerprint,
                expires: now + ttl,
            },
        );
        Ok(reply((200, issue)))
    }

    fn check_versions(&mut self, host: &dyn Context) -> Result<bool, Problem> {
        for hop in &self.hops {
            let p = &hop.connection;
            for id in [
                p.credential_id.as_ref(),
                p.proxy
                    .as_ref()
                    .and_then(|proxy| proxy.credential_id.as_ref()),
            ]
            .into_iter()
            .flatten()
            {
                let (status, meta) = call(host, CREDENTIALS, "get", json!({"id":id}));
                let Some(version) = meta["updatedAt"].as_i64() else {
                    return Ok(false);
                };
                if status != 200
                    || meta["id"] != *id
                    || *self.versions.entry(id.clone()).or_insert(version) != version
                {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    fn park(self, pending: &mut Pending, mut transport: Transport<'_>) -> Step {
        if transport.host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let jobs = &mut pending.jobs;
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

    fn start(
        mut self,
        pending: &mut Pending,
        mut transport: Transport<'_>,
        proxy: Option<Value>,
    ) -> Step {
        let host = transport.host;
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let hop = &self.hops[self.index];
        let p = &hop.connection;
        let auth = match resolve(host, p.credential_id.as_deref()) {
            Ok(v) => v,
            Err(code) => return self.failure(code),
        };
        if let (Some(id), Some(stamp)) = (&p.credential_id, auth["updatedAt"].as_i64()) {
            if *self.versions.entry(id.clone()).or_insert(stamp) != stamp {
                return self.failure(CREDENTIAL_CHANGED);
            }
        }
        let mut args = json!({"host":p.host,"port":p.port,"username":auth["username"],"hostKeyFingerprint":hop.expected});
        if !self.jump() {
            if self
                .previous
                .as_ref()
                .is_some_and(|old| !old.matches_metadata(&hop.connection, &self.route, &auth))
            {
                return self.failure(CREDENTIAL_CHANGED);
            }
            let (Some(name), Some(stamp)) = (auth["username"].as_str(), auth["updatedAt"].as_i64())
            else {
                return self.failure("CREDENTIALS_OPERATION_FAILED");
            };
            self.identity = Some((name.to_owned(), stamp));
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
        }
        if let Some(proxy) = proxy {
            args["proxy"] = proxy;
        }
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let (status, started) = transport_call(host, "ssh.connect", args);
        if status != 202 {
            return self.ssh_failure(pending, host, &started);
        }
        let Some(job) = started["job"].as_str().filter(|s| !s.is_empty()) else {
            return self.ssh_failure(pending, host, &Value::Null);
        };
        transport.owned.job = job.to_owned();
        self.park(pending, transport)
    }

    // A turn performs at most one poll. No catalog read is needed for
    // "still waiting". Before acting on a result, validate every dependency
    // in the dial path and merge trust into the latest committed document.
    fn poll(mut self, pending: &mut Pending, mut transport: Transport<'_>) -> Step {
        let host = transport.host;
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        let (status, current) =
            transport_call(host, "ssh.connect.poll", json!({"job":transport.owned.job}));
        if status == 202 && current["job"] == transport.owned.job {
            return self.park(pending, transport);
        }
        if status == 200 {
            let Some(handle) = current["handle"].as_str().filter(|s| !s.is_empty()) else {
                return self.ssh_failure(pending, host, &Value::Null);
            };
            transport.owned.handle = handle.to_owned();
        }
        transport.close_job();
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        if (status != 200 || self.jump()) && !self.check_route(host, false)? {
            return self.failure(TARGET_CHANGED);
        }
        if status != 200 {
            return self.ssh_failure(pending, host, &current);
        }
        let hop = &self.hops[self.index];
        let observed = current["fingerprint"].as_str().unwrap_or_default();
        if observed != hop.expected || !fingerprint(observed) {
            return self.failure("SSH_HOST_KEY_REJECTED");
        }
        if self.jump() {
            self.index += 1;
            return self.start(pending, transport, None);
        }
        let target = &hop.connection;

        let (name, stamp) = self.identity.as_ref().ok_or(FAILED)?;
        let id = target.credential_id.as_ref().ok_or(FAILED)?;
        let (status, metadata) = call(host, CREDENTIALS, "get", json!({"id":id}));
        if host.sdk().request().cancelled() {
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
        let mut output = identity::result(
            target,
            &self.route,
            observed,
            name,
            *stamp,
            self.hops.len() == 1 && target.proxy.is_none(),
        );
        let mut session = super::api::Session {
            direct: self.hops.len() == 1 && target.proxy.is_none(),
            ..Default::default()
        };
        if self.terminal.is_some() {
            let Some(shell) = current["shell"].as_str().filter(|s| !s.is_empty()) else {
                return self.failure("SSH_CHANNEL_FAILED");
            };
            let id = host.sdk().uuid()?;
            session.shells.insert(id.clone(), shell.into());
            output["shell"] = json!(id);
        }
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        if !self.check_route(host, true)? {
            return self.failure(TARGET_CHANGED);
        }
        if host.sdk().request().cancelled() {
            return self.failure("SSH_OPERATION_CANCELLED");
        }
        if self.test {
            let (status, _) =
                transport_call(host, "ssh.close", json!({"handle":transport.owned.handle}));
            if status != 200 {
                return Err(FAILED);
            }
            transport.owned.handle.clear();
            return Ok(reply((
                200,
                json!({"kind":"tested","connectionId":target.id,"protocol":"ssh"}),
            )));
        }
        output["kind"] = json!("ready");
        output["protocol"] = json!("ssh");
        output["capabilities"] = super::api::capabilities();
        output["sessionId"] = json!(self.ticket);
        session.handle = std::mem::take(&mut transport.owned.handle);
        pending.sessions.insert(self.ticket, session);
        Ok(reply((200, output)))
    }

    fn check_route(&self, host: &dyn Context, commit: bool) -> Result<bool, Problem> {
        let hops: Vec<_> = self
            .hops
            .iter()
            .map(|h| {
                json!({"id":h.connection.id,"revision":h.connection.revision,
                    "previous":h.connection.pin,"expected":h.expected,"remember":commit && h.remember})
            })
            .collect();
        let id = &self.hops.last().ok_or(FAILED)?.connection.id;
        match call(host, CONNECTIONS, "ssh.trust", json!({"id":id,"hops":hops})) {
            (200, body) if body.is_object() => Ok(true),
            (404 | 409, _) => Ok(false),
            _ => Err(FAILED),
        }
    }
}

struct Challenge {
    dial: Dial,
    fingerprint: String,
    expires: Instant,
}

impl Pending {
    pub(super) fn confirm(&mut self, host: &dyn Context, input: Value) -> Step {
        if input.as_object().map(|x| x.len()) != Some(2) {
            return Err(BAD);
        }
        let decision = input["decision"]
            .as_str()
            .filter(|s| matches!(*s, "remember" | "once" | "reject"))
            .ok_or(BAD)?;
        let id = input["challengeId"].as_str().ok_or(BAD)?;
        let Challenge {
            mut dial,
            fingerprint,
            ..
        } = self
            .challenges
            .remove(id)
            .filter(|c| c.expires > Instant::now())
            .ok_or(nexus_plugin::NOT_FOUND)?;
        if decision == "reject" {
            return Ok(reply((200, json!({"kind":"rejected"}))));
        }
        if !dial.check_route(host, false)? {
            return dial.failure(TARGET_CHANGED);
        }
        if !dial.check_versions(host)? {
            return dial.failure(CREDENTIAL_CHANGED);
        }
        if !dial.jump()
            && dial
                .previous
                .as_ref()
                .is_some_and(|origin| origin.fingerprint != fingerprint)
        {
            return dial.failure(TARGET_CHANGED);
        }
        let hop = &mut dial.hops[dial.index];
        hop.expected = fingerprint;
        hop.remember = decision == "remember";
        dial.index = 0;
        dial.ticket = host.sdk().uuid()?;
        let proxy = match proxy_options(host, &dial.hops.last().ok_or(FAILED)?.connection) {
            Ok(p) => p,
            Err(problem) => return Ok(reply((409, problem))),
        };
        dial.start(
            self,
            Transport {
                host,
                owned: Owned::default(),
            },
            proxy,
        )
    }
}
