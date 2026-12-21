use super::*;
use std::{cell::RefCell, collections::BTreeMap};

const ID: &str = "ae2f56ec-bf91-44f5-9aa6-3ef3538f3864";

#[derive(Default)]
struct TestHost(RefCell<BTreeMap<String, Value>>);

impl TestHost {
    fn get(&self, key: &str) -> Result<Value, Problem> {
        Ok(self.0.borrow().get(key).cloned().unwrap_or_default())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        self.0.borrow_mut().insert(key.into(), value.clone());
        Ok(())
    }
}

impl Host for TestHost {
    fn invoke(&self, method: &std::ffi::CStr, input: Value) -> Result<Value, Problem> {
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        Err(INTERNAL)
    }

    fn uuid(&self) -> Result<String, Problem> {
        Ok(ID.into())
    }
}

impl TestHost {
    fn request(&self, method: &str, target: &str, body: Value) -> Response {
        let (path, args) = target.split_once('?').unwrap_or((target, ""));
        let query = args
            .split('&')
            .filter_map(|s| s.split_once('='))
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        handle(
            self,
            Request {
                method: method.into(),
                path: path.into(),
                query,
                body,
                ..Request::default()
            },
        )
    }
}

#[test]
fn preferences_are_strict_and_persistent() {
    let h = TestHost::default();
    let get = || h.request("GET", "/preferences", Value::Null);
    assert_eq!(get(), Ok((200, json!({"confirmDeletion":true}))));
    let prefs = json!({"confirmDeletion":false});
    assert_eq!(
        h.request("PUT", "/preferences", prefs.clone()),
        Ok((200, prefs.clone()))
    );
    for invalid in [
        json!({}),
        json!({"confirmDeletion":true,"extra":1}),
        json!({"confirmDeletion":"true"}),
        json!([true]),
    ] {
        assert_eq!(h.request("PUT", "/preferences", invalid), Err(INVALID));
    }
    assert_eq!(get(), Ok((200, prefs)));
}

#[test]
fn favorite_versions_guard_edits_and_removals() {
    let h = TestHost::default();
    let list = || h.request("GET", "/favorites", Value::Null);
    let empty = Ok((200, json!({"items":[]})));
    assert_eq!(list(), empty);
    let created = h.request(
        "POST",
        "/favorites",
        json!({"name":" 开发 ","path":"/路径 "}),
    );
    assert_eq!(
        created,
        Ok((
            200,
            json!({"items":[{"id":ID,"version":1,"name":"开发","path":"/路径 ","lastUsedAt":null}]})
        ))
    );
    assert_eq!(list(), created);
    let path = format!("/favorites/{ID}");
    let used = h
        .request("POST", &format!("{path}/use"), Value::Null)
        .unwrap()
        .1;
    let stamp = &used["items"][0]["lastUsedAt"];
    assert!(stamp.as_u64().unwrap() > 0);
    assert_eq!(
        h.request(
            "PUT",
            &path,
            json!({"version":"1","name":"测试","path":"/"})
        ),
        Err(INVALID)
    );
    let edit = || h.request("PUT", &path, json!({"version":1,"name":"测试","path":"/"}));
    let edited = edit();
    assert_eq!(
        edited,
        Ok((
            200,
            json!({"items":[{"id":ID,"version":2,"name":"测试","path":"/","lastUsedAt":stamp}]})
        ))
    );
    assert_eq!(edit(), Err(CONFLICT));
    assert_eq!(
        h.request("DELETE", &format!("{path}?version=1"), Value::Null),
        Err(CONFLICT)
    );
    assert_eq!(list(), edited);
    assert_eq!(
        h.request("DELETE", &format!("{path}?version=2"), Value::Null),
        empty
    );
    assert_eq!(list(), empty);
}

