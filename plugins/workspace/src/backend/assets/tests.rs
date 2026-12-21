use super::*;
use crate::streams;

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
    ffi::CStr,
    sync::atomic::{AtomicU64, Ordering},
};

#[derive(Default)]
struct Store {
    output: std::cell::RefCell<Vec<u8>>,
    entries: RefCell<HashMap<String, Value>>,
    upload: RefCell<VecDeque<u8>>,
    fail: &'static str,
    lost_ack: &'static str,
    fail_uuid: bool,
    fail_delete: &'static str,
    fail_readback: bool,
    unreadable: Cell<bool>,
    ids: RefCell<Vec<String>>,
}

impl Store {
    fn get(&self, key: &str) -> Reply {
        if self.unreadable.replace(false) {
            return Err(STORAGE);
        }
        Ok(self.entries.borrow().get(key).cloned().unwrap_or_default())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        if self.fail == key || self.lost_ack == key {
            self.unreadable.set(self.fail_readback);
        }
        if self.fail == key {
            return Err(STORAGE);
        }
        assert!(serde_json::to_vec(value).unwrap().len() <= 1 << 20);
        self.entries
            .borrow_mut()
            .insert(key.to_owned(), value.clone());
        if self.lost_ack == key {
            return Err(STORAGE);
        }
        Ok(())
    }
}

impl Host for Store {
    fn binary(
        &self,
        method: &std::ffi::CStr,
        input: &[u8],
    ) -> Result<Vec<u8>, nexus_plugin::Problem> {
        if method == c"stream.pull" {
            assert_eq!(input, b"image-upload");
            let mut upload = self.upload.borrow_mut();
            let n = upload.len().min(256 << 10);
            let mut out = vec![u8::from(n == upload.len())];
            out.extend(upload.drain(..n));
            return Ok(out);
        }
        assert_eq!(method, c"stream.push");
        self.output.replace(input.to_vec());
        Ok(vec![])
    }
    fn invoke(&self, method: &CStr, input: Value) -> Reply {
        if method == c"plugin.call" && input["pluginId"] == "@nexus-terminal/document" {
            return nexus_document_client::test_rpc(input);
        }
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        match method.to_bytes() {
            b"storage.delete" => {
                let key = input["key"].as_str().unwrap();
                if self.fail_delete == key {
                    return Err(STORAGE);
                }
                self.entries.borrow_mut().remove(key);
                Ok(json!({}))
            }
            _ => panic!("unexpected method {method:?}"),
        }
    }

    fn uuid(&self) -> Result<String, Problem> {
        static ID: AtomicU64 = AtomicU64::new(1);
        if self.fail_uuid {
            return Err(STORAGE);
        }
        let id = format!(
            "aa54e75f-3d10-40dd-8abc-{:012x}",
            ID.fetch_add(1, Ordering::Relaxed)
        );
        self.ids.borrow_mut().push(id.clone());
        Ok(id)
    }
}

impl Store {
    fn call(&self, request: Value) -> Reply {
        http(self, serde_json::from_value(request).unwrap())
    }

    fn send(&self, method: &str, path: &str, body: Value) -> Reply {
        self.call(json!({"method":method,"path":path,"body":body}))
    }

    fn delete(&self, path: &str, version: &str) -> Reply {
        self.call(json!({"method":"DELETE","path":path,"query":{"version":version}}))
    }

    fn put_image(&self, version: u64, data: &[u8]) -> Reply {
        *self.upload.borrow_mut() = data.to_vec().into();
        self.call(json!({"method":"PUT","path":"/appearance/image","upload":"image-upload","headers":{"if-match":version.to_string()}}))
    }

    fn image(&self, appearance: &Value) -> Vec<u8> {
        let id = appearance["image"]["id"].as_str().unwrap();
        download(
            &self
                .send("GET", &format!("/appearance/image/{id}"), Value::Null)
                .unwrap(),
        )
    }

    fn get_json(&self, path: &str) -> Value {
        let r = self.send("GET", path, Value::Null).unwrap();
        assert_eq!(r["status"], 200);
        if r.get("stream").is_some() {
            assert_eq!(r["headers"]["content-type"], "application/json");
            serde_json::from_slice(&download(&r)).unwrap()
        } else {
            r["body"].clone()
        }
    }
}

