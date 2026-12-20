mod gateway;
mod rdp;
mod rpc;
mod socket;
#[cfg(test)]
mod tests;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use nexus_plugin::{export_plugin, Host, Problem, Request, INTERNAL, INVALID, NOT_FOUND};
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, TryLockError,
    },
    time::{Duration, Instant},
};
use tokio::runtime::{Builder, Handle, Runtime};

export_plugin!(
    "@nexus-terminal/desktop-tools",
    &[
        "rpc.handle",
        "http.handle",
        "ws.handle",
        "plugin.tick",
        "plugin.stop"
    ],
    dispatch,
    reset = reset
);

static DESKTOPS: Mutex<Option<Service>> = Mutex::new(None);

// An idle runtime can have retired before plugin.stop. Count its blocking
// workers too, since DNS can outlive cancellation and shutdown_timeout.
static WORKERS: AtomicUsize = AtomicUsize::new(0);

fn reset() -> bool {
    let mut state = match DESKTOPS.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *state = None;
    !DESKTOPS.is_poisoned() && WORKERS.load(Ordering::Acquire) == 0
}

fn dispatch(host: &dyn Host, method: &str, input: Value) -> Result<Value, Problem> {
    let mut state = DESKTOPS.lock().map_err(|_| INTERNAL)?;
    match method {
        "plugin.stop" => drop(state.take()),
        "plugin.tick" => {
            if let Some(service) = state.as_mut() {
                service.expire(Instant::now());
                if service.grants.is_empty()
                    && service.peers.is_empty()
                    && service.probes.is_empty()
                    && service.challenges.is_empty()
                {
                    // An idle desktop plugin needs no worker thread.
                    *state = None;
                }
            }
        }
        "rpc.handle" | "http.handle" => {
            if state.is_none() {
                *state = Some(Service::new(gateway::address(), &WORKERS)?);
            }
            let service = state.as_mut().ok_or(INTERNAL)?;
            if method == "rpc.handle" {
                return service.rpc(host, input);
            }
            return service.handle(host, serde_json::from_value(input).map_err(|_| INVALID)?);
        }
        "ws.handle" => {
            return Ok(match state.as_mut() {
                Some(service) => service.socket(host, input),
                None => json!({"close":1008}),
            });
        }
        _ => return Err(NOT_FOUND),
    }
    Ok(json!({}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Display {
    width: u16,
    height: u16,
    dpi: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    host: String,
    port: u16,
    fingerprint: String,
    previous_fingerprint: Option<String>,
    permanent: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionInput {
    connection_id: String,
    expected_updated_at: Option<u64>,
    mode: String,
    display: Display,
    trust: Option<Approval>,
}

fn valid_fingerprint(value: &str) -> bool {
    value.len() == 95
        && value.bytes().enumerate().all(|(i, b)| {
            if i % 3 == 2 {
                b == b':'
            } else {
                b.is_ascii_digit() || matches!(b, b'A'..=b'F')
            }
        })
}

fn parse(body: Value) -> Result<SessionInput, Problem> {
    // An absent approval differs from JSON null. An approval always includes
    // previousFingerprint, including when the initial prompt returned null.
    if body
        .get("trust")
        .is_some_and(|t| t.get("previousFingerprint").is_none())
        || body.get("expectedUpdatedAt").is_some_and(Value::is_null)
    {
        return Err(INVALID);
    }
    let input: SessionInput = serde_json::from_value(body).map_err(|_| INVALID)?;
    let id = uuid::Uuid::try_parse(&input.connection_id).map_err(|_| INVALID)?;
    let d = &input.display;
    if input.connection_id.len() != 36
        || (!id.is_nil()
            && !id.is_max()
            && (id.get_variant() != uuid::Variant::RFC4122
                || !(1..=8).contains(&id.get_version_num())))
        || !matches!(input.mode.as_str(), "native" | "guacamole")
        || !(320..=3840).contains(&d.width)
        || !(240..=2160).contains(&d.height)
        || !(72..=192).contains(&d.dpi)
        || input.trust.as_ref().is_some_and(|t| {
            t.host.is_empty()
                || t.port == 0
                || !valid_fingerprint(&t.fingerprint)
                || t.previous_fingerprint
                    .as_deref()
                    .is_some_and(|fp| !valid_fingerprint(fp))
        })
    {
        return Err(INVALID);
    }
    Ok(input)
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Profile {
    id: String,
    #[serde(rename = "type")]
    protocol: String,
    revision: u64,
    host: String,
    port: u16,
    domain: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    credential_id: Option<String>,
}

#[derive(Default)]
struct Identity {
    revision: Option<u64>,
    username: String,
    domain: String,
    password: String,
}

fn lookup(host: &dyn Host, plugin: &str, method: &str, id: &str) -> Option<Value> {
    let (status, body) = host.rpc().call(plugin, method, json!({"id":id})).ok()?;
    (status == 200).then_some(body)
}

const MISSING: Problem = Problem(404, "DESKTOP_CONNECTION_NOT_FOUND");
const CHANGED: Problem = Problem(409, "DESKTOP_CONNECTION_CHANGED");
const UNSUPPORTED: Problem = Problem(422, "DESKTOP_PROTOCOL_UNSUPPORTED");
const CREDENTIALS: &str = "@nexus-terminal/credentials";

fn connection(host: &dyn Host, id: &str, expected: Option<u64>) -> Result<Profile, Problem> {
    let body = lookup(host, "@nexus-terminal/connections", "get", id).ok_or(MISSING)?;
    if body["id"] != id {
        return Err(MISSING);
    }
    // Check the selected revision before reading a login or probing. SSH
    // profiles expose only their identity and never a desktop endpoint.
    let revision = body["revision"].as_u64().ok_or(MISSING)?;
    if expected.is_some_and(|stamp| stamp != revision) {
        return Err(CHANGED);
    }
    if !matches!(body["type"].as_str(), Some("vnc" | "rdp")) {
        return Err(UNSUPPORTED);
    }
    let profile: Profile = serde_json::from_value(body).map_err(|_| MISSING)?;
    if profile.host.is_empty() || profile.port == 0 || profile.credential_id.as_deref() == Some("")
    {
        return Err(MISSING);
    }
    Ok(profile)
}

fn resolve(host: &dyn Host, p: &Profile) -> Option<Identity> {
    let Some(id) = p.credential_id.as_deref() else {
        return (p.protocol == "vnc").then(Identity::default);
    };
    let credentials = lookup(host, CREDENTIALS, "resolve", id)?;
    if credentials["type"] != "password" {
        return None;
    }
    let mut login = Identity {
        revision: Some(credentials["updatedAt"].as_u64()?),
        password: credentials["password"].as_str()?.to_owned(),
        ..Default::default()
    };
    if p.protocol == "rdp" {
        let user = credentials["username"].as_str()?;
        let (domain, username) = user.split_once('\\').unwrap_or(("", user));
        login.username = username.to_owned();
        login.domain = if p.domain.is_empty() {
            domain.to_owned()
        } else {
            p.domain.clone()
        };
    }
    Some(login)
}

const MAX_GRANTS: usize = 64;
const MAX_PEERS: usize = 16;
type Endpoint = (String, u16);

#[derive(PartialEq)]
enum Owner {
    Browser { session: String, origin: String },
    Rpc,
}

impl Owner {
    fn pending(&self, id: &str) -> Value {
        match self {
            Self::Browser { .. } => reply(202, json!({"kind":"pending","probeId":id})),
            Self::Rpc => json!({"status":202,"body":{"kind":"pending","operationId":id}}),
        }
    }
}

struct Grant {
    owner: Owner,
    expires: Instant,
    profile: Profile,
    credential_revision: Option<u64>,
    display: Display,
    gateway: Option<Endpoint>,
    fingerprint: Option<String>,
}

impl Grant {
    fn revalidate(&self, host: &dyn Host, need_login: bool) -> Result<Identity, Problem> {
        let current = connection(host, &self.profile.id, None)?;
        // Compare only the public endpoint projection. Additional fields and
        // serialization order do not affect an in-flight desktop admission.
        if current != self.profile {
            return Err(MISSING);
        }
        if need_login {
            let login = resolve(host, &current).ok_or(Problem(422, "DESKTOP_PASSWORD_REQUIRED"))?;
            if login.revision != self.credential_revision {
                return Err(CHANGED);
            }
            return Ok(login);
        }
        // A native client already has its login. Recheck the credential
        // revision without obtaining plaintext again during attachment.
        if let Some(id) = current.credential_id.as_deref() {
            let meta = lookup(host, CREDENTIALS, "get", id).ok_or(CHANGED)?;
            if meta["id"] != id || meta["updatedAt"].as_u64() != self.credential_revision {
                return Err(CHANGED);
            }
        }
        Ok(Identity::default())
    }
}

const UNAVAILABLE: Problem = Problem(502, "DESKTOP_ENDPOINT_UNAVAILABLE");

fn identifier<'a>(input: &'a Value, key: &str) -> Result<&'a str, Problem> {
    input[key]
        .as_str()
        .filter(|v| v.len() == 43 && URL_SAFE_NO_PAD.decode(v).is_ok())
        .ok_or(INVALID)
}

fn random_token() -> Result<String, Problem> {
    let mut token = [0; 32];
    SystemRandom::new().fill(&mut token).map_err(|_| INTERNAL)?;
    Ok(URL_SAFE_NO_PAD.encode(token))
}

fn reply(status: u16, result: Value) -> Value {
    json!({"status":status,"headers":{"Cache-Control":"no-store"},"body":{"result":result}})
}

struct Probe {
    grant: Grant,
    trust: Option<Approval>,
    task: tokio::task::JoinHandle<std::io::Result<rdp::Leaf>>,
}

impl Probe {
    fn stop(&mut self, runtime: &Handle) {
        self.task.abort();
        let _ = runtime.block_on(&mut self.task);
    }
}

struct Service {
    challenges: HashMap<String, rpc::Challenge>,
    probes: HashMap<String, Probe>,
    runtime: Handle,
    workers: Option<Runtime>,
    gateway: Option<Endpoint>,
    grants: HashMap<String, Grant>,
    peers: HashMap<String, socket::Peer>,
}

impl Service {
    fn new(gateway: Option<Endpoint>, workers: &'static AtomicUsize) -> Result<Self, Problem> {
        let runtime = Builder::new_multi_thread()
            .worker_threads(1)
            // Reserve before spawn, so a worker not yet scheduled at shutdown
            // also prevents reuse. A failed spawn conservatively retires the image.
            .thread_name_fn(move || {
                workers.fetch_add(1, Ordering::AcqRel);
                "nexus-desktop".into()
            })
            .on_thread_stop(move || {
                workers.fetch_sub(1, Ordering::AcqRel);
            })
            .enable_all()
            .build()
            .map_err(|_| INTERNAL)?;
        Ok(Self {
            runtime: runtime.handle().clone(),
            workers: Some(runtime),
            gateway,
            grants: HashMap::new(),
            challenges: HashMap::new(),
            probes: HashMap::new(),
            peers: HashMap::new(),
        })
    }

    fn expire(&mut self, now: Instant) {
        self.probes.retain(|_, p| {
            if p.grant.expires <= now {
                p.stop(&self.runtime);
                return false;
            }
            true
        });
        self.challenges.retain(|_, c| c.grant.expires > now);
        self.grants.retain(|_, g| g.expires > now);
        self.peers.retain(|_, p| {
            if now.duration_since(p.last_contact) > Duration::from_secs(60) {
                p.stop(&self.runtime);
                false
            } else {
                true
            }
        });
    }

    fn handle(&mut self, host: &dyn Host, req: Request) -> Result<Value, Problem> {
        if req.session.is_empty() || req.origin.is_empty() {
            return Err(Problem(401, "AUTH_REQUIRED"));
        }
        if !req.query.is_empty() || !req.data.is_empty() || !req.upload.is_empty() {
            return Err(INVALID);
        }
        let owner = Owner::Browser {
            session: req.session,
            origin: req.origin,
        };
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/modes") if req.body.is_null() || req.body == json!({}) => {
                Ok(json!({"status":200,"body":{"guacamole":self.gateway.is_some()}}))
            }
            ("GET", "/modes") => Err(INVALID),
            ("POST", "/sessions") => {
                let input = parse(req.body)?;
                self.issue(host, owner, input)
            }
            ("POST", "/sessions/poll" | "/sessions/cancel") => {
                if req.body.as_object().map(|m| m.len()) != Some(1) {
                    return Err(INVALID);
                }
                self.poll_probe(
                    host,
                    owner,
                    identifier(&req.body, "probeId")?,
                    req.path == "/sessions/cancel",
                )
            }
            _ => Err(NOT_FOUND),
        }
    }

    fn issue(
        &mut self,
        host: &dyn Host,
        owner: Owner,
        input: SessionInput,
    ) -> Result<Value, Problem> {
        self.expire(Instant::now());
        if self.grants.len() + self.probes.len() + self.challenges.len() >= MAX_GRANTS {
            return Err(Problem(429, "DESKTOP_BUSY"));
        }
        let gateway = if input.mode == "guacamole" {
            Some(
                self.gateway
                    .clone()
                    .ok_or(Problem(503, "DESKTOP_GATEWAY_UNAVAILABLE"))?,
            )
        } else {
            None
        };
        let p = connection(host, &input.connection_id, input.expected_updated_at)?;
        if p.protocol != "rdp" && input.trust.is_some() {
            return Err(UNSUPPORTED);
        }
        let login = resolve(host, &p).ok_or(Problem(422, "DESKTOP_PASSWORD_REQUIRED"))?;
        let grant = Grant {
            owner,
            expires: Instant::now() + Duration::from_secs(15),
            profile: p,
            credential_revision: login.revision,
            display: input.display,
            gateway,
            fingerprint: None,
        };
        if grant.profile.protocol == "rdp" {
            return self.start_probe(host, grant, input.trust);
        }
        self.ticket(host, grant, login)
    }

    fn start_probe(
        &mut self,
        host: &dyn Host,
        grant: Grant,
        trust: Option<Approval>,
    ) -> Result<Value, Problem> {
        if self.probes.len() >= MAX_PEERS {
            return Err(Problem(429, "DESKTOP_BUSY"));
        }
        if host.request().cancelled() {
            return Err(UNAVAILABLE);
        }
        // Only the endpoint crosses the ABI invocation boundary into Tokio.
        let id = random_token()?;
        let task = self
            .runtime
            .spawn(rdp::probe(grant.profile.host.clone(), grant.profile.port));
        let pending = grant.owner.pending(&id);
        self.probes.insert(id, Probe { grant, trust, task });
        Ok(pending)
    }

    fn poll_probe(
        &mut self,
        host: &dyn Host,
        owner: Owner,
        id: &str,
        cancel: bool,
    ) -> Result<Value, Problem> {
        let Some(probe) = self.probes.get(id).filter(|p| p.grant.owner == owner) else {
            return if cancel && owner == Owner::Rpc {
                Ok(rpc::ok(json!({})))
            } else {
                Err(NOT_FOUND)
            };
        };
        if cancel || probe.grant.expires <= Instant::now() || host.request().cancelled() {
            self.probes.remove(id).ok_or(NOT_FOUND)?.stop(&self.runtime);
            return if cancel {
                Ok(if owner == Owner::Rpc {
                    rpc::ok(json!({}))
                } else {
                    json!({"status":204})
                })
            } else {
                Err(UNAVAILABLE)
            };
        }
        if !probe.task.is_finished() {
            return Ok(owner.pending(id));
        }
        let Probe {
            mut grant,
            trust,
            task,
        } = self.probes.remove(id).ok_or(NOT_FOUND)?;
        // The handle is terminal. Never wait for network I/O on the ABI thread.
        let cert = self
            .runtime
            .block_on(task)
            .map_err(|_| UNAVAILABLE)?
            .map_err(|_| UNAVAILABLE)?;
        let login = grant.revalidate(host, true)?;
        if host.request().cancelled() || grant.expires <= Instant::now() {
            return Err(UNAVAILABLE);
        }
        if let Some(prompt) = rdp::confirm(host, &grant.profile, &cert, trust)? {
            if grant.owner == Owner::Rpc {
                return self.challenge(grant, prompt);
            }
            return Ok(reply(201, prompt));
        }
        grant.fingerprint = Some(cert.fingerprint);
        self.ticket(host, grant, login)
    }

    fn ticket(
        &mut self,
        host: &dyn Host,
        mut grant: Grant,
        login: Identity,
    ) -> Result<Value, Problem> {
        // VNC lookup and RDP confirmation both call out before publication.
        if host.request().cancelled() || grant.expires <= Instant::now() {
            return Err(UNAVAILABLE);
        }
        let p = &grant.profile;
        let ticket = random_token()?;
        // Native clients authenticate in the browser. Gateway credentials
        // are resolved at attach time. Neither kind is retained in grants.
        grant.expires = Instant::now() + Duration::from_secs(30);
        if grant.owner == Owner::Rpc {
            let result = rpc::client_required(&ticket, &grant);
            self.grants.insert(ticket, grant);
            return Ok(rpc::ok(result));
        }
        let result = if grant.gateway.is_none() {
            json!({"kind":"native","ticket":ticket,"protocol":p.protocol,"host":p.host,"port":p.port,
                "username":login.username,"domain":login.domain,"password":login.password})
        } else {
            json!({"kind":"guacamole","ticket":ticket})
        };
        self.grants.insert(ticket, grant);
        Ok(reply(201, result))
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        for probe in self.probes.values_mut() {
            probe.stop(&self.runtime);
        }
        for peer in self.peers.values_mut() {
            peer.stop(&self.runtime);
        }
        // The network tasks have joined. A system resolver call may still be
        // running on Tokio's blocking pool after its caller was cancelled.
        if let Some(workers) = self.workers.take() {
            workers.shutdown_timeout(Duration::from_millis(100));
        }
    }
}
