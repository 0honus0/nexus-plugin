//! Only endpoint metadata and credential references leave the catalog.
use crate::{
    model::{Connection, Kind, Route},
    storage::Database,
    BAD,
};
use nexus_plugin::{Host, Problem};
use serde::Deserialize;
use serde_json::{json, Value};

const CHANGED: Problem = Problem(409, "CONNECTIONS_TARGET_CHANGED");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Trust {
    id: String,
    hops: Vec<Check>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    id: String,
    revision: i64,
    previous: Option<String>,
    expected: String,
    remember: bool,
}

impl Database {
    fn path(&self, index: usize) -> Result<Vec<&Connection>, Problem> {
        let target = &self.catalog.connections[index];
        if target.profile.kind != Kind::Ssh {
            return Err(Problem(409, "CONNECTIONS_SSH_ROUTE_UNSUPPORTED"));
        }
        if !self.valid_jumps(target) {
            return Err(Problem(409, "CONNECTIONS_JUMP_INVALID"));
        }
        let mut path = Vec::new();
        for id in target.profile.jumps() {
            path.push(&self.catalog.connections[self.find(id)?]);
        }
        path.push(target);
        Ok(path)
    }

    pub fn route(&self, index: usize) -> Result<Value, Problem> {
        let path = self.path(index)?;
        let mut hops = Vec::new();
        for (i, c) in path.iter().enumerate() {
            let p = &c.profile;
            let target = i + 1 == path.len();
            let pins = if target {
                &self.target_pins
            } else {
                &self.jump_pins
            };
            let mut hop = json!({"id":c.id,"revision":c.updated_at,"host":p.host,"port":p.port,
                "credentialId":p.credential_id,"pin":pins.get(&c.id)});
            if target {
                hop["name"] = json!(p.name);
                hop["username"] = json!(p.username);
                if let Some(Route::Proxy {
                    protocol,
                    host,
                    port,
                    credential_id,
                }) = &p.route
                {
                    hop["proxy"] = json!({"protocol":protocol,"host":host,"port":port,"credentialId":credential_id});
                }
            }
            hops.push(hop)
        }
        Ok(json!({"hops":hops}))
    }

    // Compare and merge in one catalog turn. Never overwrite unrelated edits.
    pub fn trust(&mut self, host: &dyn Host, index: usize, input: Value) -> Result<(), Problem> {
        let trust: Trust = serde_json::from_value(input).map_err(|_| BAD)?;
        let path = self.path(index)?;
        if trust.id != self.catalog.connections[index].id || path.len() != trust.hops.len() {
            return Err(CHANGED);
        }
        for (i, (c, check)) in path.iter().zip(&trust.hops).enumerate() {
            let pins = if i + 1 == path.len() {
                &self.target_pins
            } else {
                &self.jump_pins
            };
            let pin = pins.get(&c.id);
            if c.id != check.id
                || c.updated_at != check.revision
                || (pin != check.previous.as_ref() && pin != Some(&check.expected))
            {
                return Err(CHANGED);
            }
            if check.remember
                && !check.expected.strip_prefix("SHA256:").is_some_and(|s| {
                    s.len() == 43
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/'))
                })
            {
                return Err(BAD);
            }
        }
        let mut changed = false;
        for (i, check) in trust.hops.iter().enumerate().filter(|(_, v)| v.remember) {
            let pins = if i + 1 == trust.hops.len() {
                &mut self.target_pins
            } else {
                &mut self.jump_pins
            };
            if pins.get(&check.id) != Some(&check.expected) {
                pins.insert(check.id.clone(), check.expected.clone());
                changed = true;
            }
        }
        if changed {
            self.store(host)?;
        }
        Ok(())
    }
}