fn download(response: &Value) -> Vec<u8> {
    let h = Store::default();
    let mut bytes = vec![];
    loop {
        let chunk = streams::event(&h, json!({"event":"read","id":response["stream"]})).unwrap();
        let data = h.output.take();
        assert!(data.len() <= (256 << 10));
        bytes.extend_from_slice(&data);
        if chunk["done"] == true {
            return bytes;
        }
        assert!(!data.is_empty());
    }
}

fn layout_input() -> Value {
    json!({
        "version":4,"locked":false,"sessionId":"transient","fileToolbar":{"order":["second","first"],"hidden":["second"]},
        "tools":{"themes":false,"keyboard":true,"files":true},
        "scales":{"terminal":8,"status":1.6,"files":0.65,"extra":3},
        "dock":{
            "activeGroup":"A","floatingGroups":[{}],
            "panels":{
                "files":{"id":"files","contentComponent":"files","params":{"id":"transient"}},
                "terminal":{"id":"terminal","contentComponent":"terminal"}
            },
            "grid":{"width":640,"height":480,"orientation":"VERTICAL","root":{"type":"branch","data":[
                {"type":"leaf","visible":false,"size":0,"data":{"id":"A","views":["files","terminal"],"activeView":"files","hideHeader":true}}
            ]}}
        }
    })
}

#[test]
fn layouts_strip_ephemeral_fields_and_keep_width_profiles_separate() {
    let mut store = Store::default();
    let path = "/layouts/wide";
    assert_eq!(store.get_json(path), json!({"layout":null}));
    assert_eq!(
        store.send("PUT", path, layout_input()).unwrap(),
        json!({"status":204})
    );
    let persisted = store.get_json(path);
    assert_eq!(persisted["layout"], store.get("layouts.wide").unwrap());
    assert_eq!(
        persisted["layout"]["fileToolbar"],
        json!({"order":["second","first"],"hidden":["second"]})
    );
    assert_eq!(store.get_json("/layouts/compact")["layout"], Value::Null);
    for key in [
        "sessionId",
        "transient",
        "extra",
        "params",
        "floatingGroups",
    ] {
        assert!(!persisted.to_string().contains(key));
    }
    assert_eq!(
        store.send("PUT", "/layouts/full", layout_input()),
        Err(nexus_plugin::INVALID)
    );
    assert_eq!(
        store.send("GET", path, json!({"x":1})),
        Err(nexus_plugin::INVALID)
    );
    assert_eq!(store.send("GET", "/missing", Value::Null), Err(NOT_FOUND));
    store.set("layouts.wide", &json!({"version":3})).unwrap();
    assert_eq!(store.send("GET", path, Value::Null), Err(crate::FAILED));
    store.fail = "layouts.wide";
    assert_eq!(store.send("PUT", path, layout_input()), Err(crate::FAILED));
}