#[test]
fn browser_contract_uses_utf16_units_and_preserves_paths() {
    let h = TestHost::default();
    let post = |body| h.request("POST", "/favorites", body);
    for invalid in [
        json!({"name":"\u{feff} ","path":"/"}),
        json!({"name":"🙂".repeat(61),"path":"/"}),
        json!({"name":"a","path":""}),
        json!({"name":"a","path":"a\0b"}),
        json!({"name":"a","path":"🙂".repeat(2049)}),
        json!({"name":"a","path":"/","version":2}),
        json!(["a", "/"]),
    ] {
        assert_eq!(post(invalid), Err(INVALID));
    }
    assert_eq!(
        h.request("POST", "/favorites/invalid/use", Value::Null),
        Err(INVALID)
    );
    assert!(h.0.borrow().is_empty());
    let name = "🙂".repeat(60);
    let path = "🙂".repeat(2048);
    let stored = post(json!({"name":name,"path":path})).unwrap().1;
    assert_eq!(stored["items"][0]["path"], path);
}

#[test]
fn failed_reads_never_replace_data() {
    let h = TestHost::default();
    let corrupted = json!([{"id":ID,"name":"a","path":"/","version":1}]);
    h.set("favorites", &corrupted).unwrap();
    assert_eq!(
        h.request("POST", "/favorites", json!({"name":"a","path":"/"})),
        Err(INTERNAL)
    );
    assert_eq!(h.get("favorites").unwrap(), corrupted);
}

#[test]
fn attachment_encodes_path_and_utf8_bytes() {
    assert_eq!(
        crate::stream::disposition("日 本/#%-_.~.txt"),
        "attachment; filename*=UTF-8''%E6%97%A5%20%E6%9C%AC%2F%23%25-_.~.txt"
    );
}

#[test]
fn path_history_keeps_the_newest_paths_within_the_storage_request_limit() {
    let host = TestHost::default();
    let path = |i| format!("/{i:04}/{}", "路\"\\".repeat(600));
    let latest = "/";
    let size = |paths: &[String]| {
        serde_json::to_vec(&json!({"key":"path-history","value":paths}))
            .unwrap()
            .len()
    };
    let mut items: Vec<_> = (1..=249).map(path).collect();
    let padding = (1 << 20) - size(&items);
    items[0].push_str(&"x".repeat(padding));
    assert_eq!(size(&items), 1 << 20);
    trim_history(&mut items);
    assert_eq!(items.len(), 249);
    host.set("path-history", &json!(items)).unwrap();
    let req = Request {
        method: "POST".into(),
        body: json!({"path":latest}),
        ..Default::default()
    };
    history(&host, &req).unwrap();
    let stored: Vec<String> = serde_json::from_value(host.get("path-history").unwrap()).unwrap();
    assert!(size(&stored) <= 1 << 20);
    assert_eq!(stored.len(), items.len());
    assert_eq!(stored[0], latest);
    assert_eq!(stored[1..], items[..items.len() - 1]);
}

#[test]
fn toolbar_layout_has_independent_storage_and_unique_ids() {
    let host = TestHost::default();
    let path = "/preferences/toolbar";
    let get = || host.request("GET", path, Value::Null);
    assert_eq!(get(), Ok((200, json!({"order":[], "hidden":[]}))));
    let order = json!({"order":["refresh", "upload"], "hidden":["upload"]});
    assert_eq!(
        host.request("PUT", path, order.clone()),
        Ok((200, order.clone()))
    );
    host.request("PUT", "/preferences", json!({"confirmDeletion":false}))
        .unwrap();
    for invalid in [
        json!(["a", "a"]),
        json!(["a/b"]),
        json!([""]),
        json!([true]),
        json!({}),
        json!(["a".repeat(65)]),
    ] {
        assert_eq!(
            host.request("PUT", path, json!({"order":invalid,"hidden":[]})),
            Err(INVALID)
        );
    }
    for invalid in [
        json!([]),
        json!({}),
        json!({"order":[]}),
        json!({"order":[],"hidden":["x","x"]}),
        json!({"order":[],"hidden":["/"]}),
        json!({"order":[],"hidden":[],"extra":true}),
    ] {
        assert_eq!(host.request("PUT", path, invalid), Err(INVALID));
    }
    assert_eq!(get(), Ok((200, order)));
    assert_eq!(
        host.request("PUT", path, json!({"order":[], "hidden":[]})),
        Ok((200, json!({"order":[], "hidden":[]})))
    );
    assert_eq!(
        host.request("GET", "/preferences", Value::Null),
        Ok((200, json!({"confirmDeletion":false})))
    );
}
