//! The passkeys key contains the user's opaque handle and a standard-Base64
//! COSE public key. Only Info is projected into management responses.
use crate::{valid_name, Object, FAILED};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use nexus_plugin::{Host, Problem};
use passkey_auth::{CosePublicKey, CredentialId, PasskeyCredential};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    pub name: String,
    pub origin: String,
    created_at: i64,
}

#[derive(Deserialize, Serialize)]
pub struct Record {
    pub info: Info,
    handle: String,
    credential: Credential,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credential {
    id: String,
    public_key: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    transport: Vec<String>,
    flags: Flags,
    authenticator: Authenticator,
    #[serde(flatten)]
    details: Object,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Authenticator {
    #[serde(rename = "AAGUID")]
    aaguid: String,
    #[serde(default)]
    sign_count: u32,
    #[serde(default)]
    clone_warning: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    attachment: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Flags {
    user_present: bool,
    user_verified: bool,
    backup_eligible: bool,
    backup_state: bool,
}

pub fn load(host: &dyn Host) -> Result<Vec<Record>, Problem> {
    let value = host.get("passkeys").map_err(|_| FAILED)?;
    if value.is_null() {
        return Ok(vec![]);
    }
    let records: Vec<Record> = serde_json::from_value(value).map_err(|_| FAILED)?;
    for record in &records {
        let key = record.key()?;
        if record.handle()?.len() != 32
            || key.id.0.is_empty()
            || key.public_key_cose.0.is_empty()
            || key.id.to_b64url() != record.info.id
        {
            return Err(FAILED);
        }
    }
    Ok(records)
}

pub fn save(host: &dyn Host, records: &[Record]) -> Result<(), Problem> {
    let value = serde_json::to_value(records).map_err(|_| FAILED)?;
    host.set("passkeys", &value).map_err(|_| FAILED)
}

fn name(aaguid: [u8; 16]) -> String {
    // This local snapshot is a display hint only. Licensing is in NOTICE.
    static NAMES: LazyLock<BTreeMap<&'static str, &'static str>> =
        LazyLock::new(|| serde_json::from_str(include_str!("aaguids.json")).unwrap_or_default());
    NAMES
        .get(Uuid::from_bytes(aaguid).to_string().as_str())
        .map(|s| format!("{s} Passkey"))
        .filter(|s| valid_name(s))
        .unwrap_or_default()
}

impl Record {
    pub fn handle(&self) -> Result<Vec<u8>, Problem> {
        STANDARD.decode(&self.handle).map_err(|_| FAILED)
    }

    pub fn key(&self) -> Result<PasskeyCredential, Problem> {
        let c = &self.credential;
        let mut key = PasskeyCredential::new(
            CredentialId(STANDARD.decode(&c.id).map_err(|_| FAILED)?),
            CosePublicKey(STANDARD.decode(&c.public_key).map_err(|_| FAILED)?),
            c.authenticator.sign_count,
        );
        key.aaguid = STANDARD
            .decode(&c.authenticator.aaguid)
            .map_err(|_| FAILED)?
            .try_into()
            .map_err(|_| FAILED)?;
        key.transports = c.transport.clone();
        key.backup_eligible = Some(c.flags.backup_eligible);
        key.backup_state = Some(c.flags.backup_state);
        Ok(key)
    }

    pub fn update(&mut self, result: passkey_auth::AuthSuccess) -> Result<(), Problem> {
        if self.credential.authenticator.clone_warning {
            return Err(crate::DENIED);
        }
        self.credential.authenticator.sign_count = result.new_counter;
        self.credential.flags.backup_state = result.backup_state;
        Ok(())
    }

    pub fn register(
        origin: String,
        handle: &[u8],
        key: PasskeyCredential,
        input: &Value,
    ) -> Result<Self, Problem> {
        let info = Info {
            id: key.id.to_b64url(),
            name: name(key.aaguid),
            origin,
            created_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| FAILED)?
                .as_millis() as i64,
        };
        let mut attestation = Object::new();
        let response = &input["response"];
        for (wire, stored) in [
            ("attestationObject", "object"),
            ("clientDataJSON", "clientDataJSON"),
            ("authenticatorData", "authenticatorData"),
        ] {
            if let Some(value) = response[wire].as_str() {
                let raw = URL_SAFE_NO_PAD.decode(value).map_err(|_| crate::REJECTED)?;
                if wire == "clientDataJSON" {
                    attestation.insert(
                        "clientDataHash".into(),
                        Value::String(STANDARD.encode(Sha256::digest(&raw))),
                    );
                }
                attestation.insert(stored.into(), Value::String(STANDARD.encode(raw)));
            }
        }
        if let Some(alg) = response["publicKeyAlgorithm"].as_i64() {
            attestation.insert("publicKeyAlgorithm".into(), json!(alg));
        }
        let mut details = Object::new();
        details.insert("attestation".into(), Value::Object(attestation));
        if let Some(rk) = input["clientExtensionResults"]["credProps"]["rk"].as_bool() {
            details.insert("extensions".into(), json!({"rk":rk}));
        }
        let credential = Credential {
            id: STANDARD.encode(&key.id.0),
            public_key: STANDARD.encode(&key.public_key_cose.0),
            transport: key.transports,
            authenticator: Authenticator {
                aaguid: STANDARD.encode(key.aaguid),
                sign_count: key.counter,
                clone_warning: false,
                attachment: input["authenticatorAttachment"].as_str().map(str::to_owned),
            },
            flags: Flags {
                user_present: true,
                user_verified: true,
                backup_eligible: key.backup_eligible.ok_or(FAILED)?,
                backup_state: key.backup_state.ok_or(FAILED)?,
            },
            details,
        };
        Ok(Self {
            info,
            handle: STANDARD.encode(handle),
            credential,
        })
    }
}