#[test]
fn layout_tree_validates_identity_active_views_and_depth() {
    let store = Store::default();
    let path = "/layouts/compact";
    for (pointer, invalid) in [
        ("/version", json!(3)),
        ("/locked", Value::Null),
        ("/fileToolbar/order", json!(["a", "a"])),
        ("/fileToolbar/order", json!(["a/b"])),
        ("/fileToolbar/order", json!(["a".repeat(65)])),
        ("/fileToolbar/order", json!([false])),
        ("/fileToolbar/hidden", json!(["duplicate", "duplicate"])),
        ("/fileToolbar/hidden", json!(["/"])),
        ("/fileToolbar", json!({"order":[]})),
        ("/fileToolbar", json!({"order":[],"hidden":[],"other":[]})),
        ("/tools", json!({"other":false})),
        ("/scales/terminal", json!(7)),
        ("/scales/status", json!(1.61)),
        ("/scales/files", json!(0.649)),
        ("/dock/activeGroup", json!("missing")),
        ("/dock/grid/width", json!(-1)),
        ("/dock/grid/orientation", json!("ANGLE")),
        ("/dock/panels/files/id", json!("terminal")),
        ("/dock/grid/root/data/0/size", json!(-1)),
        ("/dock/grid/root/data/0/visible", json!(0)),
        (
            "/dock/grid/root/data/0/data/views",
            json!(["files", "files", "terminal"]),
        ),
        ("/dock/grid/root/data/0/data/views", json!(["files"])),
        ("/dock/grid/root/data/0/data/activeView", json!("commands")),
        ("/dock/grid/root/data/0/data/id", json!("😀".repeat(51))),
    ] {
        let mut input = layout_input();
        *input.pointer_mut(pointer).unwrap() = invalid;
        assert_eq!(
            store.send("PUT", path, input),
            Err(nexus_plugin::INVALID),
            "{pointer}"
        );
    }
    let mut input = layout_input();
    input["dock"]["grid"]["root"]["data"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"leaf","data":{"id":"A","views":[]}}));
    assert_eq!(store.send("PUT", path, input), Err(nexus_plugin::INVALID));
    let mut input = layout_input();
    for depth in 2..=9 {
        let root = &mut input["dock"]["grid"]["root"];
        *root = json!({"type":"branch","data":[root.take()]});
        if depth >= 8 {
            assert_eq!(store.send("PUT", path, input.clone()).is_ok(), depth == 8);
        }
    }
}

#[test]
fn commands_normalize_input_and_preserve_usage_on_optimistic_updates() {
    let store = Store::default();
    let create = "/catalog/commands";
    assert_eq!(store.get_json("/catalog"), catalog::initial());
    let mut body = json!({"version":0,"value":{"name":" 系统 ","command":"echo name","tags":[" one","one","中文"],"variables":{"name-2":"abc"}}});
    let response = store.send("POST", create, body.clone()).unwrap();
    assert_eq!(response["status"], 201);
    let row = &response["body"]["commands"][0];
    assert_eq!(row["name"], "系统");
    assert_eq!(row["tags"], json!(["one", "中文"]));
    assert_eq!(row["lastUsedAt"], Value::Null);
    let path = format!("{create}/{}", row["id"].as_str().unwrap());
    let usage = format!("{path}/use");
    let result = store.send("POST", &usage, Value::Null).unwrap();
    assert_eq!(result["body"]["commands"][0]["version"], 1);
    assert!(result["body"]["commands"][0]["lastUsedAt"].is_number());
    body["version"] = json!(1);
    body["value"]["name"] = json!("renamed");
    let updated = store.send("PUT", &path, body.clone()).unwrap();
    assert_eq!(updated["body"]["commands"][0]["usageCount"], 1);
    assert_eq!(updated["body"]["commands"][0]["version"], 2);
    assert_eq!(store.send("PUT", &path, body.clone()), Err(CONFLICT));
    for v in ["0", "01", "-1", "9007199254740992"] {
        assert_eq!(store.delete(&path, v), Err(BAD));
    }
    assert_eq!(store.delete(&path, "1"), Err(CONFLICT));
    store.delete(&path, "2").unwrap();
    assert_eq!(
        store.send("POST", &usage, Value::Null).unwrap()["body"]["commands"],
        json!([])
    );
    body["version"] = json!(0);
    for (key, invalid) in [
        ("command", json!("a\0b")),
        ("name", json!("😀".repeat(61))),
        ("variables", json!({"a b":"bad"})),
        ("usageCount", json!(7)),
    ] {
        let mut draft = body.clone();
        draft["value"][key] = invalid;
        assert_eq!(store.send("POST", create, draft), Err(BAD));
    }
}

