use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::cell::{Cell, RefCell};
use std::ffi::CStr;

#[derive(Default)]
struct Fixture {
    data: RefCell<Object>,
    lose_index_reply: Cell<bool>,
    reject_index: Cell<bool>,
    reject_write: Cell<usize>,
    refs: RefCell<Value>,
    protected: RefCell<Object>,
    secret_writes: Cell<usize>,
    other_refs: RefCell<Vec<Value>>,
    events: RefCell<Vec<Value>>,
    next: Cell<u32>,
    fail: Cell<bool>,
    fail_refs: Cell<bool>,
}

impl Fixture {
    fn get(&self, key: &str) -> Result<Value, Problem> {
        Ok(self.data.borrow().get(key).cloned().unwrap_or_default())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        let remaining = self.reject_write.get();
        self.reject_write.set(remaining.saturating_sub(1));
        if self.fail.get()
            || (key == "vault" && self.reject_index.get())
            || remaining == 1
            || serde_json::to_vec(&json!({"key":key,"value":value}))
                .unwrap()
                .len()
                > (1 << 20)
        {
            return Err(nexus_plugin::INTERNAL);
        }
        self.data
            .borrow_mut()
            .insert(key.to_string(), value.clone());
        if key == "vault" && self.lose_index_reply.get() {
            return Err(FAILED);
        }
        Ok(())
    }
}

impl Host for Fixture {
    fn uuid(&self) -> Result<String, Problem> {
        self.next.set(self.next.get() + 1);
        Ok(format!("aaaaaaaa-1111-4444-8888-{:012}", self.next.get()))
    }

    fn invoke(&self, method: &CStr, input: Value) -> Result<Value, Problem> {
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        match method.to_bytes() {
            b"storage.delete" => {
                self.data
                    .borrow_mut()
                    .remove(input["key"].as_str().unwrap());
                Ok(json!({}))
            }
            b"storage.commit" => {
                assert!(serde_json::to_vec(&input).unwrap().len() <= 1 << 20);
                let id = input["secret"]["id"].as_str().unwrap();
                let key = input["key"].as_str().unwrap();
                let lost = self.lose_index_reply.replace(false);
                let result = self.set(key, &input["value"]);
                self.lose_index_reply.set(lost);
                result?;
                let mut values = self.protected.borrow_mut();
                let value = &input["secret"]["value"];
                if value.is_null() {
                    values.remove(id);
                } else {
                    assert!(value.is_string());
                    self.secret_writes.set(self.secret_writes.get() + 1);
                    values.insert(id.to_owned(), value.clone());
                }
                if lost {
                    return Err(FAILED);
                }
                Ok(json!({}))
            }
            b"secret.get" => {
                let values = self.protected.borrow();
                Ok(json!({"value":values.get(input["id"].as_str().unwrap())}))
            }
            b"references.list" => {
                assert_eq!(input, json!({}));
                let mut values = self.other_refs.borrow().clone();
                if !self.refs.borrow().is_null() {
                    values.push(self.refs.borrow().clone());
                }
                Ok(json!({"values":values}))
            }
            b"state.publish" => {
                self.events.borrow_mut().push(input);
                Ok(json!({}))
            }
            b"references.get" | b"references.set" => {
                assert!(input.get("consumer").is_none());
                if method == c"references.set" {
                    if self.fail_refs.get() {
                        return Err(FAILED);
                    }
                    self.refs.replace(input["value"].clone());
                }
                Ok(json!({"value":*self.refs.borrow()}))
            }
            b"plugin.call" => {
                assert_eq!(input["pluginId"], "@nexus-terminal/ssh");
                assert_eq!(input["method"], "key.validate");
                let key = &input["input"];
                assert!(key
                    .as_object()
                    .unwrap()
                    .keys()
                    .all(|k| matches!(k.as_str(), "privateKey" | "passphrase")));
                Ok(match key["privateKey"].as_str().unwrap() {
                    "fixture-key" => json!({"status":200}),
                    "missing" => json!({"status":400,"body":{"code":"SSH_PRIVATE_KEY_REQUIRED"}}),
                    "unavailable" => json!({"status":503}),
                    _ => json!({"status":400,"body":{"code":"SSH_PRIVATE_KEY_INVALID"}}),
                })
            }
            _ => panic!("unknown callback"),
        }
    }
}

impl Fixture {
    fn snapshot(&self) -> Value {
        if self.get("vault").unwrap().is_null() {
            return Value::Null;
        }
        json!(Vault::load(self).unwrap())
    }

