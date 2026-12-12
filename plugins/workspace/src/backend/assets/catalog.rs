use super::{only, range, text, trim, valid_id, version, MAX_PRESETS};
use serde_json::{json, Value};

const COLORS: &[&str] = &[
    "background",
    "foreground",
    "cursor",
    "cursorAccent",
    "selectionBackground",
    "selectionForeground",
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
];

pub(super) fn initial() -> Value {
    json!({"commands":[],"themes":[],"preferences":{
        "version":0,"theme":null,"localEcho":"auto","display":{
            "fontFamily":r#"Consolas, "Courier New", monospace, "Microsoft YaHei", "微软雅黑""#,
            "fontSizes":{"compact":14,"wide":14},
            "stroke":{"enabled":false,"width":0.5,"color":"#000000"},
            "shadow":{"enabled":false,"offsetX":0,"offsetY":1,"blur":2,"color":"#000000"}
        }
    }})
}

fn color(value: &Value, alpha: bool) -> bool {
    value.as_str().is_some_and(|s| {
        (s.len() == 7 || (alpha && s.len() == 9))
            && s.starts_with('#')
            && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    })
}

fn effect(v: &Value) -> bool {
    v["enabled"].is_boolean() && color(&v["color"], false)
}

pub(super) fn valid_preferences(prefs: &mut Value) -> bool {
    if !only(prefs, &["version", "theme", "localEcho", "display"])
        || version(&prefs["version"]).is_none()
        || !prefs
            .get("theme")
            .is_some_and(|v| v.is_null() || text(v, 1, 120))
        || !matches!(prefs["localEcho"].as_str(), Some("auto" | "on" | "off"))
    {
        return false;
    }
    let display = &mut prefs["display"];
    if !only(display, &["fontFamily", "fontSizes", "stroke", "shadow"])
        || !trim(&mut display["fontFamily"], 500)
    {
        return false;
    }
    let sizes = &display["fontSizes"];
    let stroke = &display["stroke"];
    let shadow = &display["shadow"];
    only(sizes, &["compact", "wide"])
        && ["compact", "wide"]
            .iter()
            .all(|key| matches!(version(&sizes[key]), Some(8..=40)))
        && only(stroke, &["enabled", "width", "color"])
        && effect(stroke)
        && range(&stroke["width"], 0., 2.)
        && only(shadow, &["enabled", "offsetX", "offsetY", "blur", "color"])
        && effect(shadow)
        && range(&shadow["offsetX"], -10., 10.)
        && range(&shadow["offsetY"], -10., 10.)
        && range(&shadow["blur"], 0., 20.)
}

fn command(input: &mut Value) -> bool {
    if !text(&input["command"], 1, 32000)
        || input["command"].as_str().is_some_and(|s| s.contains('\0'))
    {
        return false;
    }
    let Some(tags) = input["tags"].as_array_mut() else {
        return false;
    };
    if tags.len() > 20 || !tags.iter_mut().all(|tag| trim(tag, 40)) {
        return false;
    }
    let mut unique = Vec::with_capacity(tags.len());
    for tag in tags.drain(..) {
        if !unique.contains(&tag) {
            unique.push(tag);
        }
    }
    *tags = unique;
    input["variables"].as_object().is_some_and(|vars| {
        vars.iter().all(|(key, value)| {
            (1..=80).contains(&key.len())
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
                && text(value, 0, 4096)
        })
    })
}

pub(super) fn valid_item(kind: &str, item: &mut Value, stored: bool) -> bool {
    let fields: &[&str] = match kind {
        "commands" => &["name", "command", "tags", "variables"],
        "themes" => &["name", "colors"],
        "presets" => &["name", "html"],
        _ => return false,
    };
    if !item.as_object().is_some_and(|obj| {
        obj.keys().all(|k| {
            fields.contains(&k.as_str())
                || stored
                    && (matches!(k.as_str(), "version" | "id")
                        || kind == "commands" && matches!(k.as_str(), "usageCount" | "lastUsedAt"))
        })
    }) || !trim(&mut item["name"], 120)
    {
        return false;
    }
    match kind {
        "commands" => command(item),
        "themes" => {
            let colors = &item["colors"];
            only(colors, COLORS)
                && colors.get("background").is_some()
                && colors.get("foreground").is_some()
                && colors
                    .as_object()
                    .is_some_and(|map| map.values().all(|v| color(v, true)))
        }
        "presets" => item["html"]
            .as_str()
            .is_some_and(|s| (1..=256 << 10).contains(&s.len())),
        _ => false,
    }
}

pub(super) fn valid_items(kind: &str, items: &mut Value) -> bool {
    let Some(rows) = items.as_array_mut() else {
        return false;
    };
    if kind == "presets" && rows.len() > MAX_PRESETS {
        return false;
    }
    rows.iter_mut().all(|item| {
        item["id"].as_str().is_some_and(valid_id)
            && version(&item["version"]).is_some_and(|n| n > 0)
            && (kind != "commands"
                || version(&item["usageCount"]).is_some()
                    && item
                        .get("lastUsedAt")
                        .is_some_and(|v| v.is_null() || v.is_number()))
            && valid_item(kind, item, true)
    })
}