#[test]
fn removing_active_theme_updates_preferences_in_the_same_revision() {
    let mut store = Store::default();
    let create = "/catalog/themes";
    let mut body = json!({"version":0,"value":{"name":"Theme","colors":{"foreground":"#ffffFF80","background":"#000000"}}});
    let result = store.send("POST", create, body.clone()).unwrap();
    let id = result["body"]["themes"][0]["id"].as_str().unwrap();
    body["value"]["colors"]["other"] = json!("#123456");
    assert_eq!(store.send("POST", create, body), Err(BAD));
    let mut preferences = result["body"]["preferences"].clone();
    preferences["theme"] = json!(id);
    preferences["localEcho"] = json!("on");
    let path = "/catalog/preferences";
    store.send("PUT", path, preferences.clone()).unwrap();
    assert_eq!(store.send("PUT", path, preferences.clone()), Err(CONFLICT));
    preferences["display"]["fontSizes"]["compact"] = json!(7);
    assert_eq!(store.send("PUT", path, preferences), Err(BAD));
    store.lost_ack = "catalog";
    let result = store.delete(&format!("{create}/{id}"), "1").unwrap();
    assert_eq!(result["body"]["preferences"]["theme"], Value::Null);
    assert_eq!(result["body"]["preferences"]["localEcho"], "on");
    assert_eq!(result["body"]["preferences"]["version"], 2);
    assert_eq!(result["body"], store.get_json("/catalog"));
}

#[test]
fn appearance_patch_and_custom_presets_validate_selection_and_utf8_size() {
    let store = Store::default();
    assert_eq!(store.get_json("/appearance"), appearance::initial());
    let patch = |ver: u64, input: Value| {
        store.send(
            "PATCH",
            "/appearance/settings",
            json!({"version":ver,"value":input}),
        )
    };
    patch(0, json!({"preset":"preset:matrix"})).unwrap();
    assert_eq!(patch(0, json!({})), Err(CONFLICT));
    assert_eq!(patch(1, json!({"preset":"unknown"})), Err(MISSING));
    assert_eq!(patch(1, json!({"overlay":1.1})), Err(BAD));
    let add = |html: &str| {
        store.send(
            "POST",
            "/appearance/presets",
            json!({"version":0,"value":{"name":"live","html":html}}),
        )
    };
    assert_eq!(add(&"界".repeat(90_000)), Err(BAD));
    let saved = add("<p>preview</p>").unwrap();
    let id = saved["body"]["presets"][0]["id"].as_str().unwrap();
    patch(1, json!({"preset":id,"overlay":0.2})).unwrap();
    let deleted = store
        .delete(&format!("/appearance/presets/{id}"), "1")
        .unwrap();
    assert_eq!(deleted["body"]["version"], 3);
    assert_eq!(deleted["body"]["settings"]["preset"], Value::Null);
    assert_eq!(deleted["body"]["settings"]["overlay"], 0.2);
    for _ in 0..MAX_PRESETS {
        add("<p/>").unwrap();
    }
    assert_eq!(add("<p/>"), Err(Problem(409, "WORKSPACE_BACKGROUND_LIMIT")));
}

#[test]
fn large_snapshot_reservation_staging_and_corrupt_storage() {
    let mut store = Store::default();
    // A JSON control character requires six bytes, unlike a literal '<'.
    let html = "\u{1}".repeat(256 << 10);
    let post = |s: &Store| {
        s.send(
            "POST",
            "/appearance/presets",
            json!({"version":0,"value":{"name":"live","html":html}}),
        )
    };
    store.fail = "appearance.true.1";
    assert_eq!(post(&store), Err(STORAGE));
    assert!(store.entries.borrow().is_empty());
    let unused_id = store.ids.borrow().last().unwrap().clone();
    assert!(streams::event(&Store::default(), json!({"event":"read","id":unused_id})).is_err());
    store.fail = "";
    let res = post(&store).unwrap();
    assert_eq!(res["status"], 201);
    let body: Value = serde_json::from_slice(&download(&res)).unwrap();
    assert_eq!(body["presets"][0]["html"], html);
    assert_eq!(store.get_json("/appearance"), body);
    store.fail_uuid = true;
    let before = store.get("appearance").unwrap();
    assert!(store
        .send(
            "PATCH",
            "/appearance/settings",
            json!({"version":0,"value":{"enabled":true}})
        )
        .is_err());
    assert_eq!(store.get("appearance").unwrap(), before);
    store.fail_uuid = false;
    store.set("appearance.true.1", &json!("bad")).unwrap();
    assert_eq!(store.send("GET", "/appearance", Value::Null), Err(STORAGE));
}

