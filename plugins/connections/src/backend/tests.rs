use super::*;
use crate::model::{Connection, Profile};

use nexus_plugin::Response;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::CStr,
    sync::{Mutex, MutexGuard},
};

const LOGIN: &str = "aaaaaaaa-1111-4444-8888-000000000001";
const PROXY: &str = "aaaaaaaa-1111-4444-8888-000000000002";
const KEY_ONLY: &str = "aaaaaaaa-1111-4444-8888-000000000003";
const SECRET: &str = "fixture-secret";
fn pin(c: char) -> String {
    format!("SHA256:{}", c.to_string().repeat(43))
}

// Each fixture models a separate plugin load. The native loader serializes
// an instance, while Rust's test runner otherwise shares its static state.
struct Instance {
    _lease: MutexGuard<'static, ()>,
}

impl Default for Instance {
    fn default() -> Self {
        static SLOT: Mutex<()> = Mutex::new(());
        let lease = SLOT.lock().unwrap_or_else(|e| e.into_inner());
        storage::reset_sync();
        Self { _lease: lease }
    }
}

#[derive(Default)]
struct Fixture {
    output: std::cell::RefCell<Vec<u8>>,
    _instance: Instance,
    catalog_reads: Cell<usize>,
    protected: RefCell<std::collections::HashSet<String>>,
    data: RefCell<HashMap<String, Value>>,
    reject: Cell<Option<&'static str>>,
    reject_write: Cell<usize>,
    lost_reply: Cell<bool>,
    refs: RefCell<Vec<Value>>,
    fail_final: Cell<bool>,
    reservation_reply: RefCell<Option<Value>>,
    pending: RefCell<Option<String>>,
    invalid_ack: Cell<bool>,
    published_metadata: Cell<bool>,
    events: RefCell<Vec<Value>>,
    next: Cell<u32>,
    cancelled: Cell<bool>,
    cancel_references: Cell<bool>,
}

impl Fixture {
    fn get(&self, key: &str) -> Result<Value, Problem> {
        if key == "catalog" {
            self.catalog_reads.set(self.catalog_reads.get() + 1);
        }
        Ok(self.data.borrow().get(key).cloned().unwrap_or_default())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        assert!(
            serde_json::to_vec(&json!({"key":key,"value":value}))
                .unwrap()
                .len()
                <= 1 << 20
        );
        let remaining = self.reject_write.get();
        self.reject_write.set(remaining.saturating_sub(1));
        if remaining == 1 || self.reject.get() == Some(key) {
            return Err(FAILED);
        }
        self.data.borrow_mut().insert(key.into(), value.clone());
        if key == "catalog" && self.lost_reply.get() {
            return Err(FAILED);
        }
        Ok(())
    }
}

