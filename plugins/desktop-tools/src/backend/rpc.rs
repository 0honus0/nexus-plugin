//! The browser owns authenticated grants. A control-plane session has no
//! browser session or origin and can never be attached to a WebSocket.
use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) struct Challenge {
    pub grant: Grant,
    approval: Approval,
}

pub(super) fn ok(body: Value) -> Value {
    json!({"status":200,"body":body})
}

pub(super) fn client_required(id: &str, grant: &Grant) -> Value {
    let remaining = grant.expires.saturating_duration_since(Instant::now());
    let expires = (SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        + remaining)
        .as_millis() as u64;
    let mode = if grant.gateway.is_some() {
        "guacamole"
    } else {
        "native"
    };
    json!({
        "kind":"clientRequired","sessionId":id,"protocol":grant.profile.protocol,
        "mode":mode,"clientRequired":true,"capabilities":[],"expiresAt":expires
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    method: String,
    #[serde(default)]
    input: Value,
}

impl Service {
    pub(super) fn challenge(&mut self, mut grant: Grant, prompt: Value) -> Result<Value, Problem> {
        let id = random_token()?;
        let ttl = Duration::from_secs(90);
        let expires = (SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| INTERNAL)?
            + ttl)
            .as_millis() as u64;
        let p = &grant.profile;
        let approval = Approval {
            host: p.host.clone(),
            port: p.port,
            fingerprint: prompt["fingerprint"].as_str().ok_or(INTERNAL)?.into(),
            previous_fingerprint: prompt["previousFingerprint"].as_str().map(String::from),
            permanent: false,
        };
        let result = json!({
            "kind":"confirmation", "reason":"certificate", "target":{"host":p.host,"port":p.port},
            "fingerprint":approval.fingerprint, "previousFingerprint":approval.previous_fingerprint,
            "challengeId":id, "expiresAt":expires, "subject":prompt["subject"], "issuer":prompt["issuer"]
        });
        grant.expires = Instant::now() + ttl;
        self.challenges.insert(id, Challenge { grant, approval });
        Ok(ok(result))
    }

    pub(super) fn rpc(&mut self, host: &dyn Host, request: Value) -> Result<Value, Problem> {
        let Call { method, input } = serde_json::from_value(request).map_err(|_| INVALID)?;
        let count = match &input {
            Value::Object(map) => map.len(),
            Value::Null => 0,
            _ => return Err(INVALID),
        };

        self.expire(Instant::now());
        match method.as_str() {
            "capabilities.get" => {
                let protocols = if count == 0 {
                    vec!["rdp".to_owned(), "vnc".to_owned()]
                } else if count == 1 {
                    vec![
                        connection(host, input["connectionId"].as_str().ok_or(INVALID)?, None)?
                            .protocol,
                    ]
                } else {
                    return Err(INVALID);
                };
                let mut modes = vec!["native"];
                if self.gateway.is_some() {
                    modes.push("guacamole");
                }
                let rdp = protocols.iter().any(|p| p == "rdp");
                Ok(ok(json!({
                    "protocols":protocols, "modes":modes, "clientRequired":true,
                    "certificate":rdp,
                    "browser":{"textClipboard":true,"nativeFileClipboard":rdp,"fitScreen":true}
                })))
            }
            "session.open" => {
                let args = parse(input)?;
                if args.trust.is_some() || args.expected_updated_at.is_none() {
                    return Err(INVALID);
                }
                self.issue(host, Owner::Rpc, args)
            }
            "session.confirm" if count == 2 => {
                let id = identifier(&input, "challengeId")?;
                let decision = input["decision"]
                    .as_str()
                    .filter(|v| matches!(*v, "once" | "remember" | "reject"))
                    .ok_or(INVALID)?;
                let Challenge {
                    mut grant,
                    mut approval,
                } = self.challenges.remove(id).ok_or(NOT_FOUND)?;
                if decision == "reject" {
                    return Ok(ok(json!({"kind":"rejected"})));
                }
                grant.revalidate(host, false)?;
                grant.expires = Instant::now() + Duration::from_secs(15);
                approval.permanent = decision == "remember";
                self.start_probe(host, grant, Some(approval))
            }
            "operation.poll" | "operation.close" if count == 1 => {
                let id = identifier(&input, "operationId")?;
                self.poll_probe(host, Owner::Rpc, id, method == "operation.close")
            }
            "session.state" | "session.close" => {
                let id = identifier(&input, "sessionId")?;
                let grant = self.grants.get(id).filter(|g| g.owner == Owner::Rpc);
                if method == "session.close" {
                    if grant.is_some() {
                        self.grants.remove(id);
                    }
                    return Ok(ok(json!({"kind":"closed"})));
                }
                let grant = grant.ok_or(NOT_FOUND)?;
                grant.revalidate(host, false)?;
                Ok(ok(client_required(id, grant)))
            }
            _ => Err(INVALID),
        }
    }
}
