mod authorization;
mod transport;

use authorization::Service;
use nexus_plugin::{export_plugin, Host, Problem, Request, INTERNAL, INVALID, NOT_FOUND};
use openidconnect::{url::Url, SyncHttpClient};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    ffi::CStr,
    sync::{Mutex, TryLockError},
};
use transport::Transport;

const CALLBACK: &str = "/login/oidc/callback";
const CONFIG: &str = "oidc.configuration";
const DISCOVERY: &str = "/.well-known/openid-configuration";
const ORIGIN: Problem = Problem(400, "OIDC_ORIGIN_MISMATCH");
const FAILED: Problem = Problem(500, "OIDC_OPERATION_FAILED");
const SECRET: Problem = Problem(500, "OIDC_SECRET_UNAVAILABLE");
type Reply = Result<Value, Problem>;

export_plugin!(
    "@nexus-terminal/oidc",
    &["http.handle", "rpc.handle", "plugin.stop"],
    dispatch,
    reset = reset
);

static SERVICE: Mutex<Option<Service<Transport>>> = Mutex::new(None);

fn reset() -> bool {
    let mut service = match SERVICE.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *service = None;
    !SERVICE.is_poisoned() && transport::reusable()
}

fn dispatch(host: &dyn Host, method: &str, input: Value) -> Reply {
    match method {
        "rpc.handle" if input["method"] == "auth.status" => {
            let origin = input["input"]["origin"].as_str().ok_or(INVALID)?;
            if input != json!({"method":"auth.status","input":{"origin":origin}}) {
                return Err(INVALID);
            }
            let ready = read(host).is_ok_and(|snapshot| {
                snapshot
                    .config
                    .is_some_and(|c| origin.is_empty() || c.origin == origin)
            });
            Ok(reply(json!({"ready":ready})))
        }
        "plugin.stop" => {
            *SERVICE.lock().map_err(|_| INTERNAL)? = None;
            Ok(json!({}))
        }
        "http.handle" => {
            let req = serde_json::from_value(input).map_err(|_| INVALID)?;
            let mut guard = SERVICE.lock().map_err(|_| INTERNAL)?;
            let service = guard.get_or_insert_with(|| Service::new(Transport::default()));
            service.http.begin();
            service.handle(host, req)
        }
        _ => Err(NOT_FOUND),
    }
}