impl Host for Fixture {
    fn binary(
        &self,
        method: &std::ffi::CStr,
        input: &[u8],
    ) -> Result<Vec<u8>, nexus_plugin::Problem> {
        assert_eq!(method, c"stream.push");
        self.output.replace(input.to_vec());
        Ok(vec![])
    }
    fn uuid(&self) -> Result<String, Problem> {
        self.next.set(self.next.get() + 1);
        Ok(format!("cccccccc-1111-4444-8888-{:012}", self.next.get()))
    }
    fn invoke(&self, method: &CStr, request: Value) -> Result<Value, Problem> {
        if method == c"plugin.call" && request["pluginId"] == "@nexus-terminal/document" {
            return nexus_document_client::test_rpc(request);
        }
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(request["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(request["key"].as_str().unwrap(), &request["value"])?;
            return Ok(json!({}));
        }
        match method.to_bytes() {
            b"request.cancelled" => Ok(json!({"cancelled":self.cancelled.get()})),
            b"storage.delete" => {
                self.data
                    .borrow_mut()
                    .remove(request["key"].as_str().unwrap());
                Ok(json!({}))
            }
            b"state.publish" => {
                self.events.borrow_mut().push(request);
                Ok(json!({}))
            }
            b"plugin.call" => {
                let input = &request["input"];
                if self.cancel_references.get() && request["method"] == "references" {
                    self.cancelled.set(true);
                }
                let (status, body) = match (
                    request["pluginId"].as_str().unwrap(),
                    request["method"].as_str().unwrap(),
                ) {
                    (CREDENTIALS, "references") => {
                        self.refs.borrow_mut().push(input.clone());
                        if input["reserve"] == true {
                            if let Some(reply) = self.reservation_reply.take() {
                                return Ok(reply);
                            }
                        }
                        if self.fail_final.get() && input["reserve"] == false {
                            return Err(FAILED);
                        }
                        if input["reserve"] == false && self.pending.borrow().is_some() {
                            if input.get("snapshot").is_none() {
                                return Ok(
                                    json!({"status":202,"body":{"pendingInline":*self.pending.borrow()}}),
                                );
                            }
                            assert_eq!(
                                input["snapshot"]["pendingId"],
                                json!(*self.pending.borrow())
                            );
                            self.pending.replace(None);
                        }
                        assert!(
                            input.get("targets").is_none()
                                && input.get("proxies").is_none()
                                && input.get("desktops").is_none()
                        );
                        if input["password"]
                            .as_array()
                            .unwrap()
                            .contains(&json!(KEY_ONLY))
                        {
                            return Ok(
                                json!({"status":409,"body":{"code":"CREDENTIALS_KEY_TYPE_UNSUPPORTED","id":KEY_ONLY}}),
                            );
                        }
                        if input["any"].as_array().unwrap().contains(&json!(PROXY)) {
                            return Ok(
                                json!({"status":404,"body":{"code":"CREDENTIALS_NOT_FOUND"}}),
                            );
                        }
                        {
                            let mut active = self.protected.borrow_mut();
                            if input["reserve"] == false {
                                active.clear();
                            }
                            for kind in ["any", "password"] {
                                for id in input[kind].as_array().unwrap() {
                                    active.insert(id.as_str().unwrap().into());
                                }
                            }
                        }
                        if let Some(id) = input["inline"]["id"].as_str() {
                            self.pending.replace(Some(id.to_string()));
                            if !self.invalid_ack.get() {
                                return Ok(json!({"status":200,"body":{"stagedInline":id}}));
                            }
                        }
                        (200, json!({}))
                    }
                    (CREDENTIALS, "get") if self.published_metadata.get() => {
                        (200, json!({"id":input["id"]}))
                    }
                    (CREDENTIALS, "get")
                        if self.pending.borrow().as_deref() == input["id"].as_str() =>
                    {
                        (404, Value::Null)
                    }
                    (CREDENTIALS, "get") => (200, json!({"id":input["id"]})),
                    _ => panic!("unexpected RPC"),
                };
                Ok(json!({"status":status,"body":body}))
            }
            _ => panic!("unexpected host callback"),
        }
    }
}

fn conn(host: &str) -> Value {
    json!({"type":"ssh","host":host,"name":host,"port":22,"credentialId":LOGIN})
}

fn rpc(f: &Fixture, method: &str, input: Value) -> Response {
    let result = dispatch(f, "rpc.handle", json!({"method":method,"input":input}))?;
    let mut done = result;
    Ok((done["status"].as_u64().unwrap() as u16, done["body"].take()))
}

impl Fixture {
    fn http(&self, method: &str, path: &str, body: Value) -> Result<Value, Problem> {
        let result = dispatch(
            self,
            "http.handle",
            json!({"method":method,"path":path,"body":body}),
        )?;
        let text = result.to_string();
        for forbidden in [
            SECRET,
            "transport-",
            "targetPins",
            "jumpPins",
            "lastModifiedAt",
            "privateDetail",
        ] {
            assert!(!text.contains(forbidden));
        }
        Ok(result)
    }
    fn create(&self, connection: Value) -> String {
        let r = self
            .http("POST", "/connections", json!({"connection":connection}))
            .unwrap();
        assert_eq!(r["status"], 201);
        r["body"]["id"].as_str().unwrap().into()
    }
    fn list(&self) -> Value {
        self.http("GET", "/catalog", Value::Null).unwrap()["body"].clone()
    }
}

#[test]
fn defaults_apply_to_submitted_profiles_only() {
    let f = Fixture::default();
    let id = f.create(json!({"type":"ssh","host":"server.test","name":"server","port":22}));
    let saved = f
        .http("GET", &format!("/connections/{id}"), Value::Null)
        .unwrap()["body"]
        .clone();
    assert!(saved.get("route").is_none());
    for (field, default) in [
        ("credentialId", Value::Null),
        ("username", json!("")),
        ("domain", json!("")),
        ("notes", json!("")),
        ("tags", json!([])),
    ] {
        let mut incomplete = saved.clone();
        assert_eq!(
            incomplete.as_object_mut().unwrap().remove(field),
            Some(default)
        );
        assert!(
            serde_json::from_value::<Connection>(incomplete).is_err(),
            "{field}"
        );
    }
}

#[test]
fn catalog_tag_counts_and_revision() {
    let f = Fixture::default();
    let mut c = conn("server.test");
    c["tags"] = json!(["QA", "ｑａ", " Admin "]);
    let id = f.create(c.clone());
    let path = format!("/connections/{id}");
    let r = f.http("GET", &path, Value::Null).unwrap();
    assert_eq!(r["body"]["tags"], json!(["Admin", "ｑａ"]));
    assert_eq!(r["body"]["username"], "");
    assert_eq!(r["body"]["notes"], "");
    assert_eq!(
        rpc(&f, "get", json!({"id":id})).unwrap().1,
        json!({"id":id,"type":"ssh","revision":r["body"]["updatedAt"]})
    );
    let items = f.list();
    assert_eq!(items["tags"][0]["count"], 1);
    assert_eq!(items["revision"], 1);
    let tag = items["tags"][0]["id"].as_str().unwrap();
    assert_eq!(
        f.http("DELETE", &format!("/tags/{tag}"), Value::Null)
            .unwrap()["status"],
        204
    );
    assert_eq!(f.list()["connections"][0]["tags"], json!(["ｑａ"]));
    c["tags"] = json!([]);
    c["credentialId"] = Value::Null;
    f.http("PUT", &path, json!({"connection":c})).unwrap();
    assert_eq!(f.refs.borrow().last().unwrap()["any"], json!([]));
    f.http("DELETE", &path, Value::Null).unwrap();
    let empty = f.list();
    assert_eq!(empty["revision"], 4);
    assert_eq!(empty["connections"], json!([]));
    assert_eq!(empty["tags"][0]["count"], 0);
    assert_eq!(f.http("GET", &path, Value::Null), Err(MISSING));
}

#[test]
fn references_routes_and_atomic_failure() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let jump_path = format!("/connections/{jump}");
    let mut c = conn("server.test");
    c["route"] = json!({"kind":"jump","connectionIds":[jump]});
    let id = f.create(c.clone());
    let path = format!("/connections/{id}");
    assert_eq!(
        f.http("DELETE", &jump_path, Value::Null),
        Err(Problem(409, "CONNECTIONS_JUMP_IN_USE"))
    );
    assert_eq!(
        f.http(
            "PUT",
            &jump_path,
            json!({"connection":{"name":"new","type":"vnc","host":"desktop.test","port":5900}})
        ),
        Err(Problem(409, "CONNECTIONS_JUMP_IN_USE"))
    );
    c["route"]["connectionIds"] = json!([id]);
    assert_eq!(
        f.http("PUT", &path, json!({"connection":c})),
        Err(Problem(409, "CONNECTIONS_JUMP_INVALID"))
    );
    c["route"] = json!({"kind":"proxy","protocol":"socks5","host":"proxy.test","port":1080,"credentialId":PROXY});
    f.reject.set(Some("catalog"));
    assert_eq!(f.http("PUT", &path, json!({"connection":c})), Err(FAILED));
    {
        let r = f.refs.borrow();
        let reserve = &r[r.len() - 2];
        let restore = r.last().unwrap();
        assert_eq!(reserve["reserve"], true);
        assert_eq!(reserve["password"], json!([PROXY]));
        assert_eq!(restore["reserve"], false);
        assert_eq!(restore["password"], json!([]));
    }
    assert_eq!(f.list()["revision"], 2);
    f.reject.set(None);
    f.lost_reply.set(true);
    f.http("PUT", &path, json!({"connection":c})).unwrap();
    assert_eq!(f.list()["revision"], 3);
    assert_eq!(f.refs.borrow().last().unwrap()["password"], json!([PROXY]));
    f.http("DELETE", &jump_path, Value::Null).unwrap();
    let (_, route) = rpc(&f, "ssh.route", json!({"id":id})).unwrap();
    assert_eq!(route["hops"][0]["proxy"]["credentialId"], PROXY);
    assert!(!route.to_string().contains(SECRET));
    c["route"]["credentialId"] = json!(KEY_ONLY);
    assert_eq!(
        f.http("PUT", &path, json!({"connection":c})),
        Err(Problem(409, "CONNECTIONS_PROXY_CREDENTIAL_INVALID"))
    );
    c["route"]["credentialId"] = json!(PROXY);
    c["credentialId"] = json!(KEY_ONLY);
    f.http("PUT", &path, json!({"connection":c})).unwrap();
    c["credentialId"] = json!(PROXY);
    c["route"]["credentialId"] = json!(LOGIN);
    assert_eq!(
        f.http("PUT", &path, json!({"connection":c})),
        Err(Problem(409, "CREDENTIALS_NOT_FOUND"))
    );
}

