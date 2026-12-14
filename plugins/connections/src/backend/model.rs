use crate::BAD;
use nexus_plugin::Problem;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub fn valid_id(id: &str) -> bool {
    id.len() == 36
        && Uuid::try_parse(id).is_ok_and(|v| {
            (1..=8).contains(&v.get_version_num()) && v.get_variant() == uuid::Variant::RFC4122
        })
}

pub fn within(text: &str, limit: usize) -> bool {
    text.encode_utf16().count() <= limit
}

// Host and port are separate fields. Only an IPv6 literal may contain
// colons; a bracketed literal must not be followed by a second port.
fn host_only(host: &str) -> bool {
    if !host.contains([':', '[', ']']) {
        return true;
    }
    let ip = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    let ip = match ip.split_once('%') {
        Some((addr, zone)) if !zone.is_empty() && !zone.contains(['%', ':', '[', ']']) => addr,
        _ => ip,
    };
    ip.parse::<std::net::Ipv6Addr>().is_ok()
}

fn endpoint(host: &str, port: u16) -> bool {
    port > 0
        && !host.is_empty()
        && within(host, 253)
        && host_only(host)
        && !host
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "/\\?#@".contains(c))
}

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Ssh,
    Vnc,
    Rdp,
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Route {
    Direct {},
    Proxy {
        protocol: String,
        host: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        credential_id: Option<String>,
    },
    Jump {
        connection_ids: Vec<String>,
    },
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub host: String,
    pub port: u16,
    // The key is required even when its value is null.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub credential_id: Option<String>,
    pub username: String,
    pub domain: String,
    pub notes: String,
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<Route>,
}

impl Profile {
    pub fn parse(mut input: Value) -> Result<Self, Problem> {
        let fields = input.as_object_mut().ok_or(BAD)?;
        if fields.get("route").is_some_and(Value::is_null) {
            return Err(BAD);
        }
        // Defaults apply to submitted drafts only, never to stored records.
        fields.entry("credentialId").or_insert(Value::Null);
        for key in ["username", "domain", "notes"] {
            fields
                .entry(key)
                .or_insert_with(|| Value::String(String::new()));
        }
        fields
            .entry("tags")
            .or_insert_with(|| Value::Array(Vec::new()));
        let mut p: Self = serde_json::from_value(input).map_err(|_| BAD)?;
        for field in [&mut p.name, &mut p.host, &mut p.username, &mut p.domain] {
            *field = field.trim().to_owned();
        }
        // Desktop tests, TLS names and clients all consume the host separately from the port.
        if p.kind != Kind::Ssh && p.host.contains(['[', ']']) {
            let ip = p
                .host
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .ok_or(BAD)?;
            p.host = ip
                .parse::<std::net::Ipv6Addr>()
                .map_err(|_| BAD)?
                .to_string();
        }
        if p.name.is_empty()
            || !within(&p.name, 120)
            || !endpoint(&p.host, p.port)
            || p.credential_id.as_deref().is_some_and(|id| !valid_id(id))
            || !within(&p.username, 120)
            || !within(&p.domain, 120)
            || !within(&p.notes, 2000)
            || p.tags.len() > 20
            || (p.kind != Kind::Rdp && !p.domain.is_empty())
            || (p.kind == Kind::Vnc && !p.username.is_empty())
        {
            return Err(BAD);
        }
        for tag in &mut p.tags {
            *tag = tag.trim().to_owned();
            if tag.is_empty() || !within(tag, 40) {
                return Err(BAD);
            }
        }
        match &mut p.route {
            None | Some(Route::Direct {}) => p.route = None,
            Some(_) if p.kind != Kind::Ssh => return Err(BAD),
            Some(Route::Proxy {
                protocol,
                host,
                port,
                credential_id,
            }) => {
                *host = host.trim().to_owned();
                if !matches!(protocol.as_str(), "socks5" | "http-connect")
                    || !endpoint(host, *port)
                    || credential_id.as_deref().is_some_and(|id| !valid_id(id))
                {
                    return Err(BAD);
                }
            }
            Some(Route::Jump {
                connection_ids: ids,
            }) => {
                if !(1..=8).contains(&ids.len())
                    || ids
                        .iter()
                        .enumerate()
                        .any(|(i, id)| !valid_id(id) || ids[..i].contains(id))
                {
                    return Err(BAD);
                }
            }
        }
        Ok(p)
    }

    pub fn jumps(&self) -> &[String] {
        match &self.route {
            Some(Route::Jump { connection_ids }) => connection_ids,
            _ => &[],
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    #[serde(flatten)]
    pub profile: Profile,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Deserialize, Serialize)]
pub struct Tag {
    pub id: String,
    pub name: String,
    pub count: usize,
}
