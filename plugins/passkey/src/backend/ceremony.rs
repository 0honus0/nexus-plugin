use crate::{
    records::{self, Record},
    wire, Object, ResultValue, DENIED, EXPIRED, FAILED, REJECTED, UNAVAILABLE,
};
use nexus_plugin::{Host, Problem, Request, INVALID};
use passkey_auth::{Attachment, AuthenticationState, RegistrationState, Webauthn};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use url::Url;
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(180);
const MAX_PENDING: usize = 256;
// Preserve the RP preference for ES, RS, PS and finally EdDSA.
const ALGORITHMS: [i64; 10] = [-7, -35, -36, -257, -258, -259, -37, -38, -39, -8];

#[derive(Default)]
pub struct Ceremonies {
    first_handle: Option<[u8; 32]>,
    registration: HashMap<String, Pending<RegistrationState>>,
    login: HashMap<String, Pending<AuthenticationState>>,
}

struct Pending<T> {
    client: String,
    origin: String,
    deadline: Instant,
    state: T,
}

impl<T> Pending<T> {
    fn new(req: &Request, state: T) -> Self {
        Self {
            client: req.session.clone(),
            origin: req.origin.clone(),
            deadline: Instant::now() + LIFETIME,
            state,
        }
    }
}

fn capacity<T>(pending: &mut HashMap<String, Pending<T>>) -> Result<(), Problem> {
    let now = Instant::now();
    pending.retain(|_, p| p.deadline > now);
    if pending.len() >= MAX_PENDING {
        return Err(Problem(429, "PASSKEY_BUSY"));
    }
    Ok(())
}

// Bind first, then consume the challenge before any parsing or storage reads.
fn take<T>(
    pending: &mut HashMap<String, Pending<T>>,
    key: &str,
    req: &Request,
) -> Result<T, Problem> {
    let p = pending.get(key).ok_or(EXPIRED)?;
    if p.client != req.session || p.origin != req.origin || Instant::now() >= p.deadline {
        return Err(EXPIRED);
    }
    Ok(pending.remove(key).ok_or(EXPIRED)?.state)
}

fn relying_party(origin: &str) -> Result<Webauthn, Problem> {
    if origin.len() > 512 {
        return Err(UNAVAILABLE);
    }
    let url = Url::parse(origin).map_err(|_| UNAVAILABLE)?;
    let domain = url.domain().ok_or(UNAVAILABLE)?;
    if url.origin().ascii_serialization() != origin
        || !(url.scheme() == "https" || (url.scheme() == "http" && domain == "localhost"))
    {
        return Err(UNAVAILABLE);
    }
    Ok(Webauthn::new(domain, "Nexus Terminal", origin)
        .strict_base64(true)
        .require_user_verification(true)
        .require_user_handle(true)
        .authenticator_attachment(Attachment::Any)
        .allow_es384(true)
        .allow_es512(true)
        .allow_rs384(true)
        .allow_rs512(true)
        .allow_rsa_pss(true))
}