#[test]
fn reject_invalid_fields_and_uploads() {
    let f = Fixture::default();
    for (key, value) in [
        ("port", json!(65536)),
        ("port", json!(0)),
        ("host", json!("bad host")),
        ("tags", json!([""])),
        ("credentialId", json!("x")),
        ("name", json!(" ")),
        ("name", json!("😀".repeat(61))),
        ("extra", json!(true)),
        ("route", json!(null)),
        ("route", json!({"kind":"direct","host":"invalid"})),
        (
            "route",
            json!({"kind":"jump","connectionIds":[LOGIN,LOGIN]}),
        ),
    ] {
        let mut c = conn("server.test");
        c[key] = value;
        assert_eq!(
            f.http("POST", "/connections", json!({"connection":c})),
            Err(BAD),
            "{key}"
        );
    }
    assert_eq!(
        dispatch(
            &f,
            "http.handle",
            json!({"method":"POST","path":"/connections","upload":"opaque"})
        ),
        Err(Problem(415, "HTTP_UNSUPPORTED_MEDIA_TYPE"))
    );
    assert!(f.data.borrow().is_empty());
}

#[test]
fn desktop_lookup_exposes_only_the_endpoint_and_stable_profile_revision() {
    let f = Fixture::default();
    assert_eq!(rpc(&f, "list", json!({})), Err(NOT_FOUND));
    assert_eq!(rpc(&f, "get", json!({"id":PROXY,"extra":true})), Err(BAD));
    assert_eq!(f.catalog_reads.get(), 0);
    let draft = json!({"type":"rdp","name":"same","host":"desktop.test","port":3389,
        "credentialId":LOGIN, "domain":"domain", "notes":"private", "tags":["work"]});
    let body = json!({"requestId":PROXY,"connection":draft});
    let path = format!("/connections/{PROXY}");
    let create = || f.http("POST", "/connections", body.clone()).unwrap();
    let get = || rpc(&f, "get", json!({"id":PROXY})).unwrap().1;
    let first = create();
    let snapshot = get();
    assert_eq!(
        snapshot,
        json!({"id":PROXY,"type":"rdp","host":"desktop.test","port":3389,
        "domain":"domain","credentialId":LOGIN,"revision":first["body"]["updatedAt"]})
    );
    assert_eq!(create()["status"], 200);
    f.create(conn("unrelated.test"));
    assert_eq!(get(), snapshot);

    // Force the next two writes to share a clock ceiling. A wall clock
    // stamp alone would allow the previous version to be reused.
    let future: i64 = 4_000_000_000_000;
    let mut db = Database::load(&f).unwrap();
    db.last_modified_at = future;
    db.catalog
        .connections
        .iter_mut()
        .find(|c| c.id == PROXY)
        .unwrap()
        .updated_at = future;
    db.store(&f).unwrap();
    f.http("DELETE", &path, Value::Null).unwrap();
    assert_eq!(rpc(&f, "get", json!({"id":PROXY})), Err(MISSING));
    assert_eq!(create()["status"], 201);
    let replacement = get();
    assert!(replacement["revision"].as_i64().unwrap() > future);
    let edit = f.http("PUT", &path, json!({"connection":draft})).unwrap();
    assert!(
        edit["body"]["updatedAt"].as_i64().unwrap() > replacement["revision"].as_i64().unwrap()
    );
}

