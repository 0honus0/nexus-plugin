//! Opaque projections of authenticated sessions. The fields participating
//! in each comparison are intentionally independent of profile serialization.
use super::{
    call, fingerprint, within, Connection, Database, Route, CREDENTIALS, CREDENTIAL_CHANGED,
    TARGET_CHANGED,
};
use nexus_plugin::{Host, Problem};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn digest(fields: Value) -> String {
    format!("{:x}", Sha256::digest(fields.to_string()))
}

pub(super) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

pub(super) fn route_identity(db: &Database, target: &Connection) -> Result<String, Problem> {
    let fields = match &target.profile.route {
        None | Some(Route::Direct {}) => json!(["direct"]),
        Some(Route::Proxy {
            host,
            port,
            protocol,
            credential_id,
        }) => json!([
            "proxy",
            protocol,
            host.to_ascii_lowercase(),
            port,
            credential_id
        ]),
        Some(Route::Jump { connection_ids }) => {
            let mut jumps = Vec::with_capacity(connection_ids.len());
            for id in connection_ids {
                let jump = &db.catalog.connections[db.find(id)?].profile;
                jumps.push(json!([
                    id,
                    jump.host.to_ascii_lowercase(),
                    jump.port,
                    jump.credential_id
                ]));
            }
            json!(["jump", jumps])
        }
    };
    Ok(digest(fields))
}

fn binding(target: &Connection, route: &str, pin: &str, user: &str, stamp: i64) -> String {
    let p = &target.profile;
    digest(json!([
        target.id,
        p.host.to_ascii_lowercase(),
        p.port,
        user,
        p.credential_id,
        stamp,
        route,
        pin
    ]))
}

pub(super) fn result(target: &Connection, route: &str, pin: &str, user: &str, stamp: i64) -> Value {
    let p = &target.profile;
    let origin = json!({"host":p.host,"port":p.port,"fingerprint":pin,"binding":binding(target,route,pin,user,stamp)});
    // Different catalog entries may share a filesystem, while a terminal
    // must remain bound to one connection and one credential generation.
    let server = digest(json!([p.host.to_lowercase(), p.port, pin, user, route]));
    json!({"connectionId":target.id,"name":p.name,"origin":origin,"routeIdentity":route,
           "serverIdentity":server,"allowDirectTransfer":p.route.is_none()})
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
            && within(&self.host, 253)
            && self.port > 0
            && fingerprint(&self.fingerprint)
            && valid_digest(&self.binding)
    }

    pub(super) fn matches_metadata(
        &self,
        target: &Connection,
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
            && (target.profile.username.is_empty() || target.profile.username == user)
            && self.binding == binding(target, route, &self.fingerprint, user, stamp)
    }

    pub(super) fn check(
        &self,
        host: &dyn Host,
        target: &Connection,
        route: &str,
        expected_route: Option<&str>,
    ) -> Result<(), &'static str> {
        let p = &target.profile;
        if !self.host.eq_ignore_ascii_case(&p.host)
            || self.port != p.port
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
        let id = p.credential_id.as_ref().ok_or(mismatch)?;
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
