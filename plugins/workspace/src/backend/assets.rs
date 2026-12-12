//! Presentation state is stored separately from live SSH sessions.
mod appearance;
mod catalog;
mod layout;
mod storage;

use nexus_plugin::{Host, Problem, Request, NOT_FOUND};
use serde_json::{json, Value};
use storage::Document;
use uuid::{Uuid, Variant};

pub(crate) use layout::valid_scales;

use crate::Reply;

const BAD: Problem = Problem(400, "WORKSPACE_INVALID_REQUEST");
const CONFLICT: Problem = Problem(409, "WORKSPACE_CONFLICT");
const STORAGE: Problem = Problem(500, "WORKSPACE_STORAGE_FAILED");
const MISSING: Problem = Problem(404, "WORKSPACE_BACKGROUND_NOT_FOUND");
const MAX_VERSION: u64 = (1 << 53) - 1;
const MAX_PRESETS: usize = 50;

fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|obj| obj.keys().all(|k| keys.contains(&k.as_str())))
}

fn empty(value: &Value) -> bool {
    value.is_null() || value.as_object().is_some_and(|obj| obj.is_empty())
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && Uuid::try_parse(id).is_ok_and(|v| {
            v.is_nil()
                || v.is_max()
                || (v.get_variant() == Variant::RFC4122 && (1..=8).contains(&v.get_version_num()))
        })
}

fn text(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| (min..=max).contains(&s.encode_utf16().count()))
}

fn trim(value: &mut Value, max: usize) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.encode_utf16().count() > max {
        return false;
    }
    if trimmed.len() != s.len() {
        *value = Value::String(trimmed.to_owned());
    }
    true
}

fn range(value: &Value, min: f64, max: f64) -> bool {
    value.as_f64().is_some_and(|n| (min..=max).contains(&n))
}

fn version(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && (0.0..=MAX_VERSION as f64).contains(&n)).then_some(n as u64)
}

fn parse_version(input: Option<&String>) -> Result<u64, Problem> {
    let raw = input.ok_or(BAD)?;
    let n = raw.parse::<u64>().map_err(|_| BAD)?;
    if n > MAX_VERSION || n.to_string() != *raw {
        return Err(BAD);
    }
    Ok(n)
}

fn delete_version(req: &Request) -> Result<u64, Problem> {
    if req.query.len() != 1 {
        return Err(BAD);
    }
    parse_version(req.query.get("version"))
}

fn check_version(item: &Value, expected: u64) -> Result<(), Problem> {
    if version(&item["version"]) == Some(expected) {
        Ok(())
    } else {
        Err(CONFLICT)
    }
}

fn bump(value: &mut Value) -> Result<(), Problem> {
    let next = version(value)
        .filter(|n| *n < MAX_VERSION)
        .ok_or(CONFLICT)?
        + 1;
    *value = json!(next);
    Ok(())
}

fn payload(body: &mut Value) -> Result<(u64, Value), Problem> {
    if !only(body, &["version", "value"]) || !body["value"].is_object() {
        return Err(BAD);
    }
    Ok((version(&body["version"]).ok_or(BAD)?, body["value"].take()))
}

