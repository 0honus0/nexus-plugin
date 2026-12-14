//! Publish an index with an optional atomic secret mutation. Keep the active slot until the index
//! points at a complete replacement, even if a callback loses its response.
pub mod streams;
#[cfg(test)]
mod tests;
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::INTERNAL as FAILED;
use nexus_plugin::{Host, Problem};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ops::Range;

const BLOCK: usize = 512 * 1024;

#[derive(Copy, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Document {
    slot: bool,
    size: usize,
}

/// A single private record published atomically with a document index.
/// None deletes the record. The document must not serialize the secret.
#[derive(Serialize)]
pub struct SecretChange {
    pub id: String,
    pub value: Option<String>,
}

/// Publish a staged index. Return false only if its previous value (null on
/// first write) is confirmed. On error neither generation may be discarded.
pub fn publish_index(
    host: &dyn Host,
    name: &str,
    previous: &Value,
    next: &Value,
) -> Result<bool, Problem> {
    publish(host, name, previous, next, None)
}

fn publish(
    host: &dyn Host,
    name: &str,
    previous: &Value,
    next: &Value,
    secret: Option<SecretChange>,
) -> Result<bool, Problem> {
    let stored = match secret {
        None => host.set(name, next),
        Some(change) => host
            .invoke(
                c"storage.commit",
                json!({"key":name,"value":next,"secret":change}),
            )
            .map(|_| ()),
    };
    if stored.is_ok() {
        return Ok(true);
    }
    let current = host.get(name).map_err(|_| FAILED)?;
    if current == *next {
        Ok(true)
    } else if current == *previous {
        Ok(false)
    } else {
        Err(FAILED)
    }
}

impl Document {
    pub fn size(self) -> usize {
        self.size
    }

    fn key(self, name: &str, index: usize) -> String {
        format!("{name}.{}.{index}", self.slot)
    }

    fn delete(self, host: &dyn Host, name: &str, blocks: Range<usize>) -> Result<(), Problem> {
        // Even if a delete succeeded but its reply was lost, stopping at the
        // first error leaves a contiguous prefix discoverable on the next save.
        for i in blocks.rev() {
            host.invoke(c"storage.delete", json!({"key":self.key(name,i)}))
                .map_err(|_| FAILED)?;
        }
        Ok(())
    }

    fn truncate_inactive(self, host: &dyn Host, name: &str, keep: usize) -> Result<(), Problem> {
        // Discover the entire tail before removing anything. A failed read
        // cannot establish the end of a generation.
        let mut end = keep;
        loop {
            match host.get(&self.key(name, end)).map_err(|_| FAILED)? {
                Value::Null => return self.delete(host, name, keep..end),
                Value::String(_) => end = end.checked_add(1).ok_or(FAILED)?,
                _ => return Err(FAILED),
            }
        }
    }

    pub fn load<T: serde::de::DeserializeOwned + Default>(
        host: &dyn Host,
        name: &str,
    ) -> Result<(T, Self), Problem> {
        let mut value = host.get(name).map_err(|_| FAILED)?;
        if value.is_null() {
            return Ok((T::default(), Self::default()));
        }
        if value.as_object().is_none_or(|index| index.len() != 1) {
            return Err(FAILED);
        }
        let doc: Self = serde_json::from_value(value.get_mut("document").ok_or(FAILED)?.take())
            .map_err(|_| FAILED)?;
        if doc.size == 0 {
            return Err(FAILED);
        }
        let bytes = doc.read_bytes(host, name)?;
        Ok((serde_json::from_slice(&bytes).map_err(|_| FAILED)?, doc))
    }

    pub fn write(
        self,
        host: &dyn Host,
        name: &str,
        value: &impl Serialize,
    ) -> Result<Self, Problem> {
        self.write_with_secret(host, name, value, None)
    }

    /// A lost reply is resolved by the same index read as ordinary writes.
    /// The slot always changes, including for equal-length documents.
    pub fn write_with_secret(
        self,
        host: &dyn Host,
        name: &str,
        value: &impl Serialize,
        secret: Option<SecretChange>,
    ) -> Result<Self, Problem> {
        let bytes = serde_json::to_vec(value).map_err(|_| FAILED)?;
        let next = self.stage_bytes(host, name, &bytes)?;
        let previous = if self.size == 0 {
            Value::Null
        } else {
            json!({"document":self})
        };
        if !publish(host, name, &previous, &json!({"document":next}), secret)? {
            next.discard(host, name);
            return Err(FAILED);
        }
        self.discard(host, name);
        Ok(next)
    }

    /// Read the indexed bytes. An absent optional asset has size zero.
    pub fn read_bytes(self, host: &dyn Host, name: &str) -> Result<Vec<u8>, Problem> {
        let mut bytes = Vec::new();
        for i in 0..self.size.div_ceil(BLOCK) {
            let value = host.get(&self.key(name, i)).map_err(|_| FAILED)?;
            let chunk = value.as_str().ok_or(FAILED)?;
            let size = (self.size - bytes.len()).min(BLOCK);
            if chunk.len() != size.div_ceil(3) * 4 {
                return Err(FAILED);
            }
            let decoded = STANDARD.decode(chunk).map_err(|_| FAILED)?;
            if decoded.len() != size {
                return Err(FAILED);
            }
            bytes.try_reserve(size).map_err(|_| FAILED)?;
            bytes.extend_from_slice(&decoded);
        }
        Ok(bytes)
    }

    /// Prepare a replacement without changing any index. A caller staging
    /// several assets must publish them together before retiring the originals.
    pub fn stage_bytes(self, host: &dyn Host, name: &str, bytes: &[u8]) -> Result<Self, Problem> {
        let next = Self {
            slot: !self.slot,
            size: bytes.len(),
        };
        let count = next.size.div_ceil(BLOCK);
        next.truncate_inactive(host, name, count)?;
        for (i, chunk) in bytes.chunks(BLOCK).enumerate() {
            if host
                .set(&next.key(name, i), &Value::String(STANDARD.encode(chunk)))
                .is_err()
            {
                // A previous interrupted cleanup may have left untouched
                // blocks beyond i. Deleting only the new prefix creates a hole.
                next.truncate_inactive(host, name, 0)?;
                return Err(FAILED);
            }
        }
        Ok(next)
    }

    /// Only discard a complete generation known to be unreferenced. Cleanup
    /// cannot undo a confirmed commit. The next reuse retries any leftover tail.
    pub fn discard(self, host: &dyn Host, name: &str) {
        let _ = self.delete(host, name, 0..self.size.div_ceil(BLOCK));
    }
}
