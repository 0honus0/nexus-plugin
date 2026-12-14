//! Validate the browser JSON envelope before passing the response to WebAuthn.
use crate::{Object, INVALID};
use nexus_plugin::Problem;
use serde_json::Value;

pub fn valid_base64(s: &str) -> bool {
    (1..=32768).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

pub fn check(value: &Value, register: bool) -> Result<&str, Problem> {
    let obj = value.as_object().ok_or(INVALID)?;
    let id = value["id"]
        .as_str()
        .filter(|id| valid_base64(id))
        .ok_or(INVALID)?;
    if value["rawId"] != id
        || value["type"] != "public-key"
        || !value["clientExtensionResults"].is_object()
        || serde_json::to_vec(value).map_err(|_| INVALID)?.len() > 192 * 1024
    {
        return Err(INVALID);
    }
    match obj.get("authenticatorAttachment") {
        Some(Value::String(s))
            if obj.len() == 6 && matches!(s.as_str(), "platform" | "cross-platform") => {}
        None if obj.len() == 5 => (),
        _ => return Err(INVALID),
    }
    let fields = value["response"].as_object().ok_or(INVALID)?;
    let complete = if register {
        fields.contains_key("attestationObject")
    } else {
        fields.contains_key("authenticatorData") && fields.contains_key("signature")
    };
    if !complete || !fields.contains_key("clientDataJSON") {
        return Err(INVALID);
    }
    if !fields
        .iter()
        .all(|(field, v)| valid_field(register, field, v))
    {
        return Err(INVALID);
    }
    Ok(id)
}

fn valid_field(register: bool, field: &str, value: &Value) -> bool {
    match field {
        "transports" if register => value.as_array().is_some_and(|items| {
            items.len() <= 16
                && items.iter().all(|item| {
                    item.as_str()
                        .is_some_and(|s| s.encode_utf16().count() <= 32)
                })
        }),
        "publicKeyAlgorithm" if register => value.as_i64().is_some(),
        "clientDataJSON" | "authenticatorData" => value.as_str().is_some_and(valid_base64),
        "attestationObject" | "publicKey" if register => value.as_str().is_some_and(valid_base64),
        "signature" | "userHandle" if !register => value.as_str().is_some_and(valid_base64),
        _ => false,
    }
}

// The library consumes the nested response with the browser's outer ID.
pub fn response(input: &Value, id: &str) -> Value {
    let mut fields: Object = input["response"].as_object().cloned().unwrap_or_default();
    fields.insert("id".into(), Value::String(id.to_owned()));
    Value::Object(fields)
}