#[test]
fn image_upload_and_download_preserve_existing_streams_across_replacement() {
    let mut store = Store::default();
    let upload = |s: &Store, version: &str| {
        s.call(json!({"method":"PUT","path":"/appearance/image","upload":"image-upload","headers":{"if-match":version}}))
    };
    let replace_image = |s: &Store| s.put_image(1, b"GIF89a1234");
    *store.upload.borrow_mut() = VecDeque::from(b"not an image".to_vec());
    assert_eq!(
        upload(&store, "0"),
        Err(Problem(400, "WORKSPACE_BACKGROUND_IMAGE_INVALID"))
    );
    let mut raw = b"\x89PNG\r\n\x1a\n".to_vec();
    raw.resize(2 << 20, b'A');
    *store.upload.borrow_mut() = raw.clone().into();
    let result = upload(&store, "0").unwrap();
    let info = &result["body"]["image"];
    assert_eq!(info["mime"], "image/png");
    assert_eq!(info["bytes"], raw.len());
    assert_eq!(result["body"]["settings"]["enabled"], true);
    assert_eq!(upload(&store, "0"), Err(CONFLICT));
    let path = format!("/appearance/image/{}", info["id"].as_str().unwrap());
    let first = store.send("GET", &path, Value::Null).unwrap();
    assert_eq!(first["headers"]["content-type"], "image/png");
    assert_eq!(first["headers"]["content-length"], raw.len().to_string());
    for key in ["background.false.0", "appearance"] {
        store.fail = key;
        assert_eq!(replace_image(&store), Err(STORAGE));
        assert_eq!(
            download(&store.send("GET", &path, Value::Null).unwrap()),
            raw
        );
    }
    store.fail = "";
    let replacement = replace_image(&store).unwrap();
    assert_eq!(download(&first), raw);
    assert_eq!(store.send("GET", &path, Value::Null), Err(MISSING));
    let path = format!(
        "/appearance/image/{}",
        replacement["body"]["image"]["id"].as_str().unwrap()
    );
    let stream = store.send("GET", &path, Value::Null).unwrap();
    streams::event(
        &Store::default(),
        json!({"event":"close","id":stream["stream"]}),
    )
    .unwrap();
    assert!(streams::event(
        &Store::default(),
        json!({"event":"read","id":stream["stream"]})
    )
    .is_err());
    assert_eq!(
        store.delete("/appearance/image", "2").unwrap()["body"]["image"],
        Value::Null
    );
    assert_eq!(store.send("GET", &path, Value::Null), Err(MISSING));
    assert!(store
        .entries
        .borrow()
        .keys()
        .all(|key| !key.starts_with("background.")));
    *store.upload.borrow_mut() = vec![0; appearance::IMAGE_LIMIT + 1].into();
    assert_eq!(
        upload(&store, "3"),
        Err(Problem(413, "WORKSPACE_BACKGROUND_IMAGE_INVALID"))
    );
    assert_eq!(store.get_json("/appearance")["version"], 3);
}

#[test]
fn image_mime_comes_from_the_signature() {
    for (data, mime) in [
        (b"\x89PNG\r\n\x1a\n".as_slice(), "image/png"),
        (b"GIF87a", "image/gif"),
        (b"GIF89a", "image/gif"),
        (b"\xff\xd8\xff\xe0", "image/jpeg"),
        (b"RIFF0123WEBPVP8X", "image/webp"),
    ] {
        assert_eq!(appearance::image_type(data), Some(mime));
    }
    for invalid in [
        b"".as_slice(),
        b"RIFF0123WAVE",
        b"<svg/>",
        b"GIF",
        b"PNG",
        b"\xff\xd8",
    ] {
        assert_eq!(appearance::image_type(invalid), None);
    }
}

fn large_image() -> Vec<u8> {
    let mut bytes = b"GIF89a".to_vec();
    bytes.resize(2 << 20, b'x');
    bytes
}