    fn seed(&self, data: Value) {
        let (_, doc) = nexus_document::Document::load::<Value>(self, "vault").unwrap();
        doc.write(self, "vault", &data).unwrap();
    }

    fn request(&self, method: &str, path: &str, body: Value) -> Result<Value, Problem> {
        let reply = dispatch(
            self,
            "http.handle",
            json!({"method":method,"path":format!("/credentials{path}"),"body":body}),
        )?;
        let public = json!([reply, self.snapshot(), *self.events.borrow()]).to_string();
        for marker in ["fixture-key", "fixture-secret", "fixture-phrase"] {
            assert!(!public.contains(marker));
        }
        assert!(!reply["body"]
            .as_object()
            .is_some_and(|body| body.contains_key("sealed")));
        Ok(reply)
    }

    fn rpc(&self, method: &str, input: Value) -> Result<Value, Problem> {
        dispatch(self, "rpc.handle", json!({"method":method,"input":input}))
            .map(|reply| reply["body"].clone())
    }

    fn create(&self, name: &str) -> Value {
        let reply = self.request("POST", "", password(name)).unwrap();
        assert_eq!(reply["status"], 201);
        reply["body"].clone()
    }
}

fn password(name: &str) -> Value {
    json!({"credential":{"name":name,"username":" operator ","type":"password","password":"fixture-secret"}})
}

#[test]
fn metadata_order_updates_and_deletion() {
    let f = Fixture::default();
    let first = f.create(" B ");
    let id = &first["id"];
    let path = &format!("/{}", id.as_str().unwrap());
    assert_eq!(first["username"], "operator");
    assert_eq!(first["name"], "B");
    assert_eq!(first.as_object().unwrap().len(), 7);
    assert_eq!(
        f.rpc("get", json!({"id":id})),
        Ok(json!({"id":id,"username":first["username"],"updatedAt":first["updatedAt"]}))
    );
    assert_eq!(f.request("GET", path, Value::Null).unwrap()["body"], first);
    let second = f.create("A");
    let list = f.request("GET", "", Value::Null).unwrap();
    assert_eq!(list["body"], json!({"revision":2,"items":[second,first]}));
    for _ in 0..2 {
        let updated = f
            .request("PATCH", path, json!({"patch":{"username":"renamed"}}))
            .unwrap();
        assert!(updated["body"]["updatedAt"].as_i64() > first["updatedAt"].as_i64());
    }
    assert_eq!(f.secret_writes.get(), 2);
    assert_eq!(f.snapshot()["revision"], 3);
    assert_eq!(f.events.borrow().len(), 4);
    assert_eq!(
        f.events.borrow()[3],
        json!({"name":"credentials","state":{"revision":3}})
    );
    let value = f.rpc("resolve", json!({"id":id})).unwrap();
    let metadata = f.rpc("get", json!({"id":id})).unwrap();
    assert_eq!(
        value,
        json!({"username":"renamed","type":"password","password":"fixture-secret","updatedAt":metadata["updatedAt"]})
    );
    assert_eq!(
        f.request("DELETE", path, Value::Null).unwrap(),
        json!({"status":204,"body":null})
    );
    assert_eq!(f.request("GET", path, Value::Null), Err(MISSING));
    assert_eq!(f.rpc("resolve", json!({"id":id})), Err(MISSING));
}

#[test]
fn key_validation_and_replacement() {
    let f = Fixture::default();
    let m = f.create("A");
    let path = &format!("/{}", m["id"].as_str().unwrap());
    let patch = |value| f.request("PATCH", path, json!({"patch":value}));
    assert_eq!(patch(json!({"type":"privateKey"})), Err(BAD));
    for (key, problem) in [
        ("invalid", Problem(400, "CREDENTIALS_KEY_INVALID")),
        ("missing", Problem(400, "CREDENTIALS_PRIVATE_KEY_REQUIRED")),
        ("unavailable", FAILED),
    ] {
        assert_eq!(
            patch(json!({"type":"privateKey","privateKey":key})),
            Err(problem)
        );
    }
    let update = patch(
        json!({"type":"privateKey","privateKey":"fixture-key","passphrase":"fixture-phrase"}),
    )
    .unwrap();
    assert_eq!(update["body"]["hasPassphrase"], true);
    assert_eq!(
        dispatch(
            &f,
            "rpc.handle",
            json!({"method":"references","input":{"reserve":false,"any":[],"password":[m["id"]]}})
        ),
        Ok(json!({"status":409,"body":{"code":"CREDENTIALS_KEY_TYPE_UNSUPPORTED","id":m["id"]}}))
    );
    let clear = patch(json!({"passphrase":null})).unwrap();
    assert_eq!(clear["body"]["hasPassphrase"], false);
    let value = f.rpc("resolve", json!({"id":m["id"]})).unwrap();
    assert_eq!(
        value,
        json!({"username":"operator","type":"privateKey","privateKey":"fixture-key","updatedAt":clear["body"]["updatedAt"]})
    );
    assert_eq!(f.snapshot()["revision"], 3);
}

