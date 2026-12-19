use super::*;
use crate::model::{Connection, Profile};
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::Response;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::CStr,
    net::TcpListener,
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
    attempts: RefCell<Vec<Value>>,
    cancelled: Cell<bool>,
    cancel_after_checks: Cell<Option<usize>>,
    cancel_at: Cell<Option<(&'static str, usize)>>,
    waiting: Cell<usize>,
    polls: Cell<usize>,
    closed_jobs: Cell<usize>,
    released_jobs: RefCell<std::collections::HashSet<usize>>,
    malformed_poll: Cell<bool>,
    closed: RefCell<Vec<String>>,
    rotated: Cell<bool>,
    ssh_error: Cell<Option<&'static str>>,
    metadata_missing: Cell<bool>,
    update_during_dial: Cell<bool>,
    rename_during_dial: Cell<bool>,
    omit_shell: Cell<bool>,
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
    fn uuid(&self) -> Result<String, Problem> {
        self.next.set(self.next.get() + 1);
        Ok(format!("cccccccc-1111-4444-8888-{:012}", self.next.get()))
    }
    fn invoke(&self, method: &CStr, request: Value) -> Result<Value, Problem> {
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(request["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(request["key"].as_str().unwrap(), &request["value"])?;
            return Ok(json!({}));
        }
        match method.to_bytes() {
            b"request.cancelled" => {
                if let Some(remaining) = self.cancel_after_checks.get() {
                    if remaining == 0 {
                        self.cancelled.set(true);
                    } else {
                        self.cancel_after_checks.set(Some(remaining - 1));
                    }
                }
                Ok(json!({"cancelled":self.cancelled.get()}))
            }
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
                if let Some((method, issued)) = self.cancel_at.get() {
                    if request["method"] == method && self.attempts.borrow().len() == issued {
                        self.cancelled.set(true);
                    }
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
                    (CREDENTIALS, "resolve") => (
                        200,
                        json!({"type":"password","username":"fixture-user","password":SECRET,"updatedAt":99}),
                    ),
                    (CREDENTIALS, "get") if self.published_metadata.get() => {
                        (200, json!({"id":input["id"]}))
                    }
                    (CREDENTIALS, "get")
                        if self.metadata_missing.get()
                            || self.pending.borrow().as_deref() == input["id"].as_str() =>
                    {
                        (404, Value::Null)
                    }
                    (CREDENTIALS, "get") => {
                        let connected = self.polls.get() > 0;
                        let version = if connected && self.update_during_dial.get() {
                            100
                        } else {
                            99
                        };
                        let user = if connected && self.rename_during_dial.get() {
                            "renamed"
                        } else {
                            "fixture-user"
                        };
                        (
                            200,
                            json!({"id":input["id"],"updatedAt":version,"username":user}),
                        )
                    }
                    (SSH, "ssh.close") => {
                        self.closed
                            .borrow_mut()
                            .push(input["handle"].as_str().unwrap().to_owned());
                        (200, Value::Null)
                    }
                    (SSH, "ssh.connect") => {
                        self.attempts.borrow_mut().push(input.clone());
                        (
                            202,
                            json!({"job":format!("job-{}",self.attempts.borrow().len())}),
                        )
                    }
                    (SSH, "ssh.connect.close") => {
                        let job = self.job(input);
                        assert!(self.released_jobs.borrow_mut().insert(job));
                        self.closed_jobs.set(self.closed_jobs.get() + 1);
                        (200, json!({}))
                    }
                    (SSH, "ssh.connect.poll") => {
                        let job = self.job(input);
                        self.polls.set(self.polls.get() + 1);
                        if self.malformed_poll.get() {
                            return Ok(json!({"status":202,"body":{"job":"unrelated"}}));
                        }
                        if self.waiting.get() > 0
                            && (self.cancel_at.get().is_none() || self.cancelled.get())
                        {
                            self.waiting.set(self.waiting.get() - 1);
                            return Ok(json!({"status":202,"body":input}));
                        }
                        let input = self.attempts.borrow()[job - 1].clone();
                        let expected = if input["host"] == "jump.test" {
                            pin('B')
                        } else if self.rotated.get() {
                            pin('C')
                        } else {
                            pin('A')
                        };
                        if let Some(code) = self.ssh_error.get() {
                            (409, json!({"code":code,"detail":SECRET}))
                        } else if input["hostKeyFingerprint"] != expected {
                            (
                                409,
                                json!({"code":"SSH_HOST_KEY_REJECTED","fingerprint":expected,"privateDetail":SECRET}),
                            )
                        } else {
                            let mut response = json!({"handle":format!("transport-{job}"),"fingerprint":expected,"username":input["username"]});
                            if input.get("terminal").is_some() && !self.omit_shell.get() {
                                response["shell"] = json!("pty-handle");
                            }
                            (200, response)
                        }
                    }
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

fn drive(f: &Fixture, mut result: Value) -> Result<Value, Problem> {
    while let Some(ticket) = result.get("wait") {
        assert_eq!(result, json!({"wait":ticket}));
        result = dispatch(f, "request.resume", json!({"id":ticket}))?;
    }
    Ok(result)
}

fn rpc(f: &Fixture, method: &str, input: Value) -> Response {
    let result = dispatch(f, "rpc.handle", json!({"method":method,"input":input}))?;
    let mut done = drive(f, result)?;
    Ok((done["status"].as_u64().unwrap() as u16, done["body"].take()))
}

impl Fixture {
    fn job(&self, input: &Value) -> usize {
        let job = input["job"]
            .as_str()
            .unwrap()
            .strip_prefix("job-")
            .unwrap()
            .parse::<usize>()
            .unwrap();
        assert!((1..=self.attempts.borrow().len()).contains(&job));
        assert_eq!(input, &json!({"job":format!("job-{job}")}));
        assert!(!self.released_jobs.borrow().contains(&job));
        job
    }
    fn http(&self, method: &str, path: &str, body: Value) -> Result<Value, Problem> {
        let result = dispatch(
            self,
            "http.handle",
            json!({"method":method,"path":path,"body":body}),
        )?;
        let result = drive(self, result)?;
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
    fn test(&self, body: Value) -> Value {
        let r = self.http("POST", "/connections/test", body).unwrap();
        assert_eq!(r["status"], 200);
        r["body"]["result"].clone()
    }
    fn list(&self) -> Value {
        self.http("GET", "/catalog", Value::Null).unwrap()["body"].clone()
    }
    fn last(&self) -> Value {
        self.attempts.borrow().last().unwrap().clone()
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
    assert_eq!(
        rpc(&f, "dial", json!({"id":id,"hostKeyFingerprint":pin('A')}))
            .unwrap()
            .0,
        200
    );
    let args = f.last();
    assert_eq!(args["proxy"]["type"], "socks5");
    assert_eq!(args["proxy"]["password"], SECRET);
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
    c["credentialId"] = json!(LOGIN);
    c["route"]["credentialId"] = json!(PROXY);
    c["route"]["protocol"] = json!("http-connect");
    f.ssh_error.set(Some("SSH_CONNECTION_REFUSED"));
    let result = f.test(json!({"connection":c}));
    assert_eq!(
        result["issue"],
        json!({"code":"CONNECTIONS_PROXY_FAILED","stage":"proxy","host":"proxy.test","port":1080})
    );
    assert_eq!(f.last()["proxy"]["type"], "http-connect");
}

#[test]
fn host_trust_and_transport_cleanup() {
    let f = Fixture::default();
    let mut c = conn("server.test");
    let id = f.create(c.clone());
    let ask = rpc(&f, "dial", json!({"id":id})).unwrap();
    assert_eq!(ask.0, 409);
    assert_eq!(ask.1["code"], "CONNECTIONS_TARGET_HOST_KEY_CONFIRM");
    assert!(ask.1.get("privateDetail").is_none());
    f.reject.set(Some("catalog"));
    assert_eq!(
        rpc(&f, "dial", json!({"id":id,"hostKeyFingerprint":pin('A')})),
        Err(FAILED)
    );
    assert_eq!(f.closed.borrow().len(), 1);
    f.reject.set(None);
    let (_, saved) = rpc(&f, "dial", json!({"id":id,"hostKeyFingerprint":pin('A')})).unwrap();
    assert!(saved["handle"].is_string());
    assert_eq!(saved["origin"]["fingerprint"], pin('A'));
    assert_eq!(saved["origin"]["binding"].as_str().unwrap().len(), 64);
    assert!(saved.get("credentialUpdatedAt").is_none());
    assert_eq!(rpc(&f, "dial", json!({"id":id})).unwrap().0, 200);
    assert_eq!(f.closed.borrow().len(), 1);
    f.metadata_missing.set(true);
    assert_eq!(
        rpc(&f, "dial", json!({"id":id})).unwrap().1["code"],
        "CONNECTIONS_CREDENTIAL_CHANGED"
    );
    assert_eq!(f.closed.borrow().len(), 2);
    f.metadata_missing.set(false);
    f.rotated.set(true);
    let (_, changed) = rpc(&f, "dial", json!({"id":id})).unwrap();
    assert_eq!(changed["code"], "CONNECTIONS_TARGET_HOST_KEY_CHANGED");
    assert_eq!(changed["previousFingerprint"], pin('A'));
    assert_eq!(changed["fingerprint"], pin('C'));
    c["host"] = json!("moved.test");
    assert_eq!(
        f.test(json!({"connection":c,"connectionId":id}))["issue"]["code"],
        "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
    );
    f.http(
        "PUT",
        &format!("/connections/{id}"),
        json!({"connection":c}),
    )
    .unwrap();
    assert_eq!(
        rpc(&f, "dial", json!({"id":id})).unwrap().1["code"],
        "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
    );
}

#[test]
fn test_only_remembers_requested_hops_after_success() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut c = conn("server.test");
    c["route"] = json!({"kind":"jump","connectionIds":[jump]});
    c["credentialId"] = Value::Null;
    let mut input = json!({"connection":c,"credential":{"type":"password","username":" draft ","password":SECRET}});
    assert_eq!(
        f.test(input.clone())["issue"]["code"],
        "CONNECTIONS_JUMP_HOST_KEY_CONFIRM"
    );
    input["jumpHostFingerprints"] = json!({&jump:pin('B')});
    input["rememberJumpHosts"] = json!([jump]);
    assert_eq!(
        f.test(input.clone())["issue"]["code"],
        "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
    );
    assert!(Database::load(&f).unwrap().jump_pins.is_empty());
    assert_eq!(f.closed.borrow().len(), 1);
    input["targetFingerprint"] = json!(pin('A'));
    assert_eq!(f.test(input.clone())["ok"], true);
    assert_eq!(f.last()["ownJump"], true);
    assert_eq!(f.last()["username"], "draft");
    assert_eq!(f.closed.borrow().len(), 2);
    input
        .as_object_mut()
        .unwrap()
        .remove("jumpHostFingerprints");
    input["credential"] = json!({"type":"privateKey","username":"draft","privateKey":"fixture-key","passphrase":null});
    assert_eq!(f.test(input)["ok"], true);
    assert_eq!(f.last()["privateKey"], "fixture-key");
    assert!(f.last().get("passphrase").is_none());
    let db = Database::load(&f).unwrap();
    assert!(db.target_pins.is_empty());
    assert_eq!(db.jump_pins[&jump], pin('B'));
    let raw = serde_json::to_string(&db).unwrap();
    assert!(!raw.contains("fixture-key") && !raw.contains(SECRET));
    assert_eq!(f.closed.borrow().len(), 3);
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
    assert_eq!(
        f.http(
            "POST",
            "/connections/test",
            json!({"connection":conn("a"),"targetFingerprint":"bad"})
        ),
        Err(BAD)
    );
    assert_eq!(f.http("POST","/connections/test",json!({"connection":conn("a"),"credential":{"type":"password","username":"u","password":"p","extra":1}})),Err(BAD));
    assert!(f.data.borrow().is_empty());
    assert!(f.attempts.borrow().is_empty());
}

#[test]
fn desktop_connection_uses_only_loopback_fixture() {
    let f = Fixture::default();
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let input = json!({"connection":{"name":"local","host":"127.0.0.1","type":"rdp","port":socket.local_addr().unwrap().port()}});
    assert_eq!(f.test(input.clone())["ok"], true);
    drop(socket);
    assert_eq!(f.test(input)["issue"]["code"], "CONNECTIONS_PORT_REFUSED");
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
fn desktop_ipv6_test_and_saved_address_match() {
    let f = Fixture::default();
    for protocol in ["rdp", "vnc"] {
        // Address normalization must also be tested on hosts without an IPv6 loopback.
        let socket = TcpListener::bind("[::1]:0").ok();
        let port = socket
            .as_ref()
            .map_or(5900, |s| s.local_addr().unwrap().port());
        let draft = json!({"name":"local","host":"[::1]","type":protocol,"port":port});
        let id = f.create(draft.clone());
        let saved = rpc(&f, "get", json!({"id":id})).unwrap().1;
        assert_eq!(saved["host"], "::1");
        if socket.is_some() {
            assert_eq!(f.test(json!({"connection":draft}))["ok"], true);
            std::net::TcpStream::connect((saved["host"].as_str().unwrap(), port)).unwrap();
        }
        let mut invalid = draft;
        for host in ["[localhost]", "[::1]:5900", "[::1", "::1]"] {
            invalid["host"] = json!(host);
            assert!(matches!(Profile::parse(invalid.clone()), Err(BAD)));
        }
    }
}

#[test]
fn desktop_cancellation_stops_at_lookup_and_connect_boundaries() {
    for checks in 0..=2 {
        let f = Fixture::default();
        f.cancel_after_checks.set(Some(checks));
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        socket.set_nonblocking(true).unwrap();
        let port = socket.local_addr().unwrap().port();
        let result = f.test(
            json!({"connection":{"name":"local","host":"127.0.0.1","type":"vnc","port":port}}),
        );
        assert_eq!(result["ok"], false);
        assert_eq!(result["issue"]["code"], "CONNECTIONS_OPERATION_CANCELLED");
        if checks < 2 {
            assert_eq!(
                socket.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        } else {
            socket.accept().unwrap();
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
        let bytes = STANDARD.decode(part["data"].as_str().unwrap()).unwrap();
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
fn dial_waits_for_the_same_job_and_releases_malformed_replies() {
    let f = Fixture::default();
    let id = f.create(conn("server.test"));
    f.waiting.set(2);
    let (_, result) = rpc(&f, "dial", json!({"id":id,"hostKeyFingerprint":pin('A')})).unwrap();
    assert_eq!(result["connectionId"], id);
    assert_eq!(result["name"], "server.test");
    assert_eq!(result["allowDirectTransfer"], true);
    for name in [
        "route",
        "username",
        "credentialId",
        "credentialUpdatedAt",
        "fingerprint",
        "host",
        "port",
    ] {
        assert!(result.get(name).is_none());
    }
    assert_eq!(result["serverIdentity"].as_str().unwrap().len(), 64);
    assert_eq!(result["routeIdentity"].as_str().unwrap().len(), 64);
    assert_eq!(result["handle"], "transport-1");
    assert_eq!(f.attempts.borrow().len(), 1);
    assert_eq!(f.polls.get(), 3);
    assert_eq!(f.closed_jobs.get(), 1);
    assert!(f.closed.borrow().is_empty());
    f.malformed_poll.set(true);
    let (status, problem) = rpc(&f, "dial", json!({"id":id})).unwrap();
    assert_eq!(status, 409);
    assert_eq!(problem["code"], "CONNECTIONS_DIAL_FAILED");
    assert_eq!(f.closed_jobs.get(), 2);
    assert_eq!(f.attempts.borrow().len(), 2);
}

#[test]
fn cancelling_a_handshake_closes_the_current_owner_only() {
    for (event, attempts, waiting, polls, released) in [
        ("ssh.connect", 1, 0, 1, "transport-1"),
        ("ssh.connect.poll", 2, 1, 2, "transport-1"),
        ("ssh.connect.poll", 2, 0, 2, "transport-2"),
        ("get", 2, 0, 2, "transport-2"),
    ] {
        let f = Fixture::default();
        let jump = f.create(conn("jump.test"));
        let mut target = conn("server.test");
        target["route"] = json!({"kind":"jump","connectionIds":[jump]});
        let id = f.create(target);
        f.cancel_at.set(Some((event, attempts)));
        f.waiting.set(waiting);
        let (status, problem) = rpc(
            &f,
            "dial",
            json!({"id":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{jump:pin('B')}}),
        )
        .unwrap();
        assert_eq!(status, 409);
        assert_eq!(problem["code"], "SSH_OPERATION_CANCELLED");
        assert_eq!(f.polls.get(), polls);
        assert_eq!(f.closed_jobs.get(), 2);
        assert_eq!(*f.closed.borrow(), [released]);
    }
    let f = Fixture::default();
    let id = f.create(conn("server.test"));
    f.cancelled.set(true);
    let (_, problem) = rpc(&f, "dial", json!({"id":id})).unwrap();
    assert_eq!(problem["code"], "SSH_OPERATION_CANCELLED");
    assert!(f.attempts.borrow().is_empty());
}

#[test]
fn missing_target_credential_stops_before_opening_a_jump() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"kind":"jump","connectionIds":[jump]});
    target["credentialId"] = Value::Null;
    let id = f.create(target);
    let (status, issue) = rpc(&f, "dial", json!({"id":id})).unwrap();
    assert_eq!(status, 409);
    assert_eq!(issue["code"], "CONNECTIONS_CREDENTIAL_REQUIRED");
    assert_eq!(issue["stage"], "target");
    assert!(f.attempts.borrow().is_empty());
}

#[test]
fn reconnect_checks_target_and_credentials_before_opening_a_jump() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    let route = json!({"kind":"jump","connectionIds":[jump]});
    target["route"] = route.clone();
    let id = f.create(target);
    let initial =
        json!({"id":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')}});
    let (status, result) = rpc(&f, "dial", initial.clone()).unwrap();
    assert_eq!(status, 200);
    assert_eq!(result["allowDirectTransfer"], false);
    let mut request = json!({"id":id,"expectedOrigin":result["origin"],"expectedRoute":result["routeIdentity"],"jumpHostFingerprints":{&jump:pin('B')}});
    request["expectedOrigin"]["manual"] = json!(false);
    request["expectedOrigin"]["host"] = json!("SERVER.TEST");
    let attempts = f.attempts.borrow().len();
    for (field, value, code) in [
        ("host", json!("other.test"), "CONNECTIONS_TARGET_CHANGED"),
        ("port", json!(2222), "CONNECTIONS_TARGET_CHANGED"),
        (
            "binding",
            json!("a".repeat(64)),
            "CONNECTIONS_CREDENTIAL_CHANGED",
        ),
    ] {
        let mut wrong = request.clone();
        wrong["expectedOrigin"][field] = value;
        let (status, problem) = rpc(&f, "dial", wrong.clone()).unwrap();
        assert_eq!(status, 409);
        assert_eq!(problem["code"], code);
        if matches!(field, "host" | "port") {
            wrong["expectedOrigin"]["manual"] = json!(true);
            assert_eq!(rpc(&f, "dial", wrong).unwrap().1["code"], code);
        }
    }
    let mut rerouted = request.clone();
    rerouted["expectedRoute"] = json!("a".repeat(64));
    assert_eq!(
        rpc(&f, "dial", rerouted).unwrap().1["code"],
        "CONNECTIONS_TARGET_CHANGED"
    );
    for changed in [&f.rename_during_dial, &f.update_during_dial] {
        changed.set(true);
        assert_eq!(
            rpc(&f, "dial", request.clone()).unwrap().1["code"],
            "CONNECTIONS_CREDENTIAL_CHANGED"
        );
        changed.set(false);
    }
    let mut files = request.clone();
    files.as_object_mut().unwrap().remove("expectedRoute");
    files["expectedOrigin"]["binding"] = json!("b".repeat(64));
    assert_eq!(
        rpc(&f, "dial", files).unwrap().1["code"],
        "CONNECTIONS_TARGET_CHANGED"
    );
    assert_eq!(f.attempts.borrow().len(), attempts);
    let (status, again) = rpc(&f, "dial", request.clone()).unwrap();
    assert_eq!(status, 200);
    assert_eq!(again["origin"], result["origin"]);
    assert_eq!(again["serverIdentity"], result["serverIdentity"]);
    let mut manual = request;
    manual["expectedOrigin"]["manual"] = json!(true);
    manual["expectedOrigin"]["binding"] = json!("a".repeat(64));
    manual.as_object_mut().unwrap().remove("expectedRoute");
    assert_eq!(rpc(&f, "dial", manual).unwrap().0, 200);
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
fn dial_attaches_the_requested_terminal_only_to_the_target() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"kind":"jump","connectionIds":[jump]});
    let id = f.create(target);
    let terminal = json!({"term":"xterm-256color","cols":80,"rows":25});
    let mut request = json!({"id":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')},"terminal":terminal});
    for field in ["terminal", "expectedOrigin", "expectedRoute"] {
        let mut invalid = request.clone();
        invalid[field] = Value::Null;
        assert_eq!(rpc(&f, "dial", invalid), Err(BAD));
    }
    for (field, bad) in [
        ("term", json!("line\nfeed")),
        ("rows", json!(0)),
        ("cols", json!(4097)),
        ("extra", json!(true)),
    ] {
        let mut invalid = request.clone();
        invalid["terminal"][field] = bad;
        assert_eq!(rpc(&f, "dial", invalid), Err(BAD));
    }
    assert!(f.attempts.borrow().is_empty());
    let (_, reply) = rpc(&f, "dial", request.clone()).unwrap();
    assert_eq!(reply["shell"], "pty-handle");
    assert_eq!(reply["handle"], "transport-2");
    assert!(f.attempts.borrow()[0].get("terminal").is_none());
    assert_eq!(f.last()["terminal"], terminal);
    assert!(f.last().get("updatedAt").is_none());

    f.omit_shell.set(true);
    let (status, problem) = rpc(&f, "dial", request.clone()).unwrap();
    assert_eq!(status, 409);
    assert_eq!(problem["code"], "SSH_CHANNEL_FAILED");
    assert_eq!(*f.closed.borrow(), ["transport-4"]);
    request.as_object_mut().unwrap().remove("terminal");
    let (status, reply) = rpc(&f, "dial", request).unwrap();
    assert_eq!(status, 200);
    assert!(reply.get("shell").is_none());
    assert!(f.last().get("terminal").is_none());
}

#[test]
fn credential_edits_during_first_dial_and_reconnect_close_the_new_transport() {
    let origin = {
        let f = Fixture::default();
        let id = f.create(conn("server.test"));
        rpc(&f, "dial", json!({"id":id,"hostKeyFingerprint":pin('A')}))
            .unwrap()
            .1["origin"]
            .clone()
    };
    for manual in [None, Some(true), Some(false)] {
        for rename in [false, true] {
            let f = Fixture::default();
            let id = f.create(conn("server.test"));
            f.update_during_dial.set(!rename);
            f.rename_during_dial.set(rename);
            let mut request = json!({"id":id,"hostKeyFingerprint":pin('A'),"terminal":{"term":"xterm","cols":80,"rows":25}});
            if let Some(manual) = manual {
                request["expectedOrigin"] = origin.clone();
                request["expectedOrigin"]["manual"] = json!(manual);
            }
            let (status, problem) = rpc(&f, "dial", request).unwrap();
            assert_eq!(status, 409);
            assert_eq!(problem["code"], "CONNECTIONS_CREDENTIAL_CHANGED");
            assert_eq!(*f.closed.borrow(), ["transport-1"]);
            assert_eq!(f.closed_jobs.get(), 1);
            assert!(Database::load(&f).unwrap().target_pins.is_empty());
        }
    }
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
    for method in ["get", "dial"] {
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
            f.cancel_at.set(Some(("references", 0)));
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
fn first_dial_rejects_superseded_connection_before_any_ssh_attempt() {
    let f = Fixture::default();
    let id = f.create(conn("one.test"));
    let prior = rpc(&f, "get", json!({"id":id})).unwrap().1;
    let next = f
        .http(
            "PUT",
            &format!("/connections/{id}"),
            json!({"connection":conn("two.test"),
        "expectedUpdatedAt":prior["revision"]}),
        )
        .unwrap();
    assert_eq!(next["status"], 200);
    let request = json!({"id":id,"expectedUpdatedAt":prior["revision"]});
    let (status, problem) = rpc(&f, "dial", request).unwrap();
    assert_eq!(status, 409);
    assert_eq!(problem["code"], "CONNECTIONS_TARGET_CHANGED");
    assert!(f.attempts.borrow().is_empty());
    for bad in [json!(-1), json!(true), Value::Null] {
        assert_eq!(
            rpc(&f, "dial", json!({"id":id,"expectedUpdatedAt":bad})),
            Err(BAD)
        );
    }
    assert!(f.attempts.borrow().is_empty());
    let fresh = json!({"id":id,"expectedUpdatedAt":next["body"]["updatedAt"],"hostKeyFingerprint":pin('A')});
    assert_eq!(rpc(&f, "dial", fresh).unwrap().0, 200);
    assert_eq!(f.attempts.borrow().len(), 1);
}

fn begin(f: &Fixture, id: &str) -> Value {
    let turn = dispatch(
        f,
        "rpc.handle",
        json!({"method":"dial","input":{"id":id,"hostKeyFingerprint":pin('A')}}),
    )
    .unwrap();
    assert!(turn["wait"].as_str().is_some_and(valid_id));
    assert_eq!(turn, json!({"wait":turn["wait"]}));
    turn
}

#[test]
fn independent_edit_survives_a_later_trust_commit() {
    let f = Fixture::default();
    let target = f.create(conn("a.test"));
    let other = f.create(conn("b.test"));
    f.waiting.set(1);
    let waiting = begin(&f, &target);
    let reads = f.catalog_reads.get();
    let more = dispatch(&f, "request.resume", json!({"id":waiting["wait"]})).unwrap();
    assert_eq!(more, waiting);
    assert_eq!(reads, f.catalog_reads.get());
    let mut edited = conn("b.test");
    edited["name"] = json!("other edit");
    edited["tags"] = json!(["New group"]);
    f.http(
        "PUT",
        &format!("/connections/{other}"),
        json!({"connection":edited}),
    )
    .unwrap();
    let while_waiting = f.list();
    let result = drive(&f, more).unwrap();
    assert_eq!(result["status"], 200);
    assert_eq!(while_waiting, f.list());
    assert_eq!(
        f.http("GET", &format!("/connections/{other}"), Value::Null)
            .unwrap()["body"]["name"],
        "other edit"
    );
    assert_eq!(Database::load(&f).unwrap().target_pins[&target], pin('A'));
    assert_eq!(f.closed_jobs.get(), 1);
    assert!(dial::idle());
}

#[test]
fn changed_or_removed_target_and_concurrent_pin_close_the_late_transport() {
    for change in ["edit", "delete", "pin"] {
        let f = Fixture::default();
        let id = f.create(conn("a.test"));
        let waiting = begin(&f, &id);
        let path = format!("/connections/{id}");
        match change {
            "edit" => {
                f.http("PUT", &path, json!({"connection":conn("moved.test")}))
                    .unwrap();
            }
            "delete" => {
                f.http("DELETE", &path, Value::Null).unwrap();
            }
            _ => {
                let mut db = Database::load(&f).unwrap();
                db.target_pins.insert(id.clone(), pin('C'));
                db.store(&f).unwrap();
            }
        }
        let before = f.list();
        let result = drive(&f, waiting).unwrap();
        assert_eq!(result["status"], 409);
        assert_eq!(result["body"]["code"], "CONNECTIONS_TARGET_CHANGED");
        assert_eq!(before, f.list());
        assert_eq!(f.closed_jobs.get(), 1);
        assert_eq!(*f.closed.borrow(), ["transport-1"]);
        let actual = Database::load(&f).unwrap().target_pins.remove(&id);
        assert_eq!(actual, (change == "pin").then(|| pin('C')));
    }
}

#[test]
fn a_draft_checks_jump_and_target_before_dialling_the_next_hop() {
    for change_jump in [false, true] {
        let f = Fixture::default();
        let jump = f.create(conn("jump.test"));
        let mut target = conn("a.test");
        target["route"] = json!({"kind":"jump","connectionIds":[jump]});
        let id = f.create(target.clone());
        let waiting=dispatch(&f,"http.handle",json!({
            "method":"POST","path":"/connections/test",
            "body":{"connection":target,"connectionId":id,"jumpHostFingerprints":{&jump:pin('B')},
                    "rememberJumpHosts":[jump],"targetFingerprint":pin('A')}
        })).unwrap();
        assert!(waiting["wait"].is_string());
        let edit = if change_jump { &jump } else { &id };
        f.http(
            "PUT",
            &format!("/connections/{edit}"),
            json!({"connection":conn("moved.test")}),
        )
        .unwrap();
        let result = drive(&f, waiting).unwrap();
        assert_eq!(
            result["body"]["result"]["issue"]["code"],
            "CONNECTIONS_TARGET_CHANGED"
        );
        assert_eq!(f.attempts.borrow().len(), 1);
        assert_eq!(*f.closed.borrow(), ["transport-1"]);
        assert!(Database::load(&f).unwrap().jump_pins.is_empty());
    }
}

#[test]
fn cancel_and_stop_release_an_owned_jump_and_its_pending_successor_once() {
    for stop in [false, true] {
        let f = Fixture::default();
        let jump = f.create(conn("jump.test"));
        let mut target = conn("server.test");
        target["route"] = json!({"kind":"jump","connectionIds":[jump]});
        let id = f.create(target);
        let pending=dispatch(&f,"rpc.handle",json!({
            "method":"dial","input":{"id":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')}}
        })).unwrap();
        let ticket = &pending["wait"];
        let next = dispatch(&f, "request.resume", json!({"id":ticket})).unwrap();
        assert_eq!(next, pending);
        assert_eq!(f.closed_jobs.get(), 1);
        assert_eq!(f.attempts.borrow().len(), 2);
        assert!(!dial::idle());
        if stop {
            dispatch(&f, "plugin.stop", json!({})).unwrap();
        }
        for _ in 0..2 {
            dispatch(&f, "request.resume", json!({"id":ticket,"cancel":true})).unwrap();
        }
        assert!(dial::idle());
        assert_eq!(f.closed_jobs.get(), 2);
        assert_eq!(*f.closed.borrow(), ["transport-1"]);
        assert_eq!(
            dispatch(&f, "request.resume", json!({"id":ticket})),
            Err(FAILED)
        );
        assert!(Database::load(&f).unwrap().target_pins.is_empty());
    }
}

#[test]
fn bounded_tickets_do_not_block_writes_or_cross_deliver() {
    let f = Fixture::default();
    let first = f.create(conn("first.test"));
    let second = f.create(conn("second.test"));
    let mut turns = vec![begin(&f, &first), begin(&f, &second)];
    for _ in 2..32 {
        turns.push(begin(&f, &first));
    }
    assert_eq!(
        dispatch(
            &f,
            "rpc.handle",
            json!({"method":"dial","input":{"id":first}})
        ),
        Err(Problem(503, "CONNECTIONS_OPERATION_FAILED"))
    );
    assert_eq!(f.attempts.borrow().len(), 32);
    let third = f.create(conn("third.test"));
    let second_result = drive(&f, turns.remove(1)).unwrap();
    assert_eq!(second_result["body"]["connectionId"], second);
    assert_eq!(second_result["body"]["handle"], "transport-2");
    let first_result = drive(&f, turns.remove(0)).unwrap();
    assert_eq!(first_result["body"]["connectionId"], first);
    assert_eq!(first_result["body"]["handle"], "transport-1");
    assert_eq!(
        f.http("GET", &format!("/connections/{third}"), Value::Null)
            .unwrap()["body"]["name"],
        "third.test"
    );
    dispatch(&f, "plugin.stop", json!({})).unwrap();
    assert!(dial::idle());
    assert_eq!(f.closed_jobs.get(), 32);
    assert!(f.closed.borrow().is_empty());
}

#[test]
fn dial_classifies_failures_and_does_not_accept_arbitrary_provider_codes() {
    let f = Fixture::default();
    let id = f.create(conn("server.test"));
    for (provider, source, reason, code) in [
        (
            "SSH_CHANNEL_FAILED",
            "ssh",
            "transient",
            "SSH_CHANNEL_FAILED",
        ),
        (
            "SSH_CONNECTION_TIMEOUT",
            "ssh",
            "transient",
            "SSH_CONNECTION_TIMEOUT",
        ),
        (
            "SSH_AUTHENTICATION_FAILED",
            "ssh",
            "credential",
            "SSH_AUTHENTICATION_FAILED",
        ),
        (
            "SSH_UNKNOWN",
            "connections",
            "failure",
            "CONNECTIONS_DIAL_FAILED",
        ),
        (
            "CREDENTIALS_NOT_FOUND",
            "connections",
            "failure",
            "CONNECTIONS_DIAL_FAILED",
        ),
    ] {
        f.ssh_error.set(Some(provider));
        let (status, body) = rpc(&f, "dial", json!({"id":id})).unwrap();
        assert_eq!(status, 409);
        assert_eq!(body["source"], source);
        assert_eq!(body["reason"], reason);
        assert_eq!(body["code"], code);
        assert!(body.get("detail").is_none());
    }
}

#[test]
fn dial_identity_is_independent_of_presentation_but_bound_to_the_actual_route() {
    let f = Fixture::default();
    let mut c = conn("server.test");
    let id = f.create(c.clone());
    let path = format!("/connections/{id}");
    let dial = || {
        rpc(&f, "dial", json!({"id":id,"hostKeyFingerprint":pin('A')}))
            .unwrap()
            .1
    };
    let first = dial();
    c["name"] = json!("renamed");
    c["notes"] = json!("new notes");
    c["tags"] = json!(["docs"]);
    f.http("PUT", &path, json!({"connection":c})).unwrap();
    let second = dial();
    for field in ["serverIdentity", "origin", "routeIdentity"] {
        assert_eq!(first[field], second[field]);
    }
    c["route"] = json!({"kind":"proxy","protocol":"socks5","host":"proxy.test","port":1080});
    f.http("PUT", &path, json!({"connection":c})).unwrap();
    let third = dial();
    assert_eq!(third["allowDirectTransfer"], false);
    for field in ["serverIdentity", "origin", "routeIdentity"] {
        assert_ne!(first[field], third[field]);
    }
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
fn auto_reconnect_rejects_a_replaced_credential_or_jump_before_opening() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"kind":"jump","connectionIds":[jump]});
    let id = f.create(target.clone());
    let (status, session) = rpc(
        &f,
        "dial",
        json!({"id":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')}}),
    )
    .unwrap();
    assert_eq!(status, 200);
    let mut req = json!({"id":id,"expectedOrigin":session["origin"],"expectedRoute":session["routeIdentity"]});
    req["expectedOrigin"]["manual"] = json!(false);
    let attempts = f.attempts.borrow().len();
    target["credentialId"] = json!(KEY_ONLY);
    f.http(
        "PUT",
        &format!("/connections/{id}"),
        json!({"connection":target}),
    )
    .unwrap();
    assert_eq!(
        rpc(&f, "dial", req.clone()).unwrap().1["code"],
        "CONNECTIONS_CREDENTIAL_CHANGED"
    );
    f.http(
        "PUT",
        &format!("/connections/{jump}"),
        json!({"connection":conn("other-jump.test")}),
    )
    .unwrap();
    assert_eq!(
        rpc(&f, "dial", req).unwrap().1["code"],
        "CONNECTIONS_TARGET_CHANGED"
    );
    assert_eq!(f.attempts.borrow().len(), attempts);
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