pub(crate) fn http(host: &dyn Host, mut req: Request) -> Reply {
    let path = req.path.clone();
    let parts: Vec<_> = path
        .strip_prefix('/')
        .ok_or(NOT_FOUND)?
        .split('/')
        .collect();
    let name = match parts.first().copied() {
        Some("catalog") => "catalog",
        Some("appearance") => "appearance",
        Some("layouts") => return layout::http(host, req),
        _ => return Err(NOT_FOUND),
    };
    if ((req.method != "PUT" || req.path != "/appearance/image")
        && (!req.upload.is_empty() || !req.data.is_empty()))
        || (req.method != "DELETE" && !req.query.is_empty())
        || (matches!(req.method.as_str(), "DELETE" | "GET") && !empty(&req.body))
    {
        return Err(BAD);
    }
    let mut doc = Document::load(host, name)?;
    match (req.method.as_str(), parts.as_slice()) {
        ("GET", [_]) => doc.snapshot(host),
        ("PUT", ["catalog", "preferences"]) => {
            if !catalog::valid_preferences(&mut req.body) {
                return Err(BAD);
            }
            check_version(
                &doc.value["preferences"],
                version(&req.body["version"]).ok_or(BAD)?,
            )?;
            bump(&mut req.body["version"])?;
            doc.value["preferences"] = req.body;
            doc.save(host, 200, None)
        }
        (_, ["catalog", kind @ ("commands" | "themes"), tail @ ..])
        | (_, ["appearance", kind @ "presets", tail @ ..]) => doc.edit(host, req, kind, tail),
        (_, ["appearance", ..]) => doc.appearance(host, req),
        _ => Err(NOT_FOUND),
    }
}

impl Document {
    // Commands, themes and custom backgrounds have independent revisions.
    // Removing a selected item also changes the preferences in the same save.
    fn edit(mut self, host: &dyn Host, mut req: Request, kind: &str, tail: &[&str]) -> Reply {
        let items = self.value[kind].as_array_mut().ok_or(STORAGE)?;
        let index = if let Some(id) = tail.first() {
            if !valid_id(id) {
                return Err(BAD);
            }
            items.iter().position(|v| v["id"] == *id)
        } else {
            None
        };
        match (req.method.as_str(), tail) {
            ("POST", [_, "use"]) if kind == "commands" => {
                if !empty(&req.body) {
                    return Err(BAD);
                }
                let Some(i) = index else {
                    return self.snapshot(host);
                };
                bump(&mut items[i]["usageCount"])?;
                items[i]["lastUsedAt"] = json!(crate::now_ms());
            }
            ("DELETE", [id]) => {
                let expected = delete_version(&req)?;
                if expected == 0 && kind != "presets" {
                    return Err(BAD);
                }
                let i = index.ok_or(CONFLICT)?;
                check_version(&items[i], expected)?;
                items.remove(i);
                if kind == "themes" && self.value["preferences"]["theme"] == *id {
                    self.value["preferences"]["theme"] = Value::Null;
                    bump(&mut self.value["preferences"]["version"])?;
                } else if kind == "presets" && self.value["settings"]["preset"] == *id {
                    self.value["settings"]["preset"] = Value::Null;
                    bump(&mut self.value["version"])?;
                }
            }
            ("POST", []) | ("PUT", [_]) => {
                let (expected, mut input) = payload(&mut req.body)?;
                if !catalog::valid_item(kind, &mut input, false) {
                    return Err(BAD);
                }
                if tail.is_empty() {
                    if expected != 0 {
                        return Err(CONFLICT);
                    }
                    if kind == "presets" && items.len() >= MAX_PRESETS {
                        return Err(Problem(409, "WORKSPACE_BACKGROUND_LIMIT"));
                    }
                    input["id"] = json!(host.uuid().map_err(|_| STORAGE)?);
                    input["version"] = json!(1);
                    if kind == "commands" {
                        input["usageCount"] = json!(0);
                        input["lastUsedAt"] = Value::Null;
                    }
                    items.push(input);
                    if kind == "presets" {
                        items.sort_unstable_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
                    }
                    return self.save(host, 201, None);
                }
                let i = index.ok_or(if kind == "presets" { MISSING } else { CONFLICT })?;
                let previous = &mut items[i];
                check_version(previous, expected)?;
                bump(&mut previous["version"])?;
                let Value::Object(fields) = input else {
                    return Err(BAD);
                };
                previous.as_object_mut().ok_or(STORAGE)?.extend(fields);
            }
            _ => return Err(NOT_FOUND),
        }
        self.save(host, 200, None)
    }
}

#[cfg(test)]
mod tests;
