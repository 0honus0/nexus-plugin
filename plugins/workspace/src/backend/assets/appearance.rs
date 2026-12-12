use super::{
    bump, check_version, delete_version, empty, only, parse_version, payload, range, text,
    valid_id, version, Document, Reply, BAD, MISSING, STORAGE,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::{Host, Problem, Request, NOT_FOUND};
use serde_json::{json, Value};

pub(super) const IMAGE_LIMIT: usize = 5 << 20;
const IMAGE_INVALID: &str = "WORKSPACE_BACKGROUND_IMAGE_INVALID";

const BUILTINS: &[&str] = &[
    "preset:matrix",
    "preset:hexagons",
    "preset:lightParticles",
    "preset:circuits",
    "preset:stardustRing",
    "preset:softCircles",
    "preset:particleNetwork",
    "preset:lightDots",
    "preset:bubbles",
    "preset:gradient",
    "preset:twinklingStars",
    "preset:centerGlow",
    "preset:geometry",
    "preset:technology",
    "preset:origami",
    "preset:glass",
    "preset:darkGrid",
    "preset:ribbons",
    "preset:lavaLamp",
    "preset:neonCubes",
];

pub(super) fn initial() -> Value {
    json!({"version":0,"image":null,"presets":[],"settings":{
        "enabled":false,"animation":true,"overlay":0.35,"fit":"cover","preset":null
    }})
}

fn valid_settings(value: &Value) -> bool {
    only(value, &["animation", "enabled", "fit", "overlay", "preset"])
        && value["animation"].is_boolean()
        && value["enabled"].is_boolean()
        && matches!(value["fit"].as_str(), Some("cover" | "contain"))
        && range(&value["overlay"], 0., 1.)
        && value
            .get("preset")
            .is_some_and(|v| v.is_null() || text(v, 1, 120))
}

pub(super) fn valid_snapshot(v: &Value, size: usize) -> bool {
    if !only(v, &["version", "image", "presets", "settings"])
        || version(&v["version"]).is_none()
        || !valid_settings(&v["settings"])
    {
        return false;
    }
    if size == 0 {
        return v.get("image").is_some_and(Value::is_null);
    }
    let info = &v["image"];
    only(info, &["id", "bytes", "mime"])
        && info["id"].as_str().is_some_and(valid_id)
        && info["bytes"] == size
        && matches!(
            info["mime"].as_str(),
            Some("image/png" | "image/jpeg" | "image/gif" | "image/webp")
        )
}

// The browser decodes these formats. Never serve a caller-supplied MIME type.
pub(super) fn image_type(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if data.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if data.len() >= 14 && data.starts_with(b"RIFF") && &data[8..14] == b"WEBPVP" {
        Some("image/webp")
    } else {
        None
    }
}

fn read_image(host: &dyn Host, req: &Request) -> Result<Vec<u8>, Problem> {
    if !empty(&req.body) || (!req.data.is_empty() && !req.upload.is_empty()) {
        return Err(BAD);
    }
    let mut data = STANDARD.decode(&req.data).map_err(|_| BAD)?;
    if data.len() > IMAGE_LIMIT {
        return Err(Problem(413, IMAGE_INVALID));
    }
    if !req.upload.is_empty() {
        loop {
            let chunk = host
                .invoke(c"upload.read", json!({"id":req.upload}))
                .map_err(|_| BAD)?;
            let done = chunk["done"].as_bool().ok_or(BAD)?;
            let part = STANDARD
                .decode(chunk["data"].as_str().ok_or(BAD)?)
                .map_err(|_| BAD)?;
            if part.is_empty() && !done {
                return Err(BAD);
            }
            if part.len() > IMAGE_LIMIT - data.len() {
                return Err(Problem(413, IMAGE_INVALID));
            }
            data.extend_from_slice(&part);
            if done {
                break;
            }
        }
    }
    Ok(data)
}

impl Document {
    pub(super) fn appearance(mut self, host: &dyn Host, mut req: Request) -> Reply {
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", path) => {
                let id = path
                    .strip_prefix("/appearance/image/")
                    .filter(|id| !id.contains('/'))
                    .ok_or(NOT_FOUND)?;
                if !valid_id(id) {
                    return Err(BAD);
                }
                if self.value["image"]["id"] != id {
                    return Err(MISSING);
                }
                let bytes = self.image(host)?;
                let mime = image_type(&bytes).ok_or(STORAGE)?;
                if self.value["image"]["mime"] != mime {
                    return Err(STORAGE);
                }
                crate::streams::reply(
                    host,
                    200,
                    json!({"content-type":mime,"content-length":bytes.len().to_string(),"cache-control":"no-store"}),
                    bytes,
                )
            }
            ("PUT", "/appearance/image") => {
                let expected = parse_version(req.headers.get("if-match"))?;
                check_version(&self.value, expected)?;
                let data = read_image(host, &req)?;
                let mime = image_type(&data).ok_or(Problem(400, IMAGE_INVALID))?;
                self.value["image"] =
                    json!({"id":host.uuid().map_err(|_|STORAGE)?,"mime":mime,"bytes":data.len()});
                self.value["settings"]["enabled"] = json!(true);
                bump(&mut self.value["version"])?;
                self.save(host, 200, Some(&data))
            }
            ("DELETE", "/appearance/image") => {
                check_version(&self.value, delete_version(&req)?)?;
                self.value["image"] = Value::Null;
                bump(&mut self.value["version"])?;
                self.save(host, 200, Some(&[]))
            }
            ("PATCH", "/appearance/settings") => {
                let (expected, patch) = payload(&mut req.body)?;
                let Value::Object(fields) = patch else {
                    return Err(BAD);
                };
                self.value["settings"]
                    .as_object_mut()
                    .ok_or(STORAGE)?
                    .extend(fields);
                let settings = &self.value["settings"];
                if !valid_settings(settings) {
                    return Err(BAD);
                }
                check_version(&self.value, expected)?;
                if let Some(id) = settings["preset"].as_str() {
                    if !BUILTINS.contains(&id)
                        && !self.value["presets"]
                            .as_array()
                            .ok_or(STORAGE)?
                            .iter()
                            .any(|p| p["id"] == id)
                    {
                        return Err(MISSING);
                    }
                }
                bump(&mut self.value["version"])?;
                self.save(host, 200, None)
            }
            _ => Err(NOT_FOUND),
        }
    }
}