#[test]
fn desktop_ipv6_address_is_normalized() {
    let f = Fixture::default();
    for protocol in ["rdp", "vnc"] {
        let port = 5900;
        let draft = json!({"name":"local","host":"[::1]","type":protocol,"port":port});
        let id = f.create(draft.clone());
        let saved = rpc(&f, "get", json!({"id":id})).unwrap().1;
        assert_eq!(saved["host"], "::1");
        let mut invalid = draft;
        for host in ["[localhost]", "[::1]:5900", "[::1", "::1]"] {
            invalid["host"] = json!(host);
            assert!(matches!(Profile::parse(invalid.clone()), Err(BAD)));
        }
    }
}

#[test]
fn large_catalog_stream_is_an_immutable_public_snapshot() {
    let f = Fixture::default();
    let mut db = Database::default();
    let mut p = Profile::parse(conn("fixture.test")).unwrap();
    p.notes = "界".repeat(1900);
    for _ in 0..740 {
        db.catalog.connections.push(Connection {
            id: f.uuid().unwrap(),
            profile: p.clone(),
            created_at: 1,
            updated_at: 1,
        });
    }
    db.commit(&f).unwrap();
    assert_eq!(f.refs.borrow()[0]["any"], json!([LOGIN]));
    let response = f.http("GET", "/catalog", Value::Null).unwrap();
    assert_eq!(response["headers"]["content-type"], "application/json");
    let event = |event: &str| {
        dispatch(
            &f,
            "stream.handle",
            json!({"id":response["stream"],"event":event}),
        )
    };
    let before = f.data.borrow().clone();
    f.reject_write.set(2);
    assert_eq!(db.remove(&f, 0), Err(FAILED));
    assert_eq!(*f.data.borrow(), before);
    let mut current = Database::load(&f).unwrap();
    assert_eq!(current.catalog.connections.len(), 740);
    current.remove(&f, 0).unwrap();
    let mut data = Vec::new();
    loop {
        let part = event("read").unwrap();
        let bytes = f.output.take();
        assert!(!bytes.is_empty() && bytes.len() <= 256 * 1024);
        data.extend(bytes);
        if part["done"] == true {
            break;
        }
    }
    assert!(data.len() > 4 << 20);
    let catalog: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(catalog["connections"].as_array().unwrap().len(), 740);
    assert_eq!(catalog["revision"], 1);
    assert!(catalog.get("targetPins").is_none());
    assert_eq!(event("read"), Err(FAILED));
    assert_eq!(event("close").unwrap()["done"], true);
    assert_eq!(Database::load(&f).unwrap().catalog.connections.len(), 739);
}