fn reply(body: Value) -> Value {
    json!({"status":200,"body":body})
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AuthMethod {
    ClientSecretBasic,
    ClientSecretPost,
    None,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Configuration {
    issuer: String,
    client_id: String,
    origin: String,
    auth_method: AuthMethod,
    subject: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    encrypted_secret: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Binding {
    issuer: String,
    client_id: String,
    origin: String,
    auth_method: AuthMethod,
    #[serde(default)]
    client_secret: String,
}

fn https(value: &str) -> bool {
    value.len() <= 2048
        && value
            .strip_prefix("https://")
            .and_then(|s| s.split(['/', '?']).next())
            .is_some_and(|host| !host.is_empty() && !host.contains('@'))
        && !value.contains(['#', '\\'])
        && !value.chars().any(|c| c.is_ascii_control() || c == ' ')
        && Url::parse(value)
            .is_ok_and(|u| u.has_host() && u.username().is_empty() && u.password().is_none())
}

fn valid_origin(value: &str) -> bool {
    value.len() <= 512
        && Url::parse(value).is_ok_and(|url| {
            value == url.origin().ascii_serialization()
                && (url.scheme() == "https"
                    || url.scheme() == "http"
                        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
        })
}

fn valid_subject(s: &str) -> bool {
    (1..=255).contains(&s.len()) && s.bytes().all(|b| (32..=126).contains(&b))
}

impl Configuration {
    fn valid(&self) -> bool {
        https(&self.issuer)
            && !self.issuer.contains('?')
            && valid_origin(&self.origin)
            && (1..=255).contains(&self.client_id.chars().count())
    }
}

// The same stored value owns the binding and its version. Clearing removes
// everything except a counter so a later rebind cannot reuse an old version.
#[derive(Clone, Default, PartialEq)]
struct Snapshot {
    config: Option<Configuration>,
    revision: u64,
}

fn read(host: &dyn Host) -> Result<Snapshot, Problem> {
    let mut raw = host.get(CONFIG).map_err(|_| FAILED)?;
    if raw.is_null() {
        return Ok(Snapshot::default());
    }
    let fields = raw.as_object_mut().ok_or(FAILED)?;
    let revision = match fields.remove("revision") {
        Some(value) => value.as_u64().filter(|v| *v > 0).ok_or(FAILED)?,
        None => 0,
    };
    if fields.is_empty() && revision > 0 {
        return Ok(Snapshot {
            config: None,
            revision,
        });
    }
    let config: Configuration = serde_json::from_value(raw).map_err(|_| FAILED)?;
    if !config.valid()
        || !valid_subject(&config.subject)
        || (config.auth_method == AuthMethod::None) != config.encrypted_secret.is_empty()
    {
        return Err(FAILED);
    }
    Ok(Snapshot {
        config: Some(config),
        revision,
    })
}

impl Snapshot {
    fn store(&self, host: &dyn Host, config: Option<Configuration>) -> Result<Self, Problem> {
        let revision = self.revision.checked_add(1).ok_or(FAILED)?;
        let mut record = config
            .as_ref()
            .map_or_else(|| json!({}), |item| json!(item));
        record["revision"] = json!(revision);
        host.set(CONFIG, &record).map_err(|_| FAILED)?;
        Ok(Self { config, revision })
    }

    fn status(&self, versioned: bool) -> Value {
        let config = self.config.as_ref().map(|c| {
            json!({
                "issuer":c.issuer, "origin":c.origin, "subject":c.subject,
                "clientId":c.client_id, "authMethod":c.auth_method
            })
        });
        let mut body = json!({"config":config,"callbackPath":CALLBACK});
        if versioned {
            body["revision"] = json!(self.revision.to_string());
        }
        reply(body)
    }

    // Unversioned direct requests keep their existing shape. The bundled
    // editor always opts in, including before the first binding exists.
    fn check(&self, req: &Request) -> Result<bool, Problem> {
        if req.query.is_empty() {
            return Ok(false);
        }
        if req.query.len() != 1 {
            return Err(INVALID);
        }
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/configuration")
                if req.query.get("includeRevision").is_some_and(|v| v == "1") =>
            {
                Ok(true)
            }
            ("DELETE", "/configuration") | ("POST", "/binding/start" | "/binding/finish") => {
                let expected = req.query.get("expectedRevision").ok_or(INVALID)?;
                if *expected != self.revision.to_string() {
                    return Err(Problem(409, "OIDC_CONFIGURATION_CHANGED"));
                }
                Ok(true)
            }
            _ => Err(INVALID),
        }
    }
}

fn secret(host: &dyn Host, method: &CStr, value: &str) -> Result<String, Problem> {
    host.invoke(method, json!({"value":value}))
        .map_err(|_| SECRET)?["value"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or(SECRET)
}

fn binding(
    host: &dyn Host,
    body: Value,
    origin: &str,
    previous: Option<&Configuration>,
) -> Result<Configuration, Problem> {
    let input: Binding = serde_json::from_value(body).map_err(|_| INVALID)?;
    let issuer = input.issuer.trim();
    let mut config = Configuration {
        issuer: issuer.strip_suffix(DISCOVERY).unwrap_or(issuer).to_owned(),
        client_id: input.client_id.trim().to_owned(),
        origin: input.origin,
        auth_method: input.auth_method,
        subject: String::new(),
        encrypted_secret: String::new(),
    };
    if !config.valid() || input.client_secret.len() > 4096 {
        return Err(INVALID);
    }
    if origin != config.origin {
        return Err(ORIGIN);
    }
    if config.auth_method != AuthMethod::None {
        config.encrypted_secret = if !input.client_secret.is_empty() {
            secret(host, c"crypto.seal", &input.client_secret)?
        } else {
            previous
                .filter(|c| {
                    c.issuer == config.issuer
                        && c.client_id == config.client_id
                        && !c.encrypted_secret.is_empty()
                })
                .ok_or(Problem(400, "OIDC_SECRET_REQUIRED"))?
                .encrypted_secret
                .clone()
        };
    }
    Ok(config)
}

impl<C: SyncHttpClient> Service<C> {
    fn handle(&mut self, host: &dyn Host, req: Request) -> Reply {
        if req.session.is_empty() {
            return Err(Problem(401, "AUTH_REQUIRED"));
        }
        if !req.data.is_empty() || !req.upload.is_empty() {
            return Err(INVALID);
        }
        let current = read(host)?;
        let versioned = current.check(&req)?;
        match (req.method.as_str(), req.path.as_str()) {
            ("GET" | "DELETE", "/configuration") => {
                if !req.body.is_null() && req.body != json!({}) {
                    return Err(INVALID);
                }
                if req.method == "DELETE" {
                    let cleared = current.store(host, None)?;
                    self.clear();
                    return Ok(cleared.status(versioned));
                }
                Ok(current.status(versioned))
            }
            ("POST", "/binding/start") => {
                let config = binding(host, req.body, &req.origin, current.config.as_ref())?;
                self.start(req.session, current, config, Some(host.uuid()?))
            }
            ("POST", "/auth/start") => {
                let config = current
                    .config
                    .as_ref()
                    .filter(|c| req.origin == c.origin && req.body == json!({"origin":c.origin}))
                    .ok_or(ORIGIN)?
                    .clone();
                self.start(req.session, current, config, None)
            }
            ("POST", "/auth/finish" | "/binding/finish") => {
                self.finish(host, req, current, versioned)
            }
            _ => Err(NOT_FOUND),
        }
    }
}