#[test]
fn reservations_cover_old_and_new_references() {
    let f = Fixture::default();
    let a = f.create("A")["id"].clone();
    let b = f.create("B")["id"].clone();
    let change = |reserve: bool, any: Value, password: Value| {
        f.rpc(
            "references",
            json!({"reserve":reserve,"any":any,"password":password}),
        )
    };
    assert_eq!(change(true, json!(["missing"]), json!([])), Err(MISSING));
    assert_eq!(change(true, Value::Null, json!([])), Err(BAD));
    change(true, json!([a, a]), json!([])).unwrap();
    change(true, json!([]), json!([b])).unwrap();
    assert_eq!(*f.refs.borrow(), json!({"any":[a],"password":[b]}));
    let path_a = &format!("/{}", a.as_str().unwrap());
    let path_b = &format!("/{}", b.as_str().unwrap());
    assert_eq!(f.request("DELETE", path_a, Value::Null), Err(IN_USE));
    assert_eq!(f.request("DELETE", path_b, Value::Null), Err(IN_USE));
    assert_eq!(
        f.request(
            "PATCH",
            path_b,
            json!({"patch":{"type":"privateKey","privateKey":"fixture-key"}})
        ),
        Err(IN_USE)
    );
    change(false, json!([]), json!([b])).unwrap();
    f.request("DELETE", path_a, Value::Null).unwrap();
    change(false, json!([]), json!([])).unwrap();
    assert!(f.refs.borrow().is_null());
    f.request("DELETE", path_b, Value::Null).unwrap();
}

#[test]
fn reject_bad_inputs_before_commit() {
    let f = Fixture::default();
    for fields in [
        json!({"password":""}),
        json!({"password":"fixture-secret","privateKey":"x"}),
        json!({"privateKey":"界".repeat(30000),"type":"privateKey"}),
        json!({"privateKey":"fixture-key","type":"privateKey","passphrase":1}),
        json!({"privateKey":"fixture-key","type":"privateKey","passphrase":"🗝".repeat(513)}),
        json!({"password":"🗝".repeat(8193)}),
        json!({"unknown":1}),
    ] {
        let mut input = json!({"name":"test","username":"u","type":"password"});
        input
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        assert_eq!(f.request("POST", "", json!({"credential":input})), Err(BAD));
    }
    assert_eq!(f.request("POST", "", password(&"🗝".repeat(61))), Err(BAD));
    assert_eq!(f.request("GET", "/non-id", Value::Null), Err(BAD));
    assert_eq!(
        f.request("POST", "", json!([{"credential":1}])),
        Err(INVALID)
    );
    for field in ["upload", "data"] {
        assert_eq!(
            dispatch(
                &f,
                "http.handle",
                json!({"method":"POST","path":"/credentials",field:"aWQ="})
            ),
            Err(Problem(415, "HTTP_UNSUPPORTED_MEDIA_TYPE"))
        );
    }
    assert_eq!(f.request("GET", "", json!({"unexpected":1})), Err(BAD));
    assert!(f.snapshot().is_null());
    f.create(&"🗝".repeat(60));
}

#[test]
fn write_failure_and_inconsistent_sealed_data() {
    let f = Fixture::default();
    f.fail.set(true);
    assert_eq!(f.request("POST", "", password("A")), Err(FAILED));
    assert!(f.events.borrow().is_empty());
    assert!(f.snapshot().is_null());
    f.fail.set(false);
    let a = f.create("A");
    let id = &a["id"];
    let path = &format!("/{}", id.as_str().unwrap());
    let b = f.create("B");
    let wrong = f.protected.borrow()[b["id"].as_str().unwrap()].clone();
    f.protected
        .borrow_mut()
        .insert(id.as_str().unwrap().into(), wrong);
    assert_eq!(f.rpc("resolve", json!({"id":id})), Err(FAILED));
    let unexpected =
        json!({"id":id,"type":"password","password":"fixture-secret","unexpected":"value"});
    f.protected.borrow_mut().insert(
        id.as_str().unwrap().into(),
        Value::String(unexpected.to_string()),
    );
    assert_eq!(f.rpc("resolve", json!({"id":id})), Err(FAILED));
    f.protected.borrow_mut().clear();
    f.request("PATCH", path, json!({"patch":{"name":"nickname"}}))
        .unwrap();
    assert_eq!(f.rpc("resolve", json!({"id":id})), Err(FAILED));
    f.refs.replace(json!({"any":[]}));
    assert_eq!(f.request("DELETE", path, Value::Null), Err(FAILED));
}