#[test]
fn committed_create_survives_reference_cleanup_and_lost_response() {
    let f = Fixture::default();
    f.fail_final.set(true);
    let mut c = conn("new.test");
    c["tags"] = json!(["dev", "DEV"]);
    let request = json!({"connection":c,"requestId":LOGIN});
    let created = f.http("POST", "/connections", request.clone()).unwrap();
    assert_eq!(created["status"], 201);
    assert_eq!(created["body"]["id"], LOGIN);
    assert_eq!(f.events.borrow().len(), 1);
    assert!(
        f.refs
            .borrow()
            .iter()
            .filter(|r| r["reserve"] == false)
            .count()
            >= 2
    );
    f.fail_final.set(false);
    let replay = f.http("POST", "/connections", request.clone()).unwrap();
    assert_eq!(replay["status"], 200);
    assert_eq!(replay["body"], created["body"]);
    assert_eq!(f.events.borrow().len(), 1);
    let catalog = f.list();
    assert_eq!(catalog["revision"], 1);
    assert_eq!(catalog["connections"].as_array().unwrap().len(), 1);
    assert_eq!(
        f.http(
            "POST",
            "/connections",
            json!({"connection":conn("other.test"),"requestId":LOGIN})
        ),
        Err(Problem(409, BAD.1))
    );
    assert_eq!(
        f.http("PUT", &format!("/connections/{LOGIN}"), request),
        Err(BAD)
    );
    f.fail_final.set(true);
    assert_eq!(
        f.http("DELETE", &format!("/connections/{LOGIN}"), Value::Null)
            .unwrap()["status"],
        204
    );
    assert_eq!(f.list()["revision"], 2);
}

#[test]
fn desktops_require_password_if_linked() {
    let f = Fixture::default();
    for protocol in ["rdp", "vnc"] {
        let mut c = conn("example.test");
        c["type"] = json!(protocol);
        c["credentialId"] = json!(KEY_ONLY);
        assert_eq!(
            f.http("POST", "/connections", json!({"connection":c})),
            Err(Problem(409, "CREDENTIALS_KEY_TYPE_UNSUPPORTED"))
        );
        c["credentialId"] = json!(LOGIN);
        f.create(c);
        let refs = f.refs.borrow();
        assert_eq!(refs.last().unwrap()["password"], json!([LOGIN]));
        assert_eq!(refs.last().unwrap()["any"], json!([]));
    }
    let mut vnc = conn("public.test");
    vnc["type"] = json!("vnc");
    vnc["credentialId"] = Value::Null;
    f.create(vnc);
    assert_eq!(f.list()["revision"], 3);
}

#[test]
fn tick_releases_stale_reservations_without_another_catalog_request() {
    let f = Fixture::default();
    let id = f.create(conn("removed.test"));
    let mut keep = conn("kept.test");
    keep["credentialId"] = Value::Null;
    keep["route"] = json!({"kind":"proxy","protocol":"socks5","host":"proxy.test","port":1080,"credentialId":PROXY});
    f.create(keep);
    assert!(f.protected.borrow().contains(LOGIN));
    assert!(f.protected.borrow().contains(PROXY));

    f.fail_final.set(true);
    let result = f
        .http("DELETE", &format!("/connections/{id}"), Value::Null)
        .unwrap();
    assert_eq!(result["status"], 204);
    assert!(f.protected.borrow().contains(LOGIN));
    let tick = || dispatch(&f, "plugin.tick", json!({}));
    assert_eq!(tick(), Err(FAILED));
    assert!(f.protected.borrow().contains(LOGIN));
    f.fail_final.set(false);
    tick().unwrap();
    assert!(!f.protected.borrow().contains(LOGIN));
    assert!(f.protected.borrow().contains(PROXY));
    assert_eq!(f.events.borrow().len(), 3);
    let reads = f.catalog_reads.get();
    let calls = f.refs.borrow().len();
    for _ in 0..10 {
        tick().unwrap();
    }
    assert_eq!(f.catalog_reads.get(), reads);
    assert_eq!(f.refs.borrow().len(), calls);
    assert_eq!(f.events.borrow().len(), 3);
}

