//! The host serializes writes but commits only one key at a time. Publish
//! settings and image together by switching a single index after staging.
use super::{appearance, catalog, only, Reply, STORAGE};
use crate::streams;
use nexus_document_client::{publish_index, Document as Blob};
use nexus_plugin::{Host, Problem};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

// Fifty 256 KiB HTML presets can grow sixfold when JSON escaped.
const MAX_DOCUMENT: usize = 80 << 20;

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

impl Document {
    pub(super) fn load(host: &dyn Host, name: &'static str) -> Result<Self, Problem> {
        let raw = host.storage().get(name).map_err(|_| STORAGE)?;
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
        if !(1..=MAX_DOCUMENT).contains(&index.document.size())
            || index.image.size() > appearance::IMAGE_LIMIT
        {
            return Err(STORAGE);
        }
        let mut value: Value =
            serde_json::from_slice(&index.document.read_bytes(host, name).map_err(|_| STORAGE)?)
                .map_err(|_| STORAGE)?;
        let valid = if name == "catalog" {
            index.image.size() == 0
                && only(&value, &["commands", "themes", "preferences"])
                && catalog::valid_preferences(&mut value["preferences"])
                && catalog::valid_items("commands", &mut value["commands"])
                && catalog::valid_items("themes", &mut value["themes"])
        } else {
            appearance::valid_snapshot(&value, index.image.size())
                && catalog::valid_items("presets", &mut value["presets"])
        };
        if !valid {
            return Err(STORAGE);
        }
        Ok(Self { name, index, value })
    }

    pub(super) fn image(&self, host: &dyn Host) -> Result<Vec<u8>, Problem> {
        self.index
            .image
            .read_bytes(host, "background")
            .map_err(|_| STORAGE)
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
        next.document = self
            .index
            .document
            .stage_bytes(host, self.name, body)
            .map_err(|_| STORAGE)?;
        if let Some(data) = image {
            next.image = self
                .index
                .image
                .stage_bytes(host, "background", data)
                .map_err(|_| STORAGE)
                .inspect_err(|_| next.document.discard(host, self.name))?;
        }
        let previous = if self.index.document.size() == 0 {
            Value::Null
        } else {
            json!(self.index)
        };
        let published =
            publish_index(host, self.name, &previous, &json!(next)).map_err(|_| STORAGE)?;
        let unused = if published { self.index } else { next };
        unused.document.discard(host, self.name);
        // Settings-only saves keep referring to the same background on either
        // outcome. Never retire that generation unless an image was staged.
        if image.is_some() {
            unused.image.discard(host, "background");
        }
        if published {
            Ok(())
        } else {
            Err(STORAGE)
        }
    }
}