#[test]
fn private_record_is_independent_of_the_public_document() {
    let f = Fixture::default();
    let id = "aaaaaaaa-1111-4444-8888-000000000007";
    let mut metadata = json!({
        "id":id,"type":"password","username":"operator","name":"fixture",
        "hasPassphrase":false,"createdAt":100,"updatedAt":101
    });
    let snapshot = json!({"items":[{"metadata":metadata}],"revision":19});
    f.seed(snapshot);
    let protected = json!({"id":id,"type":"password","password":"fixture-secret"});
    f.protected
        .borrow_mut()
        .insert(id.into(), Value::String(protected.to_string()));
    assert_eq!(
        f.rpc("get", json!({"id":id})).unwrap(),
        json!({"id":id,"username":"operator","updatedAt":101})
    );
    assert_eq!(
        f.rpc("resolve", json!({"id":id})).unwrap()["password"],
        "fixture-secret"
    );
    let path = format!("/{id}");
    let update = f
        .request(
            "PATCH",
            &path,
            json!({"patch":{"password":"fixture-secret"}}),
        )
        .unwrap();
    metadata["updatedAt"] = update["body"]["updatedAt"].clone();
    assert_eq!(
        f.snapshot(),
        json!({"items":[{"metadata":metadata}],"revision":20})
    );
    assert_eq!(f.protected.borrow().len(), 1);
    let encoded = f.protected.borrow()[id].clone();
    assert_eq!(
        serde_json::from_str::<Value>(encoded.as_str().unwrap()).unwrap(),
        protected
    );
}

#[test]
fn index_switch_and_lost_reply() {
    let f = Fixture::default();
    f.create("first");
    let initial = f.data.borrow().clone();
    f.reject_index.set(true);
    assert_eq!(f.request("POST", "", password("second")), Err(FAILED));
    assert_eq!(f.snapshot()["revision"], 1);
    assert_eq!(*f.data.borrow(), initial);
    f.reject_index.set(false);
    f.lose_index_reply.set(true);
    f.create("second");
    assert_eq!(f.snapshot()["revision"], 2);
    assert_eq!(f.events.borrow().len(), 2);
    f.lose_index_reply.set(false);
    f.set("vault", &json!({"invalid":true})).unwrap();
    assert_eq!(f.request("GET", "", Value::Null), Err(FAILED));
}