#[test]
fn reset_discards_open_streams_and_rearms_the_first_tick() {
    let f = Fixture::default();
    f.create(conn("kept.test"));
    let calls = f.refs.borrow().len();
    let reply = streams::reply(&f, &"x".repeat(1 << 20)).unwrap();
    let read = || {
        dispatch(
            &f,
            "stream.handle",
            json!({"id":reply["stream"],"event":"read"}),
        )
    };
    assert_eq!(read().unwrap()["done"], false);
    assert!(reset());
    assert!(reset());
    assert_eq!(read(), Err(FAILED));
    assert_eq!(f.refs.borrow().len(), calls);

    for _ in 0..2 {
        dispatch(&f, "plugin.tick", json!({})).unwrap();
    }
    assert_eq!(f.refs.borrow().len(), calls + 1);
    assert_eq!(f.refs.borrow().last().unwrap()["any"], json!([LOGIN]));
}

#[test]
fn startup_tick_never_releases_reservations_from_an_unreadable_catalog() {
    let f = Fixture::default();
    f.create(conn("kept.test"));
    f.protected.borrow_mut().insert(PROXY.into());
    dispatch(&f, "plugin.stop", json!({})).unwrap();
    let saved = f
        .data
        .borrow_mut()
        .insert("catalog".into(), json!({"broken":true}))
        .unwrap();
    let calls = f.refs.borrow().len();
    assert_eq!(dispatch(&f, "plugin.tick", json!({})), Err(FAILED));
    assert_eq!(f.refs.borrow().len(), calls);
    assert!(f.protected.borrow().contains(PROXY));
    f.data.borrow_mut().insert("catalog".into(), saved);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    assert!(!f.protected.borrow().contains(PROXY));
    assert!(f.protected.borrow().contains(LOGIN));
}

#[test]
fn endpoint_rejects_embedded_ports_without_rejecting_ipv6() {
    let f = Fixture::default();
    for host in ["host.test:65536", "host.test:22", "host.test:", "[::1]:0"] {
        let mut proxy = conn("valid.test");
        proxy["route"] = json!({"kind":"proxy","protocol":"socks5","host":host,"port":1080});
        for draft in [conn(host), proxy] {
            assert_eq!(
                f.http("POST", "/connections", json!({"connection":draft})),
                Err(BAD)
            );
        }
    }
    assert!(f.list()["connections"].as_array().unwrap().is_empty());
    for host in ["localhost", "::1", "[::1]", "2001:db8::1"] {
        f.create(conn(host));
    }
}

fn inline_request() -> Value {
    json!({
        "connection":{"name":"target","host":"target.test","port":22,"type":"ssh"},
        "requestId":LOGIN,
        "inlineCredential":{"type":"password","name":"inline","username":"guest","password":SECRET}
    })
}

#[test]
fn inline_save_stages_once_and_rejects_replay_stale_edits_and_jump_conflicts() {
    let f = Fixture::default();
    let request = inline_request();
    let save = || f.http("POST", "/connections", request.clone());
    let result = save().unwrap();
    let id = result["body"]["credentialId"].as_str().unwrap();
    assert!(valid_id(id));
    assert_eq!(
        f.refs
            .borrow()
            .iter()
            .find(|r| r["reserve"] == true)
            .unwrap()["inline"]["id"],
        id
    );
    assert_eq!(
        f.refs.borrow().last().unwrap()["snapshot"],
        json!({"pendingId":id,"inlineId":id,"revision":1})
    );
    assert_eq!(save(), Err(Problem(409, "CONNECTIONS_EDIT_CHANGED")));
    assert!(!f.list().to_string().contains("inlineId"));
    let path = format!("/connections/{LOGIN}");
    let mut edited = inline_request();
    edited.as_object_mut().unwrap().remove("requestId");
    edited["expectedUpdatedAt"] = result["body"]["updatedAt"].clone();
    let mut peer = conn("peer.test");
    peer["route"] = json!({"kind":"jump","connectionIds":[LOGIN]});
    f.create(peer);
    edited["connection"]["route"] =
        json!({"kind":"proxy","protocol":"socks5","host":"proxy.test","port":1080});
    let before = f.refs.borrow().len();
    assert_eq!(
        f.http("PUT", &path, edited.clone()),
        Err(Problem(409, "CONNECTIONS_JUMP_IN_USE"))
    );
    assert_eq!(f.refs.borrow().len(), before);
    edited["connection"]
        .as_object_mut()
        .unwrap()
        .remove("route");
    let next = f.http("PUT", &path, edited.clone()).unwrap();
    assert_ne!(next["body"]["credentialId"], id);
    // An older, originally unlinked editor cannot silently detach the newly
    // committed material with a notes-only save.
    let stale = json!({"connection":{"type":"ssh","host":"target.test","name":"target","port":22,"notes":"stale"},"expectedUpdatedAt":result["body"]["updatedAt"]});
    assert_eq!(
        f.http("PUT", &path, stale),
        Err(Problem(409, "CONNECTIONS_EDIT_CHANGED"))
    );
    assert_eq!(
        f.http("GET", &path, Value::Null).unwrap()["body"],
        next["body"]
    );
    assert!(next["body"]["updatedAt"].as_i64() > result["body"]["updatedAt"].as_i64());
    let before = f.refs.borrow().len();
    assert_eq!(
        f.http("PUT", &path, edited),
        Err(Problem(409, "CONNECTIONS_EDIT_CHANGED"))
    );
    assert_eq!(f.refs.borrow().len(), before);
}

