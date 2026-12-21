use super::{empty, only, range, text, Reply};
use nexus_plugin::{Host, Request, INVALID, NOT_FOUND};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) fn http(host: &dyn Host, mut req: Request) -> Reply {
    let profile = req.path.strip_prefix("/layouts/").ok_or(NOT_FOUND)?;
    if profile.is_empty() || profile.contains('/') || !matches!(req.method.as_str(), "GET" | "PUT")
    {
        return Err(NOT_FOUND);
    }
    if !matches!(profile, "compact" | "wide") || !req.query.is_empty() || !req.upload.is_empty() {
        return Err(INVALID);
    }
    let key = format!("layouts.{profile}");
    if req.method == "GET" {
        if !empty(&req.body) {
            return Err(INVALID);
        }
        let mut layout = host.storage().get(&key).map_err(|_| crate::FAILED)?;
        if !layout.is_null() && !valid_layout(&mut layout) {
            return Err(crate::FAILED);
        }
        return Ok(json!({"status":200,"body":{"layout":layout}}));
    }
    if !valid_layout(&mut req.body) {
        return Err(INVALID);
    }
    host.storage()
        .set(&key, &req.body)
        .map_err(|_| crate::FAILED)?;
    Ok(json!({"status":204}))
}

// Dockview also serializes temporary windows, session ids and panel parameters.
// Only the presentation fields in WorkspaceLayoutSchema may reach storage.
fn retain(v: &mut Value, keys: &[&str]) -> bool {
    let Some(obj) = v.as_object_mut() else {
        return false;
    };
    obj.retain(|k, _| keys.contains(&k.as_str()));
    true
}

fn pane(id: &str) -> bool {
    matches!(id, "terminal" | "files" | "commands" | "status")
}

pub(crate) fn valid_scales(raw: &mut Value) -> bool {
    retain(raw, &["terminal", "status", "files"])
        && raw.as_object().is_some_and(|obj| {
            obj.iter().all(|(key, v)| {
                if key == "terminal" {
                    range(v, 8., 40.)
                } else {
                    range(v, 0.65, 1.6)
                }
            })
        })
}

// The optional panel owns action names. Only check the shape of the saved IDs.
fn valid_tool_ids(ids: &Value) -> bool {
    let mut seen = HashSet::new();
    ids.as_array().is_some_and(|items| {
        items.len() <= 64
            && items.iter().all(|item| {
                item.as_str().is_some_and(|id| {
                    (1..=64).contains(&id.len())
                        && id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                        && seen.insert(id)
                })
            })
    })
}

fn valid_layout(layout: &mut Value) -> bool {
    if layout["version"].as_f64() != Some(4.) || !layout["locked"].is_boolean() {
        return false;
    }
    retain(
        layout,
        &[
            "version",
            "tools",
            "scales",
            "locked",
            "dock",
            "fileToolbar",
        ],
    );
    if let Some(toolbar) = layout.get("fileToolbar") {
        if !only(toolbar, &["order", "hidden"])
            || !valid_tool_ids(&toolbar["order"])
            || !valid_tool_ids(&toolbar["hidden"])
        {
            return false;
        }
    }
    if let Some(tools) = layout.get("tools") {
        if !tools.as_object().is_some_and(|map| {
            map.iter().all(|(k, v)| {
                v.is_boolean() && (pane(k) || matches!(k.as_str(), "themes" | "keyboard"))
            })
        }) {
            return false;
        }
    }
    if layout.get_mut("scales").is_some_and(|s| !valid_scales(s)) {
        return false;
    }
    let dock = &mut layout["dock"];
    if !retain(dock, &["grid", "panels", "activeGroup"]) {
        return false;
    }
    let grid = &mut dock["grid"];
    if !retain(grid, &["root", "width", "height", "orientation"])
        || !range(&grid["width"], 0., f64::MAX)
        || !range(&grid["height"], 0., f64::MAX)
        || !matches!(
            grid["orientation"].as_str(),
            Some("HORIZONTAL" | "VERTICAL")
        )
    {
        return false;
    }
    let Some(panels) = dock["panels"].as_object_mut() else {
        return false;
    };
    let mut tree = Tree::default();
    for (key, panel) in panels {
        if !pane(key) || panel["id"] != key.as_str() || panel["contentComponent"] != key.as_str() {
            return false;
        }
        retain(panel, &["id", "contentComponent"]);
        tree.unused.insert(key.clone());
    }
    tree.visit(&dock["grid"]["root"], 0)
        && tree.unused.is_empty()
        && dock.get("activeGroup").is_none_or(|v| {
            v.as_str()
                .is_some_and(|id| id.is_empty() || tree.groups.contains(id))
        })
}

#[derive(Default)]
struct Tree<'a> {
    unused: HashSet<String>,
    groups: HashSet<&'a str>,
}

impl<'a> Tree<'a> {
    fn visit(&mut self, node: &'a Value, depth: u8) -> bool {
        if depth > 8
            || !only(node, &["type", "data", "size", "visible"])
            || node.get("size").is_some_and(|v| !range(v, 0., f64::MAX))
            || node.get("visible").is_some_and(|v| !v.is_boolean())
        {
            return false;
        }
        let data = &node["data"];
        match node["type"].as_str() {
            Some("branch") => data.as_array().is_some_and(|children| {
                children.len() <= 4 && children.iter().all(|child| self.visit(child, depth + 1))
            }),
            Some("leaf") => self.group(data),
            _ => false,
        }
    }

    fn group(&mut self, group: &'a Value) -> bool {
        let (Some(id), Some(views)) = (group["id"].as_str(), group["views"].as_array()) else {
            return false;
        };
        only(group, &["id", "views", "activeView", "hideHeader"])
            && text(&group["id"], 1, 100)
            && self.groups.insert(id)
            && group.get("hideHeader").is_none_or(Value::is_boolean)
            && views.len() <= 4
            && views
                .iter()
                .all(|v| v.as_str().is_some_and(|key| self.unused.remove(key)))
            && group.get("activeView").is_none_or(|v| views.contains(v))
    }
}