#[test]
fn rejected_appearance_index_discards_both_staged_assets() {
    let mut store = Store::default();
    let raw = large_image();
    store.fail = "appearance";
    assert_eq!(store.put_image(0, &raw), Err(STORAGE));
    assert!(store.entries.borrow().is_empty());
    store.fail = "";
    let first = store.put_image(0, b"GIF89a1").unwrap()["body"].clone();
    let before = store.entries.borrow().clone();
    for key in ["background.false.2", "appearance"] {
        store.fail = key;
        assert_eq!(store.put_image(1, &raw), Err(STORAGE));
        assert_eq!(*store.entries.borrow(), before);
        assert_eq!(store.image(&first), b"GIF89a1");
    }
    store.lost_ack = "appearance";
    store.fail = "";
    let next = store.put_image(1, b"GIF89a2").unwrap();
    assert_eq!(store.image(&next["body"]), b"GIF89a2");
    assert_eq!(store.entries.borrow().len(), 3);
}

#[test]
fn unknown_image_commit_retains_both_generations_until_short_replacement() {
    let raw = large_image();
    for committed in [false, true] {
        let mut store = Store::default();
        store.put_image(0, b"GIF89a1").unwrap();
        store.fail_readback = true;
        if committed {
            store.lost_ack = "appearance";
        } else {
            store.fail = "appearance";
        }
        assert_eq!(store.put_image(1, &raw), Err(STORAGE));
        for key in [
            "appearance.true.0",
            "appearance.false.0",
            "background.true.0",
            "background.false.3",
        ] {
            assert!(store.get(key).unwrap().is_string());
        }
        store.fail = "";
        store.lost_ack = "";
        let current = store.get_json("/appearance");
        let version = if committed { 2 } else { 1 };
        assert_eq!(current["version"], version);
        assert_eq!(
            store.image(&current),
            if committed {
                raw.as_slice()
            } else {
                b"GIF89a1"
            }
        );
        let short = store.put_image(version, b"GIF89a2").unwrap();
        assert_eq!(store.image(&short["body"]), b"GIF89a2");
        assert_eq!(store.entries.borrow().len(), 3);
    }
}

#[test]
fn interrupted_cleanup_is_retried_on_image_removal() {
    let mut store = Store::default();
    store.put_image(0, &large_image()).unwrap();
    store.fail_delete = "background.true.1";
    let current = store.put_image(1, b"GIF89a2").unwrap()["body"].clone();
    assert!(store.get("background.true.0").unwrap().is_string());
    assert!(store.get("background.true.1").unwrap().is_string());
    assert!(store.get("background.true.2").unwrap().is_null());
    assert_eq!(store.delete("/appearance/image", "2"), Err(STORAGE));
    assert_eq!(store.get_json("/appearance"), current);
    assert_eq!(store.image(&current), b"GIF89a2");
    store.fail_delete = "";
    store.delete("/appearance/image", "2").unwrap();
    assert_eq!(store.entries.borrow().len(), 2);
    assert!(store.get_json("/appearance")["image"].is_null());
}

#[test]
fn short_settings_rewrite_reclaims_unused_document_tail_and_keeps_image() {
    let mut store = Store::default();
    let current = store.put_image(0, b"GIF89a1").unwrap()["body"].clone();
    store.fail = "appearance";
    store.fail_readback = true;
    let post = json!({"version":0,"value":{"name":"large","html":"\u{1}".repeat(256<<10)}});
    assert_eq!(
        store.send("POST", "/appearance/presets", post),
        Err(STORAGE)
    );
    assert!(store.get("appearance.false.3").unwrap().is_string());
    let id = store.ids.borrow().last().unwrap().clone();
    assert!(streams::event(&Store::default(), json!({"event":"read","id":id})).is_err());
    store.fail = "";
    let response = store
        .send(
            "PATCH",
            "/appearance/settings",
            json!({"version":1,"value":{"fit":"contain"}}),
        )
        .unwrap();
    let saved = &response["body"];
    assert_eq!(current["image"], saved["image"]);
    assert_eq!(store.image(saved), b"GIF89a1");
    // The host backup uses the independently selected slots in one index.
    assert_eq!(
        store.get("appearance").unwrap(),
        json!({
            "document":{"slot":false,"size":serde_json::to_vec(saved).unwrap().len()},
            "image":{"slot":true,"size":7}
        })
    );
    assert_eq!(store.entries.borrow().len(), 3);
    assert_eq!(*saved, store.get_json("/appearance"));
}