#[test]
fn large_list_across_storage_chunks_and_streams() {
    let f = Fixture::default();
    let name = "界".repeat(120);
    let items: Vec<_> = (0..2400)
        .map(|i| {
            json!({
                "metadata":{
                    "id":format!("bbbbbbbb-1111-4444-8888-{i:012}"),
                    "name":name,"type":"password","username":"operator","hasPassphrase":false,
                    "createdAt":1,"updatedAt":1
                }
            })
        })
        .collect();
    f.seed(json!({"items":items,"revision":7}));
    let initial = f.data.borrow().clone();
    f.reject_write.set(2);
    assert_eq!(f.request("POST", "", password("first")), Err(FAILED));
    assert_eq!(*f.data.borrow(), initial);
    assert!(f.events.borrow().is_empty());
    assert_eq!(f.snapshot()["revision"], 7);
    let first = f.create("first");
    assert_eq!(
        f.rpc("resolve", json!({"id":first["id"]})).unwrap()["password"],
        "fixture-secret"
    );
    assert_eq!(f.snapshot()["revision"], 8);
    let request = || {
        dispatch(
            &f,
            "http.handle",
            json!({"method":"GET","path":"/credentials"}),
        )
        .unwrap()
    };
    let reply = request();
    assert_eq!(
        reply["headers"],
        json!({"cache-control":"no-store","content-type":"application/json"})
    );
    let stream = &reply["stream"];
    assert!(stream.is_string());
    assert_eq!(reply["status"], 200);
    assert!(reply.get("body").is_none());
    let event =
        |id: &Value, event: &str| dispatch(&f, "stream.handle", json!({"id":id,"event":event}));
    let mut bytes = vec![];
    loop {
        let res = event(stream, "read").unwrap();
        let data = STANDARD.decode(res["data"].as_str().unwrap()).unwrap();
        assert!(!data.is_empty() && data.len() <= 256 * 1024);
        bytes.extend(data);
        if res["done"] == true {
            break;
        }
    }
    assert!(bytes.len() > 1024 * 1024);
    let text = std::str::from_utf8(&bytes).unwrap();
    assert!(!text.contains("fixture-secret") && !text.contains("fixture-sealed"));
    let result: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(result["revision"], 8);
    assert_eq!(result["items"].as_array().unwrap().len(), 2401);
    assert!(result["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m.get("sealed").is_none()));
    assert_eq!(event(stream, "read"), Err(FAILED));
    let second = request();
    for _ in 0..2 {
        assert_eq!(event(&second["stream"], "close").unwrap()["done"], true);
    }
    assert_eq!(event(&second["stream"], "read"), Err(FAILED));
    let last = request();
    dispatch(&f, "plugin.stop", json!({})).unwrap();
    assert_eq!(event(&last["stream"], "read"), Err(FAILED));

    // SDK shutdown must also work without a preceding plugin.stop.
    let abandoned = request();
    assert_eq!(event(&abandoned["stream"], "read").unwrap()["done"], false);
    assert!(reset());
    assert!(reset());
    assert_eq!(event(&abandoned["stream"], "read"), Err(FAILED));
    let fresh = request();
    assert_eq!(event(&fresh["stream"], "read").unwrap()["done"], false);
    event(&fresh["stream"], "close").unwrap();
}

#[test]
fn password_references_are_reserved_and_released() {
    let f = Fixture::default();
    let id = f.create("desktop")["id"].clone();
    let path = format!("/{}", id.as_str().unwrap());
    let refs = |reserve: bool, password: Value| {
        f.rpc(
            "references",
            json!({"reserve":reserve,"any":[],"password":password}),
        )
    };
    refs(false, json!([id])).unwrap();
    refs(true, json!([])).unwrap();
    let update = json!({"patch":{"type":"privateKey","privateKey":"fixture-key"}});
    assert_eq!(f.request("PATCH", &path, update.clone()), Err(IN_USE));
    assert_eq!(f.request("DELETE", &path, Value::Null), Err(IN_USE));
    f.request("PATCH", &path, json!({"patch":{"name":"new name"}}))
        .unwrap();
    refs(false, json!([])).unwrap();
    f.request("PATCH", &path, update).unwrap();
    assert_eq!(
        refs(true, json!([id])),
        Ok(json!({"code":"CREDENTIALS_KEY_TYPE_UNSUPPORTED","id":id}))
    );
    assert!(f.refs.borrow().is_null());
}

const OPERATION: &str = "eeeeeeee-1111-4444-8888-000000000999";

fn stage_inline(id: &str) -> Value {
    json!({"any":[id],"password":[],"reserve":true,
         "inline":{"id":id,"revision":3,"credential":password("new")["credential"]}})
}

fn complete_inline(applied: bool) -> Value {
    let any = if applied {
        json!([OPERATION])
    } else {
        json!([])
    };
    let inline = applied.then_some(OPERATION);
    json!({"any":any,"password":[],"reserve":false,
        "snapshot":{"revision":if applied { 3 } else { 2 }, "inlineId":inline,"pendingId":OPERATION}})
}

#[test]
fn staged_credentials_are_private_until_the_catalog_confirms_the_exact_operation() {
    let f = Fixture::default();
    let reserve = f.rpc("references", stage_inline(OPERATION)).unwrap();
    assert_eq!(reserve, json!({"stagedInline":OPERATION}));
    assert_eq!(f.snapshot()["revision"], 0);
    assert!(f.snapshot()["items"][0].get("sealed").is_none());
    assert!(f.protected.borrow().contains_key(OPERATION));
    assert!(f.events.borrow().is_empty());
    let path = format!("/{OPERATION}");
    assert_eq!(
        f.request("GET", "", Value::Null).unwrap()["body"],
        json!({"items":[],"revision":0})
    );
    for (method, body) in [
        ("GET", Value::Null),
        ("DELETE", Value::Null),
        ("PATCH", json!({"patch":{"name":"modified"}})),
    ] {
        assert_eq!(f.request(method, &path, body), Err(MISSING));
    }
    for method in ["get", "resolve"] {
        assert_eq!(f.rpc(method, json!({"id":OPERATION})), Err(MISSING));
    }
    let other = f.create("other");
    assert!(reset());
    let probe = f
        .rpc(
            "references",
            json!({"any":[OPERATION],"password":[],"reserve":false}),
        )
        .unwrap();
    assert_eq!(probe, json!({"pendingInline":OPERATION}));
    assert_eq!(f.snapshot()["revision"], 1);
    f.rpc("references", complete_inline(true)).unwrap();
    assert_eq!(f.snapshot()["revision"], 2);
    assert_eq!(f.snapshot()["items"].as_array().unwrap().len(), 2);
    assert!(f.snapshot().get("pending_inline").is_none());
    assert_eq!(
        f.rpc("get", json!({"id":other["id"]})).unwrap()["id"],
        other["id"]
    );
    assert_eq!(
        f.rpc("get", json!({"id":OPERATION})).unwrap()["id"],
        OPERATION
    );
    assert_eq!(f.request("DELETE", &path, Value::Null), Err(IN_USE));
    f.rpc("references", complete_inline(true)).unwrap();
    assert_eq!(f.snapshot()["revision"], 2);
}

#[test]
fn inline_rollback_discards_only_its_unpublished_item_after_releasing_its_reservation() {
    let f = Fixture::default();
    let existing = f.create("other");
    assert_eq!(
        f.rpc("references", stage_inline(existing["id"].as_str().unwrap())),
        Err(BAD)
    );
    f.rpc("references", stage_inline(OPERATION)).unwrap();
    let request = complete_inline(false);
    let old_refs = f.refs.borrow().clone();
    for (field, value) in [
        ("revision", json!(1)),
        ("revision", json!(3)),
        ("inlineId", json!(OPERATION)),
        ("pendingId", existing["id"].clone()),
    ] {
        let mut wrong = request.clone();
        wrong["snapshot"][field] = value;
        assert_eq!(f.rpc("references", wrong), Err(FAILED));
    }
    for kind in ["any", "password"] {
        let mut referenced = request.clone();
        referenced[kind] = json!([OPERATION]);
        assert_eq!(f.rpc("references", referenced), Err(FAILED));
    }
    assert_eq!(*f.refs.borrow(), old_refs);
    let vault = f.snapshot();
    let mut changed = vault.clone();
    changed["items"][1]["metadata"]["updatedAt"] = json!(0);
    f.seed(changed);
    assert_eq!(f.rpc("references", request.clone()), Err(FAILED));
    f.seed(vault);
    f.fail_refs.set(true);
    assert_eq!(f.rpc("references", request.clone()), Err(FAILED));
    assert_eq!(*f.refs.borrow(), old_refs);
    f.fail_refs.set(false);
    f.reject_index.set(true);
    assert_eq!(f.rpc("references", request.clone()), Err(FAILED));
    assert_eq!(f.snapshot()["items"].as_array().unwrap().len(), 2);
    assert!(f.refs.borrow().is_null());
    f.reject_index.set(false);
    assert!(reset());
    f.rpc("references", request).unwrap();
    assert_eq!(f.snapshot()["items"].as_array().unwrap().len(), 1);
    assert_eq!(f.snapshot()["items"][0]["metadata"], existing);
    assert_eq!(f.snapshot()["revision"], 1);
    assert_eq!(f.rpc("resolve", json!({"id":OPERATION})), Err(MISSING));
}

#[test]
fn failed_stage_and_lost_commit_receipts_can_be_reconciled_without_resealing() {
    let f = Fixture::default();
    f.fail_refs.set(true);
    assert_eq!(f.rpc("references", stage_inline(OPERATION)), Err(FAILED));
    assert_eq!(f.snapshot()["pending_inline"]["id"], OPERATION);
    assert!(f.refs.borrow().is_null());
    f.fail_refs.set(false);
    assert!(reset());
    f.rpc("references", complete_inline(false)).unwrap();
    assert_eq!(f.snapshot()["items"], json!([]));
    assert!(f.protected.borrow().is_empty());
    f.lose_index_reply.set(true);
    f.rpc("references", stage_inline(OPERATION)).unwrap();
    assert_eq!(
        f.rpc("references", stage_inline(OPERATION)),
        Err(Problem(409, "CREDENTIALS_REENTRANT_WRITE"))
    );
    f.rpc("references", complete_inline(true)).unwrap();
    assert!(reset());
    assert_eq!(
        f.rpc("get", json!({"id":OPERATION})).unwrap()["id"],
        OPERATION
    );
    assert_eq!(f.secret_writes.get(), 2);
    assert_eq!(f.snapshot()["revision"], 1);
}

fn intent(ordinal: usize, revision: i64) -> Value {
    json!({
        "requestId":format!("bbbbbbbb-1111-4444-8888-{ordinal:012}"),
        "draftId":format!("cccccccc-1111-4444-8888-{ordinal:012}"),
        "observedRevision":revision
    })
}

fn first_write(receipt: &Value) -> Value {
    let mut body = receipt.clone();
    body["credential"] = password("Independent")["credential"].take();
    body
}

#[test]
fn retry_uses_only_the_receipt_after_a_lost_reply() {
    let f = Fixture::default();
    let token = intent(1, 0);
    let body = first_write(&token);
    f.reject_index.set(true);
    assert_eq!(f.request("POST", "", body.clone()), Err(FAILED));
    f.reject_index.set(false);
    assert_eq!(
        f.request("POST", "", token.clone()),
        Err(Problem(404, "CREDENTIALS_CREATE_UNSEEN"))
    );
    f.lose_index_reply.set(true);
    let created = f.request("POST", "", body.clone()).unwrap();
    f.lose_index_reply.set(false);
    assert_eq!(created["status"], 201);
    assert_ne!(created["body"]["id"], token["requestId"]);
    let state = f.snapshot();
    let events = f.events.borrow().len();
    // The receipt lookup doesn't even need access to the sealed material.
    f.protected.borrow_mut().clear();
    for _ in 0..2 {
        assert_eq!(
            f.request("POST", "", token.clone()).unwrap(),
            json!({"status":200,"body":created["body"]})
        );
    }
    assert_eq!(
        f.request("POST", "", body),
        Err(Problem(409, "CREDENTIALS_CREATE_CHANGED"))
    );
    let mut edited = token.clone();
    edited["draftId"] = intent(2, 0)["draftId"].clone();
    assert_eq!(
        f.request("POST", "", edited),
        Err(Problem(409, "CREDENTIALS_CREATE_CHANGED"))
    );
    assert_eq!(f.snapshot(), state);
    assert_eq!(f.events.borrow().len(), events);
    let list = f.request("GET", "", Value::Null).unwrap();
    assert_eq!(
        list["body"],
        json!({"revision":1,"items":[created["body"]]})
    );
    assert!(!list
        .to_string()
        .contains(token["requestId"].as_str().unwrap()));
}

#[test]
fn retirement_rejects_unknown_old_forms_but_not_existing_receipts() {
    let f = Fixture::default();
    let (a, b, c) = (intent(1, 0), intent(2, 0), intent(3, 0));
    let first = f.request("POST", "", first_write(&a)).unwrap();
    let second = f.request("POST", "", first_write(&b)).unwrap();
    assert_ne!(first["body"]["id"], second["body"]["id"]);
    let path = |v: &Value| format!("/{}", v["body"]["id"].as_str().unwrap());
    assert_eq!(
        f.request("DELETE", &path(&first), Value::Null).unwrap()["status"],
        204
    );
    for invalid in [a.clone(), first_write(&a), c.clone(), first_write(&c)] {
        assert_eq!(
            f.request("POST", "", invalid),
            Err(Problem(409, "CREDENTIALS_CREATE_CHANGED"))
        );
    }
    let fresh = Fixture::default();
    fresh.seed(f.snapshot());
    assert_eq!(
        fresh.request("POST", "", a),
        Err(Problem(409, "CREDENTIALS_CREATE_CHANGED"))
    );
    assert_eq!(
        fresh.request("POST", "", b.clone()).unwrap()["body"],
        second["body"]
    );
    assert_eq!(
        fresh
            .request("POST", "", first_write(&intent(4, 3)))
            .unwrap()["status"],
        201
    );
    fresh
        .request("PATCH", &path(&second), json!({"patch":{"name":"Newer"}}))
        .unwrap();
    assert_eq!(
        fresh.request("POST", "", b),
        Err(Problem(409, "CREDENTIALS_CREATE_CHANGED"))
    );
    assert_eq!(fresh.snapshot()["revision"], 5);
}

#[test]
fn receipt_requires_both_ids_and_a_real_origin_revision() {
    let f = Fixture::default();
    for field in ["requestId", "observedRevision", "draftId"] {
        let mut body = first_write(&intent(1, 0));
        body.as_object_mut().unwrap().remove(field);
        assert_eq!(f.request("POST", "", body), Err(BAD));
    }
    assert_eq!(
        f.request("POST", "", first_write(&intent(1, 1))),
        Err(Problem(409, "CREDENTIALS_CREATE_CHANGED"))
    );
    assert_eq!(f.request("POST", "", first_write(&intent(1, -1))), Err(BAD));
    assert!(f.snapshot().is_null());
}

#[test]
fn stale_update_and_delete_never_replace_a_newer_item() {
    let f = Fixture::default();
    let created = f.create("First");
    let path = format!("/credentials/{}", created["id"].as_str().unwrap());
    let version = created["updatedAt"].as_i64().unwrap().to_string();
    let edit = |method: &str, query: Value| {
        let body = if method == "PATCH" {
            json!({"patch":{"username":"Newer"}})
        } else {
            Value::Null
        };
        dispatch(
            &f,
            "http.handle",
            json!({"method":method,"path":path,"body":body,"query":query}),
        )
    };
    let old = json!({"expectedUpdatedAt":version});
    let current = edit("PATCH", old.clone()).unwrap();
    let after = f.snapshot();
    for method in ["PATCH", "DELETE"] {
        assert_eq!(
            edit(method, old.clone()),
            Err(Problem(409, "CREDENTIALS_ITEM_CHANGED"))
        );
        assert_eq!(
            edit(method, json!({"expectedUpdatedAt":"invalid"})),
            Err(BAD)
        );
        assert_eq!(edit(method, json!({"unrelated":"1"})), Err(BAD));
    }
    assert_eq!(edit("GET", old), Err(BAD));
    assert_eq!(after, f.snapshot());
    let latest =
        json!({"expectedUpdatedAt": current["body"]["updatedAt"].as_i64().unwrap().to_string()});
    assert_eq!(edit("PATCH", latest.clone()).unwrap(), current);
    assert_eq!(edit("DELETE", latest).unwrap()["status"], 204);
    assert_eq!(f.snapshot()["revision"], 3);
}

#[test]
fn reservations_are_scoped_but_all_consumers_protect_records() {
    let f = Fixture::default();
    let item = f.create("A");
    let id = &item["id"];
    let path = format!("/{}", id.as_str().unwrap());
    f.other_refs
        .borrow_mut()
        .push(json!({"any":[],"password":[id]}));
    f.rpc(
        "references",
        json!({"reserve":true,"any":[id],"password":[]}),
    )
    .unwrap();
    assert_eq!(*f.refs.borrow(), json!({"any":[id],"password":[]}));
    f.rpc(
        "references",
        json!({"reserve":false,"any":[],"password":[]}),
    )
    .unwrap();
    assert!(f.refs.borrow().is_null());
    assert_eq!(f.request("DELETE", &path, Value::Null), Err(IN_USE));
    assert_eq!(
        f.request(
            "PATCH",
            &path,
            json!({"patch":{"type":"privateKey","privateKey":"fixture-key"}})
        ),
        Err(IN_USE)
    );
}

#[test]
fn atomic_secret_changes_never_run_after_a_failed_index_or_repeat_on_a_lost_reply() {
    let f = Fixture::default();
    let item = f.create("A");
    let id = &item["id"];
    let path = format!("/{}", id.as_str().unwrap());
    let before = f.snapshot();
    f.reject_index.set(true);
    assert_eq!(
        f.request("PATCH", &path, json!({"patch":{"password":"replacement"}})),
        Err(FAILED)
    );
    assert_eq!(f.request("DELETE", &path, Value::Null), Err(FAILED));
    assert_eq!(f.snapshot(), before);
    assert_eq!(
        f.rpc("resolve", json!({"id":id})).unwrap()["password"],
        "fixture-secret"
    );
    f.reject_index.set(false);
    f.lose_index_reply.set(true);
    f.request("PATCH", &path, json!({"patch":{"password":"replacement"}}))
        .unwrap();
    assert_eq!(f.secret_writes.get(), 2);
    assert_eq!(
        f.rpc("resolve", json!({"id":id})).unwrap()["password"],
        "replacement"
    );
    assert!(!f.snapshot().to_string().contains("replacement"));
    f.request("DELETE", &path, Value::Null).unwrap();
    assert!(f.protected.borrow().is_empty());
}