#[test]
fn interrupted_inline_write_never_exposes_a_dangling_catalog_and_recovers_at_restart() {
    let f = Fixture::default();
    Database::default().store(&f).unwrap();
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    f.fail_final.set(true);
    f.lost_reply.set(true);
    assert_eq!(
        f.http("POST", "/connections", inline_request()),
        Err(PENDING)
    );
    assert!(f.events.borrow().is_empty());
    assert!(reset());
    let id = format!("/connections/{LOGIN}");
    for (method, path) in [
        ("GET", "/catalog"),
        ("GET", id.as_str()),
        ("DELETE", id.as_str()),
    ] {
        assert_eq!(f.http(method, path, Value::Null), Err(PENDING));
    }
    for method in ["get", "ssh.route", "ssh.trust"] {
        assert_eq!(rpc(&f, method, json!({"id":LOGIN})), Err(PENDING));
    }
    assert_eq!(dispatch(&f, "plugin.tick", json!({})), Err(FAILED));
    assert!(f.events.borrow().is_empty());
    f.fail_final.set(false);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    assert_eq!(f.events.borrow().len(), 1);
    let saved = f.list();
    assert_eq!(saved["connections"].as_array().unwrap().len(), 1);
    assert_eq!(
        f.refs
            .borrow()
            .iter()
            .filter(|r| r["reserve"] == true)
            .count(),
        1
    );
    assert!(f
        .protected
        .borrow()
        .contains(saved["connections"][0]["credentialId"].as_str().unwrap()));
}

#[test]
fn cancellation_or_failed_catalog_commit_confirms_the_previous_snapshot() {
    for cancel in [true, false] {
        let f = Fixture::default();
        let kept = f.create(conn("kept.test"));
        if cancel {
            f.cancel_references.set(true);
        } else {
            f.reject.set(Some("catalog"));
        }
        assert_eq!(
            f.http("POST", "/connections", inline_request()),
            Err(FAILED)
        );
        let last = f.refs.borrow().last().cloned().unwrap();
        assert_eq!(last["snapshot"]["revision"], 1);
        assert!(last["snapshot"]["inlineId"].is_null());
        assert_eq!(last["any"], json!([LOGIN]));
        assert!(f.pending.borrow().is_none());
        assert!(reset());
        let catalog = f.list();
        assert_eq!(catalog["connections"].as_array().unwrap().len(), 1);
        assert_eq!(catalog["connections"][0]["id"], kept);
    }
}

#[test]
fn inline_reservation_requires_a_matching_receipt_and_a_readable_catalog() {
    let f = Fixture::default();
    Database::default().store(&f).unwrap();
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    f.invalid_ack.set(true);
    f.fail_final.set(true);
    assert_eq!(
        f.http("POST", "/connections", inline_request()),
        Err(FAILED)
    );
    let index = f.data.borrow_mut().remove("catalog").unwrap();
    assert!(reset());
    f.fail_final.set(false);
    assert_eq!(dispatch(&f, "plugin.tick", json!({})), Err(FAILED));
    assert!(f.pending.borrow().is_some());
    assert_eq!(
        f.http("POST", "/connections", inline_request()),
        Err(FAILED)
    );
    assert!(f.get("catalog").unwrap().is_null());
    assert!(f.pending.borrow().is_some());
    f.data.borrow_mut().insert("catalog".into(), index);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    assert!(f.pending.borrow().is_none());
    assert_eq!(f.list()["connections"], json!([]));
}

#[test]
fn ordinary_catalog_remains_readable_while_restart_recovery_is_rate_limited() {
    let f = Fixture::default();
    let id = f.create(conn("example.test"));
    assert!(reset());
    f.fail_final.set(true);
    let tick = || dispatch(&f, "plugin.tick", json!({}));
    assert_eq!(tick(), Err(FAILED));
    assert_eq!(tick(), Err(FAILED));
    let attempts = f.refs.borrow().len();
    for _ in 0..15 {
        tick().unwrap();
    }
    assert_eq!(f.refs.borrow().len(), attempts);
    assert_eq!(rpc(&f, "get", json!({"id":id})).unwrap().1["id"], id);
    f.fail_final.set(false);
    tick().unwrap();
    assert_eq!(f.refs.borrow().len(), attempts + 1);
    tick().unwrap();
    assert_eq!(f.refs.borrow().len(), attempts + 1);
}

