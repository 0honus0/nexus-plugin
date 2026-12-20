//! Opaque projections of authenticated sessions. The fields participating
//! in each comparison are intentionally independent of profile serialization.
use super::{call, fingerprint, Endpoint, CREDENTIALS, CREDENTIAL_CHANGED, TARGET_CHANGED};
use crate::Context;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn digest(fields: Value) -> String {
    hex::encode(Sha256::digest(fields.to_string()))
}

pub(super) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

pub(super) fn route_identity(target: &Endpoint, jumps: &[Endpoint]) -> String {
    if let Some(p) = &target.proxy {
        return digest(json!([
            "proxy",
            p.protocol,
            p.host.to_ascii_lowercase(),
            p.port,
            p.credential_id
        ]));
    }
    if jumps.is_empty() {
        return digest(json!(["direct"]));
    }
    let path: Vec<_> = jumps
        .iter()
        .map(|p| json!([p.id, p.host.to_ascii_lowercase(), p.port, p.credential_id]))
        .collect();
    digest(json!(["jump", path]))
}

fn binding(target: &Endpoint, route: &str, pin: &str, user: &str, stamp: i64) -> String {
    digest(json!([
        target.id,
        target.host.to_ascii_lowercase(),
        target.port,
        user,
        target.credential_id,
        stamp,
        route,
        pin
    ]))
}

pub(super) fn result(
    target: &Endpoint,
    route: &str,
    pin: &str,
    user: &str,
    stamp: i64,
    direct: bool,
) -> Value {
    let origin = json!({"host":target.host,"port":target.port,"fingerprint":pin,"binding":binding(target,route,pin,user,stamp)});
    // Different catalog entries may share a filesystem, while a terminal
    // must remain bound to one connection and one credential generation.
    let server = digest(json!([
        target.host.to_lowercase(),
        target.port,
        pin,
        user,
        route
    ]));
    json!({"connectionId":target.id,"name":target.name,"origin":origin,"routeIdentity":route,
           "serverIdentity":server,"allowDirectTransfer":direct})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Expected {
    host: String,
    port: u16,
    pub fingerprint: String,
    binding: String,
    pub manual: bool,
}

impl Expected {
    pub(super) fn valid(&self) -> bool {
        !self.host.is_empty()
            && self.host.encode_utf16().count() <= 253
            && self.port > 0
            && fingerprint(&self.fingerprint)
            && valid_digest(&self.binding)
    }

    pub(super) fn matches_metadata(
        &self,
        target: &Endpoint,
        route: &str,
        metadata: &Value,
    ) -> bool {
        let (Some(user), Some(stamp)) = (
            metadata["username"].as_str(),
            metadata["updatedAt"].as_i64(),
        ) else {
            return false;
        };
        !user.is_empty()
            && stamp >= 0
            && (target.username.is_empty() || target.username == user)
            && self.binding == binding(target, route, &self.fingerprint, user, stamp)
    }

    pub(super) fn check(
        &self,
        host: &dyn Context,
        target: &Endpoint,
        route: &str,
        expected_route: Option<&str>,
    ) -> Result<(), &'static str> {
        if !self.host.eq_ignore_ascii_case(&target.host)
            || self.port != target.port
            || (!self.manual && expected_route.is_some_and(|id| id != route))
        {
            return Err(TARGET_CHANGED);
        }
        if self.manual {
            return Ok(());
        }
        let mismatch = if expected_route.is_some() {
            CREDENTIAL_CHANGED
        } else {
            TARGET_CHANGED
        };
        let id = target.credential_id.as_ref().ok_or(mismatch)?;
        let (status, metadata) = call(host, CREDENTIALS, "get", json!({"id":id}));
        if status != 200
            || metadata["id"] != *id
            || !self.matches_metadata(target, route, &metadata)
        {
            return Err(mismatch);
        }
        Ok(())
    }
}
