use super::*;
use std::{cell::RefCell, collections::BTreeMap};

const ID: &str = "ae2f56ec-bf91-44f5-9aa6-3ef3538f3864";

#[derive(Default)]
struct TestHost(RefCell<BTreeMap<String, Value>>);

impl Host for TestHost {
    fn invoke(&self, _: &std::ffi::CStr, _: Value) -> Result<Value, Problem> {
        Err(INTERNAL)
    }
    fn get(&self, key: &str) -> Result<Value, Problem> {
        Ok(self.0.borrow().get(key).cloned().unwrap_or_default())
    }
    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        self.0.borrow_mut().insert(key.into(), value.clone());
        Ok(())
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
    let corrupted = json!({"incomplete":true});
    h.set("favorites", &corrupted).unwrap();
    assert_eq!(
        h.request("POST", "/favorites", json!({"name":"a","path":"/"})),
        Err(INTERNAL)
    );
    assert_eq!(h.get("favorites").unwrap(), corrupted);
}