#[test]
fn a_completed_inline_save_survives_temporary_reference_cleanup_failure() {
    let f = Fixture::default();
    let other = f.create(conn("other.test"));
    f.fail_final.set(true);
    assert_eq!(
        f.http("POST", "/connections", inline_request()),
        Err(PENDING)
    );
    assert_eq!(
        f.http("GET", &format!("/connections/{other}"), Value::Null)
            .unwrap()["body"]["id"],
        other
    );
    assert_eq!(rpc(&f, "get", json!({"id":other})).unwrap().1["id"], other);
    assert_eq!(f.http("GET", "/catalog", Value::Null), Err(PENDING));
    f.fail_final.set(false);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    assert!(reset());
    f.published_metadata.set(true);
    f.fail_final.set(true);
    assert_eq!(f.list()["connections"].as_array().unwrap().len(), 2);
    assert_eq!(dispatch(&f, "plugin.tick", json!({})), Err(FAILED));
    f.fail_final.set(false);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
}

#[test]
fn only_acknowledged_reservations_allow_writes_or_map_domain_errors() {
    let f = Fixture::default();
    let mut c = conn("server.test");
    c["route"] = json!({"kind":"proxy","protocol":"socks5","host":"proxy.test","port":1080,"credentialId":PROXY});
    for reply in [
        json!({"status":200}),
        json!({"status":404,"body":{"code":"HTTP_NOT_FOUND"}}),
        json!({"status":409,"body":{"code":"CREDENTIALS_KEY_TYPE_UNSUPPORTED","id":LOGIN}}),
        json!({"status":409,"body":{"code":"UNKNOWN","id":PROXY}}),
    ] {
        f.reservation_reply.replace(Some(reply));
        assert_eq!(
            f.http("POST", "/connections", json!({"connection":c})),
            Err(FAILED)
        );
        assert_eq!(f.list()["revision"], 0);
        assert!(f.protected.borrow().is_empty());
    }
}

#[test]
fn inline_operation_must_never_confirm_a_proxy_reference() {
    let f = Fixture::default();
    let mut target = conn("server.test");
    target["route"] = json!({"kind":"proxy","protocol":"socks5","host":"proxy.test","port":1080,"credentialId":PROXY});
    f.create(target);
    f.pending.replace(Some(PROXY.to_string()));
    assert!(reset());
    assert_eq!(dispatch(&f, "plugin.tick", json!({})), Err(FAILED));
    assert_eq!(f.pending.borrow().as_deref(), Some(PROXY));
    assert!(f.refs.borrow().last().unwrap().get("snapshot").is_none());
}

#[test]
fn trust_is_atomic_and_scoped_to_the_selected_route() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("target.test");
    target["notes"] = json!("private notes");
    target["route"] = json!({"kind":"jump","connectionIds":[jump]});
    let id = f.create(target);
    let path = || rpc(&f, "ssh.route", json!({"id":id})).unwrap().1["hops"].clone();
    let route = path();
    assert_eq!(route[0]["id"], jump);
    assert_eq!(route[1]["id"], id);
    assert!(!route.to_string().contains("private notes"));
    let make = |route: &Value| {
        json!({"id":id,"hops":[
            {"id":jump,"revision":route[0]["revision"],"expected":pin('B'),"remember":true},
            {"id":id,"revision":route[1]["revision"],"expected":pin('A'),"remember":true}
        ]})
    };
    let save = |v| rpc(&f, "ssh.trust", v);
    let mut invalid = make(&route);
    invalid["hops"][1]["expected"] = json!("bad");
    assert_eq!(save(invalid), Err(BAD));
    assert_eq!(path(), route);
    let changed = || Problem(409, "CONNECTIONS_TARGET_CHANGED");
    f.http(
        "PUT",
        &format!("/connections/{jump}"),
        json!({"connection":conn("other.test")}),
    )
    .unwrap();
    assert_eq!(save(make(&route)), Err(changed()));
    let current = path();
    let unrelated = f.create(conn("unrelated.test"));
    f.reject.set(Some("catalog"));
    assert_eq!(save(make(&current)), Err(FAILED));
    f.reject.set(None);
    assert_eq!(path(), current);
    save(make(&current)).unwrap();
    assert_eq!(path()[0]["pin"], pin('B'));
    assert_eq!(path()[1]["pin"], pin('A'));
    assert!(rpc(&f, "get", json!({"id":unrelated})).is_ok());
    let mut stale = make(&current);
    stale["hops"][1]["expected"] = json!(pin('C'));
    assert_eq!(save(stale), Err(changed()));
    assert_eq!(path()[1]["pin"], pin('A'));
    assert!(!f.list().to_string().contains("SHA256:"));
}