impl Ceremonies {
    pub fn begin(&mut self, host: &dyn Host, req: &Request) -> ResultValue {
        let registration = req.path == "/passkeys/options";
        let rp = relying_party(&req.origin)?;
        if registration {
            capacity(&mut self.registration)?;
        } else {
            capacity(&mut self.login)?;
        }
        let records = records::load(host)?;
        let keys: Vec<_> = records
            .iter()
            .filter(|item| item.info.origin == req.origin)
            .collect();
        if !registration {
            if keys.is_empty() {
                return Err(DENIED);
            }
            let (mut options, state) = rp.start_authentication(&[]);
            options.timeout = LIFETIME.as_millis() as u32;
            self.login
                .insert(req.session.clone(), Pending::new(req, state));
            return Ok(json!({"status":200,"body":{"options":options}}));
        }
        let account = host
            .invoke(c"auth.account", json!({}))
            .map_err(|_| FAILED)?;
        let name = account["username"].as_str().ok_or(FAILED)?;
        if name.is_empty() {
            return Err(Problem(409, "AUTH_ACCOUNT_UNINITIALIZED"));
        }
        let handle = if let Some(item) = keys.last() {
            item.handle()?
        } else {
            if self.first_handle.is_none() {
                let mut raw = [0u8; 32];
                getrandom::fill(&mut raw).map_err(|_| FAILED)?;
                self.first_handle = Some(raw);
            }
            self.first_handle.ok_or(FAILED)?.to_vec()
        };
        let credentials: Vec<_> = keys.iter().map(|r| r.key()).collect::<Result<_, _>>()?;
        let ids: Vec<_> = credentials.iter().map(|key| key.id.clone()).collect();
        let (mut options, state) = rp.start_registration(&handle, name, name, &ids);
        options.timeout = LIFETIME.as_millis() as u32;
        options.authenticator_selection.resident_key = Some("required");
        options.pub_key_cred_params.sort_by_key(|p| {
            ALGORITHMS
                .iter()
                .position(|&alg| alg == p.alg)
                .unwrap_or(usize::MAX)
        });
        for (descriptor, credential) in options.exclude_credentials.iter_mut().zip(credentials) {
            descriptor.transports = credential.transports;
        }
        let mut options = serde_json::to_value(options).map_err(|_| FAILED)?;
        options["authenticatorSelection"]["requireResidentKey"] = Value::Bool(true);
        options["extensions"] = json!({"credProps":true});
        let transaction = host.uuid().map_err(|_| FAILED)?;
        if !valid_transaction(&transaction) || self.registration.contains_key(&transaction) {
            return Err(FAILED);
        }
        self.registration
            .insert(transaction.clone(), Pending::new(req, state));
        Ok(json!({"status":200,"body":{"transaction":transaction,"options":options}}))
    }

    pub fn finish(&mut self, host: &dyn Host, req: &Request, body: Object) -> ResultValue {
        if req.path == "/passkeys/verify" {
            let transaction = body
                .get("transaction")
                .and_then(Value::as_str)
                .filter(|v| valid_transaction(v))
                .ok_or(INVALID)?;
            if body.len() != 2 {
                return Err(INVALID);
            }
            let state = take(&mut self.registration, transaction, req)?;
            let input = body.get("credential").ok_or(INVALID)?;
            let id = wire::check(input, true)?;
            let rp = relying_party(&req.origin)?;
            let response =
                serde_json::from_value(wire::response(input, id)).map_err(|_| REJECTED)?;
            let key = rp
                .finish_registration(&state, &response)
                .map_err(|_| REJECTED)?;
            let props = &input["clientExtensionResults"]["credProps"];
            if key.id.to_b64url() != id || props.get("rk").is_some_and(|v| v != true) {
                return Err(REJECTED);
            }
            let mut records = records::load(host)?;
            if records.iter().any(|item| item.info.id == id) {
                return Err(Problem(409, "PASSKEY_ALREADY_REGISTERED"));
            }
            let item = Record::register(req.origin.clone(), &state.user_id, key, input)?;
            let response = json!({"status":201,"body":item.info});
            records.push(item);
            records::save(host, &records)?;
            Ok(response)
        } else {
            if body.len() != 1 {
                return Err(INVALID);
            }
            let mut state = take(&mut self.login, &req.session, req)?;
            let input = body.get("credential").ok_or(INVALID)?;
            let id = wire::check(input, false)?;
            let rp = relying_party(&req.origin)?;
            let response = serde_json::from_value(wire::response(input, id)).map_err(|_| DENIED)?;
            let mut records = records::load(host)?;
            let record = records
                .iter_mut()
                .find(|record| record.info.origin == req.origin && record.info.id == id)
                .ok_or(DENIED)?;
            state.user_handle = Some(record.handle()?);
            let result = rp
                .finish_authentication(&state, &response, &record.key()?)
                .map_err(|_| DENIED)?;
            record.update(result)?;
            records::save(host, &records)?;
            Ok(json!({"status":200,"body":{},"authenticated":true}))
        }
    }
}

fn valid_transaction(value: &str) -> bool {
    value.len() == 36 && Uuid::try_parse(value).is_ok()
}

#[cfg(test)]
mod tests;
