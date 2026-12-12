//! The host serializes writes but commits only one key at a time. Publish
//! settings and image together by switching a single index after staging.
use super::{appearance, catalog, only, Reply, STORAGE};
use crate::streams;
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::{Host, Problem};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

const BLOCK: usize = 512 << 10;
// Fifty 256 KiB HTML presets can grow sixfold when JSON escaped.
const MAX_DOCUMENT: usize = 80 << 20;

#[derive(Default, Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Blob {
    slot: bool,
    size: usize,
}

#[derive(Default, Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Index {
    document: Blob,
    image: Blob,
}

pub(super) struct Document {
    name: &'static str,
    index: Index,
    pub(super) value: Value,
}

impl Blob {
    fn key(self, name: &str, i: usize) -> String {
        format!("{name}.{}.{i}", self.slot)
    }

    fn read(self, host: &dyn Host, name: &str) -> Result<Vec<u8>, Problem> {
        let mut bytes = Vec::new();
        for i in 0..self.size.div_ceil(BLOCK) {
            let raw = host.get(&self.key(name, i)).map_err(|_| STORAGE)?;
            let encoded = raw.as_str().ok_or(STORAGE)?;
            let expected = BLOCK.min(self.size - bytes.len());
            if encoded.len() != expected.div_ceil(3) * 4 {
                return Err(STORAGE);
            }
            let part = STANDARD.decode(encoded).map_err(|_| STORAGE)?;
            if part.len() != expected {
                return Err(STORAGE);
            }
            bytes.try_reserve(expected).map_err(|_| STORAGE)?;
            bytes.extend_from_slice(&part);
        }
        Ok(bytes)
    }

    fn delete(self, host: &dyn Host, name: &str) {
        for i in 0..self.size.div_ceil(BLOCK) {
            let _ = host.invoke(c"storage.delete", json!({"key":self.key(name,i)}));
        }
    }

    fn stage(self, host: &dyn Host, name: &str, data: &[u8]) -> Result<Self, Problem> {
        let mut next = Self {
            slot: !self.slot,
            size: 0,
        };
        for (i, chunk) in data.chunks(BLOCK).enumerate() {
            next.size += chunk.len();
            if host
                .set(&next.key(name, i), &Value::String(STANDARD.encode(chunk)))
                .is_err()
            {
                next.delete(host, name);
                return Err(STORAGE);
            }
        }
        Ok(next)
    }
}

impl Document {
    pub(super) fn load(host: &dyn Host, name: &'static str) -> Result<Self, Problem> {
        let raw = host.get(name).map_err(|_| STORAGE)?;
        if raw.is_null() {
            let value = if name == "catalog" {
                catalog::initial()
            } else {
                appearance::initial()
            };
            return Ok(Self {
                name,
                index: Index::default(),
                value,
            });
        }
        let index: Index = serde_json::from_value(raw).map_err(|_| STORAGE)?;
        if !(1..=MAX_DOCUMENT).contains(&index.document.size)
            || index.image.size > appearance::IMAGE_LIMIT
        {
            return Err(STORAGE);
        }
        let mut value: Value =
            serde_json::from_slice(&index.document.read(host, name)?).map_err(|_| STORAGE)?;
        let valid = if name == "catalog" {
            index.image.size == 0
                && only(&value, &["commands", "themes", "preferences"])
                && catalog::valid_preferences(&mut value["preferences"])
                && catalog::valid_items("commands", &mut value["commands"])
                && catalog::valid_items("themes", &mut value["themes"])
        } else {
            appearance::valid_snapshot(&value, index.image.size)
                && catalog::valid_items("presets", &mut value["presets"])
        };
        if !valid {
            return Err(STORAGE);
        }
        Ok(Self { name, index, value })
    }

    pub(super) fn image(&self, host: &dyn Host) -> Result<Vec<u8>, Problem> {
        self.index.image.read(host, "background")
    }

    pub(super) fn snapshot(self, host: &dyn Host) -> Reply {
        self.respond(host, 200, false, None)
    }

    // None keeps the image, Some([]) removes it.
    pub(super) fn save(self, host: &dyn Host, status: u16, image: Option<&[u8]>) -> Reply {
        self.respond(host, status, true, image)
    }

    fn respond(mut self, host: &dyn Host, status: u16, save: bool, image: Option<&[u8]>) -> Reply {
        let bytes = serde_json::to_vec(&self.value).map_err(|_| STORAGE)?;
        if bytes.len() > MAX_DOCUMENT {
            return Err(Problem(413, "WORKSPACE_INVALID_REQUEST"));
        }
        // Reserve the response stream before changing storage. The same
        // immutable bytes back the download and the staged document.
        let bytes = Arc::new(bytes);
        let response = if bytes.len() > (1 << 20) {
            self.value = Value::Null;
            streams::start(
                host,
                status,
                json!({"content-type":"application/json","cache-control":"no-store"}),
                [Arc::clone(&bytes)].into(),
                0,
            )?
        } else {
            let mut response = json!({"status":status});
            response["body"] = self.value.take();
            response
        };
        if save {
            if let Err(error) = self.commit(host, &bytes, image) {
                if let Some(id) = response["stream"].as_str() {
                    streams::cancel(id);
                }
                return Err(error);
            }
        }
        Ok(response)
    }

    fn commit(&self, host: &dyn Host, body: &[u8], image: Option<&[u8]>) -> Result<(), Problem> {
        let mut next = self.index;
        next.document = self.index.document.stage(host, self.name, body)?;
        if let Some(data) = image {
            next.image = self
                .index
                .image
                .stage(host, "background", data)
                .inspect_err(|_| next.document.delete(host, self.name))?;
        }
        let value = json!(next);
        if host.set(self.name, &value).is_err()
            && host.get(self.name).map_err(|_| STORAGE)? != value
        {
            // A lost acknowledgement can mean the new index is live. Do not
            // discard either slot unless the active generation is confirmed.
            return Err(STORAGE);
        }
        self.index.document.delete(host, self.name);
        if image.is_some() {
            self.index.image.delete(host, "background");
        }
        Ok(())
    }
}
