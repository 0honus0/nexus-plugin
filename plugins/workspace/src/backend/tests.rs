use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use sessions::{ok, string, State, Terminal, TOOLS};
use std::cell::{Cell, RefCell};
use std::ffi::CStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const CONNECTION: &str = "80b909a6-ec8a-4f6d-af07-a6c29f156b10";
const CREDENTIAL: &str = "528d8b3f-5e61-4c4a-939a-ea7241085195";
const ROUTE: &str = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
const PIN: &str = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const HANDLE: &str = "fixture-private";

#[derive(Default)]
struct Local {
    pushed: std::cell::RefCell<Vec<u8>>,
    output: RefCell<Vec<u8>>,
    input: RefCell<String>,
    closed: Cell<usize>,
    fail_close: Cell<bool>,
    resizes: RefCell<Vec<Value>>,
    cancel_after_resize: Cell<bool>,
    resize_failed: Cell<bool>,
    changed: Cell<bool>,
    revision: Cell<u32>,
    cancelled: Cell<bool>,
    disconnected: Cell<bool>,
    pending: Cell<bool>,
    status_closed: Cell<usize>,
    state: RefCell<Value>,
}

impl Host for Local {
    fn binary(
        &self,
        method: &std::ffi::CStr,
        input: &[u8],
    ) -> Result<Vec<u8>, nexus_plugin::Problem> {
        assert_eq!(method, c"stream.push");
        self.pushed.replace(input.to_vec());
        Ok(vec![])
    }
    fn uuid(&self) -> Result<String, Problem> {
        static ID: AtomicU64 = AtomicU64::new(1);
        Ok(format!(
            "eeeeeeee-1234-4555-bbbb-{:012}",
            ID.fetch_add(1, Ordering::Relaxed)
        ))
    }
    fn invoke(&self, method: &CStr, input: Value) -> Reply {
        if method == c"plugin.call" && input["pluginId"] == "@nexus-terminal/document" {
            return nexus_document_client::test_rpc(input);
        }
        match method.to_bytes() {
            b"request.cancelled" => return Ok(json!({"cancelled":self.cancelled.get()})),
            b"state.publish" => {
                self.state.replace(input["state"].clone());
                assert!(!input.to_string().contains(HANDLE));
                return Ok(json!({}));
            }
            b"plugin.call" => {}
            _ => panic!("unexpected method {method:?}"),
        }
        let body = &input["input"];
        let response = match (string(&input["pluginId"]), string(&input["method"])) {
            (TOOLS, "shell.poll" | "shell.input" | "shell.resize") if self.cancelled.get() => {
                return Err(FAILED)
            }
            (TOOLS, "shell.input" | "shell.resize") if self.disconnected.get() => {
                return Ok(json!({"status":502}))
            }
            (TOOLS, "shell.poll") => {
                json!({"data":STANDARD.encode(self.output.take()),"done":self.disconnected.get()})
            }
            (TOOLS, "shell.input") => {
                let data = STANDARD.decode(string(&body["data"])).unwrap();
                self.input
                    .borrow_mut()
                    .push_str(std::str::from_utf8(&data).unwrap());
                json!({})
            }
            (TOOLS, "shell.resize") => {
                self.resizes.borrow_mut().push(body.clone());
                if self.cancel_after_resize.get() {
                    self.cancelled.set(true);
                }
                if self.resize_failed.get() {
                    return Ok(json!({"status":502}));
                }
                json!({})
            }
            (TOOLS, "session.close") => {
                self.closed.set(self.closed.get() + 1);
                if self.fail_close.replace(false) {
                    return Err(FAILED);
                }
                json!({})
            }
            (TOOLS, "session.state") => {
                json!({"latencyMs":12,"state":if self.disconnected.get() {"closed"} else {"connected"}})
            }
            (TOOLS, "status.close") => {
                assert_eq!(body["sessionId"], HANDLE);
                self.status_closed.set(self.status_closed.get() + 1);
                json!({})
            }
            (TOOLS, "status.read") => {
                if self.pending.replace(false) {
                    return Ok(json!({"status":202}));
                }
                json!({"timestamp":123,"cpuPercent":23,"sessionId":HANDLE})
            }
            (TOOLS, "file.stat") => json!({"kind":"directory"}),
            _ => panic!("unknown RPC: {input:?}"),
        };
        Ok(ok(response))
    }
}

// Model the host RPC outside the workspace call. Local::invoke deliberately
// rejects any synchronous connections or credentials lookup.
fn complete(host: &Local, plan: Value) -> Value {
    assert_eq!(plan["rpc"]["pluginId"], "@nexus-terminal/ssh-tools");
    assert_eq!(
        plan["rpc"]["method"],
        if plan["state"]["kind"] == "test" {
            "connection.test"
        } else {
            "session.open"
        }
    );
    assert_eq!(
        plan["discard"],
        json!({"pluginId":TOOLS,"method":"session.close"})
    );
    let input = &plan["rpc"]["input"];
    assert_eq!(input["connectionId"], CONNECTION);
    if plan["state"]["kind"] == "test" {
        assert!(input.get("terminal").is_none());
    } else {
        assert_eq!(input["terminal"]["term"], "xterm-256color");
    }
    if plan["state"]["kind"] == "create" {
        assert_eq!(
            input["terminal"],
            json!({"term":"xterm-256color","cols":80,"rows":24})
        );
    }
    let expected = &input["expectedOrigin"];
    let binding = format!("{:064x}", host.revision.get());
    let reply = if input["hostKeyFingerprint"] != PIN && expected["fingerprint"] != PIN {
        json!({"status":200,"body":{"kind":"confirmation","source":"connections","stage":"target","reason":"hostKey","code":"CONNECTIONS_TARGET_HOST_KEY_CONFIRM","fingerprint":PIN,"private":HANDLE}})
    } else if host.changed.get() {
        json!({"status":409,"body":{"source":"connections","stage":"target","reason":"failure","code":"CONNECTIONS_TARGET_CHANGED"}})
    } else if expected["manual"] == false && expected["binding"] != binding {
        json!({"status":409,"body":{"source":"connections","stage":"target","reason":"failure","code":"CONNECTIONS_CREDENTIAL_CHANGED"}})
    } else if plan["state"]["kind"] == "test" {
        ok(json!({"kind":"tested","connectionId":CONNECTION}))
    } else {
        host.disconnected.set(false);
        ok(
            json!({"shell":"fixture-shell","connectionId":CONNECTION,"name":"fixture","routeIdentity":ROUTE,
          "sessionId":HANDLE,"origin":{"binding":binding,"fingerprint":PIN,"host":"fixture","port":22,"extra":HANDLE}}),
        )
    };
    json!({"state":plan["state"],"reply":reply})
}

fn begin(r: &mut Registry, host: &Local, path: &str, body: Value) -> Value {
    r.http(
        host,
        Request {
            method: "POST".into(),
            path: path.into(),
            body,
            ..Default::default()
        },
    )
    .unwrap()
}

fn request(r: &mut Registry, host: &Local, method: &str, path: &str, body: Value) -> Reply {
    let req = Request {
        method: method.into(),
        path: path.into(),
        body,
        ..Default::default()
    };
    let response = r.http(host, req).and_then(|value| {
        if value.get("rpc").is_some() {
            r.resume(host, complete(host, value))
        } else {
            Ok(value)
        }
    });
    r.flush(host);
    response
}

#[test]
fn session_ids_match_the_workspace_uuid_schema() {
    let mut r = Registry::default();
    let h = Local::default();
    for id in [
        "80b909a6-ec8a-9f6d-af07-a6c29f156b10",
        "80b909a6-ec8a-4f6d-0f07-a6c29f156b10",
    ] {
        assert_eq!(
            request(&mut r, &h, "POST", "/sessions", json!({"connectionId":id})),
            Err(INVALID)
        );
    }
    assert!(valid_id(&Uuid::nil().to_string()));
    assert!(valid_id(&Uuid::max().to_string()));
}

fn create(r: &mut Registry, h: &Local) -> Result<String, Problem> {
    let reply = request(
        r,
        h,
        "POST",
        "/sessions",
        json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN}),
    )?;
    assert_eq!(reply["body"]["result"]["state"], "created");
    Ok(string(&reply["body"]["result"]["session"]["id"]).to_owned())
}

fn frame(response: &Value) -> Value {
    serde_json::from_slice(
        &STANDARD
            .decode(string(&response["frames"][0]["data"]))
            .unwrap(),
    )
    .unwrap()
}

fn open(r: &mut Registry, h: &Local, id: &str, ws: &str, resume: bool) -> Value {
    let response=r.socket(h,json!({"id":ws,"event":"open","path":"/terminal","query":{"sessionId":id,"resume":if resume {"1"} else {"0"}}})).unwrap();
    r.flush(h);
    response
}

fn send(r: &mut Registry, h: &Local, body: Value) -> Value {
    r.socket(
        h,
        json!({"id":"ws","event":"message","data":STANDARD.encode(body.to_string())}),
    )
    .unwrap()
}

fn poll(r: &mut Registry, h: &Local, ws: &str) -> Value {
    r.socket(h, json!({"id":ws,"event":"poll"})).unwrap()
}

fn capture(reply: Value) -> Vec<u8> {
    let h = Local::default();
    let response = streams::event(&h, json!({"id":reply["stream"],"event":"read"})).unwrap();
    assert_eq!(response["done"], true);
    h.pushed.take()
}

#[test]
fn trust_suspend_and_history() {
    let h = Local::default();
    let mut r = Registry::default();
    let reply = request(
        &mut r,
        &h,
        "POST",
        "/sessions",
        json!({"connectionId":CONNECTION}),
    )
    .unwrap();
    assert_eq!(
        reply["body"]["result"],
        json!({"state":"confirm-host","fingerprint":PIN})
    );
    assert!(r.items.is_empty());
    let id = create(&mut r, &h).unwrap();
    let path = |x: &str| format!("/sessions/{id}/{x}");
    let first = frame(&open(&mut r, &h, &id, "ws", false));
    assert_eq!(first["cols"], 80);
    assert_eq!(open(&mut r, &h, &id, "other", false)["close"], 1008);
    let attachment = h.state.borrow()["items"][0]["attachmentId"].clone();
    // Public association excludes the route, login, credential and private handles.
    assert_eq!(
        h.state.borrow()["items"][0]["endpoint"],
        json!({"host":"fixture","port":22,
        "fingerprint":PIN, "binding":"0".repeat(64)})
    );
    assert!(!h.state.borrow().to_string().contains(ROUTE));
    assert!(valid_id(string(&attachment)));
    assert_eq!(first["attachmentId"], attachment);
    send(
        &mut r,
        &h,
        json!({"type":"resize","cols":142,"rows":44,"generation":0}),
    );
    assert_eq!(r.items[&id].cols, 142);
    send(
        &mut r,
        &h,
        json!({"type":"input","data":"你好","generation":0}),
    );
    assert_eq!(h.input.take(), "你好");
    assert_eq!(
        frame(&send(&mut r, &h, json!({"type":"latency","probe":2})))["sshMs"],
        12
    );
    let data = "start\r\n中".as_bytes();
    for (raw, want) in [(&data[..8], "start\r\n"), (&data[8..], "中")] {
        h.output.replace(raw.to_vec());
        let response = poll(&mut r, &h, "ws");
        assert_eq!(response["frames"][0]["data"], STANDARD.encode(want));
        assert_eq!(response["frames"][0]["binary"], true);
    }
    let mark = request(
        &mut r,
        &h,
        "PATCH",
        &path("mark"),
        json!({"attachmentId":attachment,"marked":true}),
    )
    .unwrap();
    let log = string(&mark["body"]["outputLogId"]);
    assert!(valid_id(log));
    let start = Instant::now();
    r.socket(&h, json!({"event":"close","id":"ws","code":4000}))
        .unwrap();
    let s = r.items.get_mut(&id).unwrap();
    assert_eq!(s.info.state, State::Disconnected);
    assert!(s.deadline.unwrap() >= start + Duration::from_secs(120));
    s.deadline = Some(start);
    r.tick(&h);
    assert_eq!(r.items[&id].info.state, State::Suspended);
    assert_eq!(h.closed.get(), 0);
    h.output.replace(b"\x1b[31mafter-detach\x1b[0m".to_vec());
    r.tick(&h);
    let log_request = |method: &str, name: &str| Request {
        method: method.into(),
        path: path(name),
        query: [("logId".into(), log.into())].into(),
        ..Default::default()
    };
    assert_eq!(
        r.http(&h, log_request("GET", "history")).unwrap()["body"]["data"],
        "start\n中after-detach"
    );
    let raw = capture(r.http(&h, log_request("GET", "history/export")).unwrap());
    assert_eq!(raw, "start\r\n中\x1b[31mafter-detach\x1b[0m".as_bytes());
    assert_eq!(open(&mut r, &h, &id, "other", false)["close"], 1008);
    let resumed = frame(&open(&mut r, &h, &id, "new", true));
    assert!(string(&resumed["data"]).ends_with("after-detach\x1b[0m"));
    assert_eq!(resumed["attachmentId"], r.items[&id].info.attachment_id);
    assert_ne!(resumed["attachmentId"], attachment);
    assert_eq!(open(&mut r, &h, &id, "loser", true)["close"], 1008);
    let previous = json!({"attachmentId":attachment});
    assert_eq!(
        request(&mut r, &h, "POST", &path("release"), previous),
        Err(Problem(409, "WORKSPACE_SESSION_BUSY"))
    );
    assert!(r.http(&h, log_request("DELETE", "suspended")).is_err());
    let release = json!({"attachmentId":r.items[&id].info.attachment_id,"presentation":{"compact":{"sizes":{"terminal":0.5},"scales":{}}}});
    for _ in 0..2 {
        assert_eq!(
            request(&mut r, &h, "POST", &path("release"), release.clone()).unwrap()["status"],
            204
        );
        assert_eq!(r.items[&id].info.state, State::Suspended);
    }
    assert_eq!(
        request(
            &mut r,
            &h,
            "PATCH",
            &path("suspended"),
            json!({"logId":log,"name":" saved "})
        )
        .unwrap()["body"]["name"],
        "saved"
    );
    assert_eq!(
        r.http(&h, log_request("DELETE", "suspended")).unwrap()["status"],
        204
    );
    assert_eq!(h.closed.get(), 1);
    assert!(r.items.is_empty());
}

#[test]
fn status_detach_and_suspend_cancel_pending_samples() {
    let h = Local::default();
    let mut r = Registry::default();
    let id = create(&mut r, &h).unwrap();
    open(&mut r, &h, &id, "ws", false);
    for socket in ["status-a", "status-b"] {
        r.socket(
            &h,
            json!({"id":socket,"event":"open","path":"/status","query":{"sessionId":id}}),
        )
        .unwrap();
        h.pending.set(true);
        assert_eq!(poll(&mut r, &h, socket), json!({"pollAfterMs":100}));
        if socket == "status-a" {
            r.socket(&h, json!({"id":socket,"event":"close"})).unwrap();
            assert_eq!(h.status_closed.get(), 1);
        } else {
            r.items.get_mut(&id).unwrap().info.marked_for_suspend = true;
            r.release(&h, &id);
            assert_eq!(h.status_closed.get(), 2);
        }
        assert!(r.items[&id].next_status.is_none());
        assert_eq!(h.closed.get(), 0);
    }
}

#[test]
fn reconnect_generation_status_and_cleanup() {
    let h = Local::default();
    let mut r = Registry::default();
    let id = create(&mut r, &h).unwrap();
    open(&mut r, &h, &id, "ws", false);
    r.socket(
        &h,
        json!({"id":"status","event":"open","path":"/status","query":{"sessionId":id}}),
    )
    .unwrap();
    h.pending.set(true);
    assert_eq!(poll(&mut r, &h, "status"), json!({"pollAfterMs":100}));
    r.items.get_mut(&id).unwrap().next_status = None;
    assert_eq!(
        frame(&poll(&mut r, &h, "status"))["sample"],
        json!({"timestamp":123,"cpuPercent":23})
    );
    assert_eq!(poll(&mut r, &h, "status"), json!({"pollAfterMs":1000}));
    assert!(poll(&mut r, &h, "ws").get("pollAfterMs").is_none());
    h.disconnected.set(true);
    assert_eq!(frame(&poll(&mut r, &h, "ws"))["type"], "ssh-lost");
    assert_eq!(poll(&mut r, &h, "status"), json!({"close":1000}));
    assert_eq!(h.status_closed.get(), 1);
    h.revision.set(1);
    let reconnect = |r: &mut Registry, manual: bool| {
        request(
            r,
            &h,
            "POST",
            &format!("/sessions/{id}/reconnect"),
            json!({"manual":manual}),
        )
    };
    assert_eq!(
        reconnect(&mut r, false),
        Err(Problem(409, "WORKSPACE_RECONNECT_CREDENTIAL_CHANGED"))
    );
    h.changed.set(true);
    assert_eq!(
        reconnect(&mut r, true),
        Err(Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED"))
    );
    h.changed.set(false);
    assert_eq!(
        reconnect(&mut r, true).unwrap()["body"]["result"]["state"],
        "reconnected"
    );
    assert_eq!(frame(&poll(&mut r, &h, "ws"))["generation"], 1);
    send(
        &mut r,
        &h,
        json!({"type":"input","generation":0,"data":"stale"}),
    );
    assert!(h.input.take().is_empty());
    assert_eq!(r.items[&id].info.terminal, Terminal::Running);
    r.socket(&h, json!({"event":"close","id":"ws","code":1000}))
        .unwrap();
    assert!(r.items.is_empty());
    assert_eq!(h.closed.get(), 2);
    h.cancelled.set(true);
    assert!(create(&mut r, &h).is_err());
    assert_eq!(h.closed.get(), 3);
    assert!(r.items.is_empty());
    h.cancelled.set(false);
    create(&mut r, &h).unwrap();
    assert!(r.stop(&h));
    assert_eq!(h.closed.get(), 4);
}

#[test]
fn stop_drains_all_sessions_even_when_one_close_is_unconfirmed() {
    let h = Local::default();
    let mut registry = Registry::default();
    let id = create(&mut registry, &h).unwrap();
    open(&mut registry, &h, &id, "ws", false);
    registry
        .socket(
            &h,
            json!({"id":"status","event":"open","path":"/status","query":{"sessionId":id}}),
        )
        .unwrap();
    create(&mut registry, &h).unwrap();
    h.fail_close.set(true);
    assert!(!registry.stop(&h));
    assert_eq!(h.closed.get(), 2);
    assert_eq!(h.status_closed.get(), 1);
    assert!(registry.items.is_empty());
    let guard = SESSIONS.lock().unwrap();
    assert!(!reset());
    drop(guard);
}

#[test]
fn full_registry_allows_reattachment_and_releases_expired_sessions() {
    let mut r = Registry::default();
    let h = Local::default();
    let id = create(&mut r, &h).unwrap();
    open(&mut r, &h, &id, "ws", false);
    for _ in 1..64 {
        create(&mut r, &h).unwrap();
    }
    r.socket(&h, json!({"id":"ws","event":"close","code":1006}))
        .unwrap();
    assert_eq!(
        create(&mut r, &h),
        Err(Problem(409, "WORKSPACE_SESSION_LIMIT"))
    );
    h.output.replace(b"held".to_vec());
    let s = r.items.get_mut(&id).unwrap();
    s.poll(&h, &mut r.dirty);
    assert_eq!(frame(&open(&mut r, &h, &id, "ws", false))["data"], "held");
    assert!(r.items[&id].deadline.is_none());
    r.socket(&h, json!({"id":"ws","event":"close","code":1006}))
        .unwrap();
    r.items.get_mut(&id).unwrap().deadline = Some(Instant::now());
    r.tick(&h);
    assert_eq!(h.closed.get(), 1);
    assert_eq!(r.items.len(), 63);
    assert!(!r.items.contains_key(&id));
    create(&mut r, &h).unwrap();
    assert!(r.stop(&h));
}

#[test]
fn utf8_pages_and_replay_control_sequences() {
    use history::History;
    let mut log = History::default();
    let text = "中文\r\n".repeat(600000);
    log.append(&text, true);
    let mut before = None;
    let mut total = 0;
    loop {
        let page = log.page(before);
        let data = string(&page["data"]);
        assert!(!data.contains('\u{fffd}'));
        assert_eq!(page["truncated"], false);
        total += data.len();
        let Some(cursor) = page["before"].as_u64() else {
            break;
        };
        assert!((cursor as usize) < before.unwrap_or(usize::MAX));
        before = Some(cursor as usize);
    }
    assert_eq!(total, text.replace('\r', "").len());
    for marked in [false, true] {
        let mut log = History::default();
        log.append("\x1b[?1049h\x1b[?2004h\x1b[3", marked);
        log.append(&("1m".to_owned() + &"a".repeat((128 << 10) - 2)), marked);
        assert!(log.replay().starts_with("\x1b[?1049h\x1b[?2004haaa"));
        log.append("\x1b[?1049l\x1b[?2004l\x1b]0;hidden-title\x07", marked);
        log.append(&"中".repeat((128 << 10) / 3), marked);
        let output = log.replay();
        assert!(output.starts_with("\x1b[?1049l\x1b[?2004l中"));
        assert!(!output.contains("hidden-title"));
    }
}

#[test]
fn large_export_holds_immutable_chunks_while_live_output_rolls() {
    let h = Local::default();
    let mut history = history::History::default();
    let block = "x".repeat(64 << 10);
    history.append("中", true);
    assert_eq!(history.len(), 3);
    for _ in 0..1599 {
        history.append(&block, true);
    }
    history.append(&block[2..], true);
    assert_eq!(history.len(), (100 << 20) - 2);
    history.append("xx", true);
    assert_eq!(history.len(), 100 << 20);
    let page = history.page(None);
    assert_eq!(string(&page["data"]).len(), 256 << 10);
    assert_eq!(page["truncated"], true);
    let id = history.export(&h, json!({})).unwrap()["stream"].clone();
    history.append("late", true);
    let cursor = page["before"].as_u64().unwrap() as usize;
    assert_eq!(history.page(Some(cursor))["before"], cursor - (256 << 10));
    history.unmark();
    assert_eq!(history.len(), 128 << 10);
    assert!(history.replay().ends_with("late"));
    let mut total = 0;
    loop {
        let part = streams::event(&h, json!({"event":"read","id":id})).unwrap();
        let data = h.pushed.take();
        assert_eq!(data, &block.as_bytes()[..data.len()]);
        total += data.len();
        if part["done"] == true {
            break;
        }
    }
    assert_eq!(total, 100 << 20);
    assert!(streams::event(&h, json!({"event":"read","id":id})).is_err());
}

#[test]
fn shell_directory_requires_a_fresh_prompt_and_quotes_paths() {
    let mut r = Registry::default();
    let h = Local::default();
    let id = create(&mut r, &h).unwrap();
    open(&mut r, &h, &id, "ws", false);
    let path = format!("/sessions/{id}/terminal-directory");
    let sync = |r: &mut Registry, method: &str, expected: &str| {
        r.http(
            &h,
            Request {
                path: path.clone(),
                method: method.into(),
                body: if method == "GET" {
                    Value::Null
                } else {
                    json!({"path":"/a'b"})
                },
                query: [("expectedBinding".into(), expected.repeat(64))].into(),
                ..Default::default()
            },
        )
    };
    let change = |r: &mut Registry| sync(r, "POST", "0");
    assert_eq!(request(&mut r, &h, "GET", &path, Value::Null), Err(INVALID));
    assert!(change(&mut r).is_err());
    let d = &mut r.items.get_mut(&id).unwrap().directory;
    d.observe("\x1b]7;file://fixture/a%20b\x1b");
    d.observe("\\\x1b]133;B\x07");
    for method in ["GET", "POST"] {
        assert_eq!(
            sync(&mut r, method, "f"),
            Err(Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED"))
        );
    }
    assert!(h.input.borrow().is_empty());
    assert_eq!(sync(&mut r, "GET", "0").unwrap()["body"]["path"], "/a b");
    change(&mut r).unwrap();
    assert_eq!(h.input.take(), "cd '/a'\\''b'\r");
    assert!(change(&mut r).is_err());
    assert!(h.input.take().is_empty());
}

#[test]
fn private_directory_frames_do_not_leak_into_output() {
    let h = Local::default();
    for prompt in ["$ ", "% ", "# "] {
        let mut s = sessions::Session::default();
        s.setup_prompt(&h, "Welcome\r\n");
        assert!(h.input.borrow().is_empty());
        for _ in 0..2 {
            s.setup_prompt(&h, &format!("\x1b[?2004h{prompt}"));
        }
        let hook = h.input.take();
        assert_eq!(hook.matches('\r').count(), 1);
        let marker = hook
            .split_once("]777;")
            .unwrap()
            .1
            .split_once(';')
            .unwrap()
            .0;
        let raw = format!("hello\r\n{hook}\n\x1b]777;{marker};/home/中文\x07{prompt}");
        let mut output = String::new();
        for ch in raw.chars() {
            output.push_str(&s.directory.filter(ch.to_string(), false));
        }
        assert_eq!(output, format!("hello\r\n{prompt}"));
    }
    let mut s = sessions::Session::default();
    s.directory.input();
    s.setup_prompt(&h, "\x1b[?2004h$ ");
    assert!(h.input.borrow().is_empty());
}

#[test]
fn pending_dial_yields_to_terminal_and_rechecks_capacity() {
    let mut r = Registry::default();
    let host = Local::default();
    let id = create(&mut r, &host).unwrap();
    open(&mut r, &host, &id, "ws", false);
    let plan = begin(
        &mut r,
        &host,
        "/sessions",
        json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN}),
    );
    assert_eq!(
        plan["state"],
        json!({"kind":"create","connectionId":CONNECTION})
    );
    assert_eq!(r.items.len(), 1);
    send(
        &mut r,
        &host,
        json!({"type":"input","generation":0,"data":"abc"}),
    );
    assert_eq!(host.input.take(), "abc");
    host.output.replace(b"live".to_vec());
    assert_eq!(
        poll(&mut r, &host, "ws")["frames"][0]["data"],
        STANDARD.encode("live")
    );
    for _ in 1..64 {
        create(&mut r, &host).unwrap();
    }
    assert_eq!(
        r.resume(&host, complete(&host, plan)),
        Err(Problem(409, "WORKSPACE_SESSION_LIMIT"))
    );
    assert_eq!(host.closed.get(), 1);
    assert!(host.resizes.borrow().is_empty());
    assert_eq!(r.items.len(), 64);
}

#[test]
fn stale_reconnect_results_cannot_replace_a_new_attachment_or_a_new_attempt() {
    let mut r = Registry::default();
    let host = Local::default();
    let id = create(&mut r, &host).unwrap();
    open(&mut r, &host, &id, "ws", false);
    host.disconnected.set(true);
    poll(&mut r, &host, "ws");
    let reconnect = |r: &mut Registry| {
        let plan = begin(
            r,
            &host,
            &format!("/sessions/{id}/reconnect"),
            json!({"manual":false}),
        );
        assert_eq!(
            plan["rpc"]["input"]["expectedOrigin"],
            json!({"host":"fixture","port":22,"fingerprint":PIN,"binding":"0".repeat(64),"manual":false})
        );
        assert_eq!(plan["rpc"]["input"]["expectedRoute"], ROUTE);
        complete(&host, plan)
    };
    let stale = reconnect(&mut r);
    r.socket(&host, json!({"event":"close","id":"ws","code":1006}))
        .unwrap();
    open(&mut r, &host, &id, "new", false);
    assert_eq!(
        r.resume(&host, stale),
        Err(Problem(409, "WORKSPACE_SESSION_BUSY"))
    );
    let older = reconnect(&mut r);
    let latest = reconnect(&mut r);
    assert_eq!(
        r.resume(&host, older),
        Err(Problem(409, "WORKSPACE_SESSION_BUSY"))
    );
    let mut wrong = latest;
    wrong["reply"]["body"]["origin"]["binding"] = json!("1".repeat(64));
    assert_eq!(
        r.resume(&host, wrong),
        Err(Problem(409, "WORKSPACE_RECONNECT_CREDENTIAL_CHANGED"))
    );
    let mut rerouted = reconnect(&mut r);
    rerouted["reply"]["body"]["routeIdentity"] = json!("2".repeat(64));
    assert_eq!(
        r.resume(&host, rerouted),
        Err(Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED"))
    );
    let late = reconnect(&mut r);
    r.remove(&host, &id);
    assert_eq!(
        r.resume(&host, late),
        Err(Problem(404, "WORKSPACE_SESSION_NOT_FOUND"))
    );
    assert!(host.resizes.borrow().is_empty());
    assert_eq!(host.closed.get(), 6);
    assert!(r.items.is_empty());
}

#[test]
fn failed_resume_always_releases_its_handle() {
    let mut r = Registry::default();
    let host = Local::default();
    let create = |r: &mut Registry| {
        complete(
            &host,
            begin(
                r,
                &host,
                "/sessions",
                json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN}),
            ),
        )
    };
    let mut input = create(&mut r);
    input["state"] = Value::Null;
    assert_eq!(r.resume(&host, input), Err(INVALID));
    let mut input = create(&mut r);
    input["reply"]["body"]["connectionId"] = json!(CREDENTIAL);
    assert_eq!(r.resume(&host, input), Err(FAILED));
    let input = create(&mut r);
    host.cancelled.set(true);
    assert_eq!(r.resume(&host, input), Err(sessions::DISCONNECTED));
    host.cancelled.set(false);
    let mut input = create(&mut r);
    input["reply"]["body"]["shell"] = Value::Null;
    assert_eq!(r.resume(&host, input), Err(sessions::DISCONNECTED));
    assert_eq!(host.closed.get(), 4);
    for field in [
        "routeIdentity",
        "origin",
        "origin/binding",
        "origin/host",
        "origin/fingerprint",
        "origin/port",
    ] {
        let mut input = create(&mut r);
        *input.pointer_mut(&format!("/reply/body/{field}")).unwrap() = json!("");
        assert_eq!(r.resume(&host, input), Err(FAILED), "{field}");
    }
    assert_eq!(host.closed.get(), 10);
    assert!(r.items.is_empty());
}

#[test]
fn reconnect_reconciles_the_latest_resize_before_handoff() {
    let mut r = Registry::default();
    let host = Local::default();
    let id = create(&mut r, &host).unwrap();
    open(&mut r, &host, &id, "ws", false);
    let resize = |r: &mut Registry, cols: u32, rows: u32, generation: u32| {
        send(
            r,
            &host,
            json!({"type":"resize","cols":cols,"rows":rows,"generation":generation}),
        );
    };
    resize(&mut r, 100, 40, 0);
    assert_eq!(host.resizes.take().len(), 1);
    host.disconnected.set(true);
    poll(&mut r, &host, "ws");
    let reconnect = |r: &mut Registry| {
        begin(
            r,
            &host,
            &format!("/sessions/{id}/reconnect"),
            json!({"manual":false}),
        )
    };
    let plan = reconnect(&mut r);
    assert_eq!(
        plan["rpc"]["input"]["terminal"],
        json!({"term":"xterm-256color","cols":100,"rows":40})
    );
    resize(&mut r, 110, 42, 0);
    resize(&mut r, 130, 48, 0);
    resize(&mut r, 70, 10, 1);
    assert!(host.resizes.borrow().is_empty());
    r.resume(&host, complete(&host, plan)).unwrap();
    assert_eq!(
        host.resizes.take(),
        vec![json!({"sessionId":HANDLE,"shell":"fixture-shell","cols":130,"rows":48})]
    );
    let snapshot = frame(&poll(&mut r, &host, "ws"));
    assert_eq!(snapshot["cols"], 130);
    assert_eq!(snapshot["rows"], 48);
    assert_eq!(snapshot["generation"], 1);
    host.disconnected.set(true);
    poll(&mut r, &host, "ws");
    let plan = reconnect(&mut r);
    r.resume(&host, complete(&host, plan)).unwrap();
    assert!(host.resizes.borrow().is_empty());
}

#[test]
fn failed_or_cancelled_resize_releases_the_pending_handle() {
    let mut r = Registry::default();
    let host = Local::default();
    let id = create(&mut r, &host).unwrap();
    open(&mut r, &host, &id, "ws", false);
    host.disconnected.set(true);
    poll(&mut r, &host, "ws");
    for (cancel, cols) in [(false, 100), (true, 120)] {
        let plan = begin(
            &mut r,
            &host,
            &format!("/sessions/{id}/reconnect"),
            json!({"manual":true}),
        );
        send(
            &mut r,
            &host,
            json!({"type":"resize","cols":cols,"rows":40,"generation":0}),
        );
        host.resize_failed.set(!cancel);
        host.cancel_after_resize.set(cancel);
        let closed = host.closed.get();
        assert_eq!(
            r.resume(&host, complete(&host, plan)),
            Err(sessions::DISCONNECTED)
        );
        assert_eq!(host.resizes.take().len(), 1);
        assert_eq!(host.closed.get(), closed + 1);
        assert_eq!(r.items[&id].generation, 0);
        assert_eq!(r.items[&id].info.terminal, Terminal::Lost);
        assert!(r.items[&id].handle.is_empty());
    }
}

#[test]
fn failed_cleanup_before_stop_also_blocks_reuse() {
    for cancelled in [true, false] {
        let h = Local::default();
        let mut registry = Registry::default();
        h.fail_close.set(true);
        if cancelled {
            h.cancelled.set(true);
            assert!(create(&mut registry, &h).is_err());
            h.cancelled.set(false);
        } else {
            let id = create(&mut registry, &h).unwrap();
            registry.remove(&h, &id);
        }
        assert!(registry.items.is_empty());
        assert_eq!(h.closed.get(), 1);
        assert!(!registry.stop(&h));
    }
}

#[test]
fn cancelled_poll_during_pause_preserves_the_session() {
    let h = Local::default();
    let mut r = Registry::default();
    let id = create(&mut r, &h).unwrap();
    h.cancelled.set(true);
    r.tick(&h);
    assert_eq!(h.closed.get(), 0);
    assert!(r.items[&id].info.terminal == Terminal::Running);
    h.cancelled.set(false);
    r.tick(&h);
    assert!(r.stop(&h));
    assert_eq!(h.closed.get(), 1);
}

#[test]
fn cancelled_terminal_writes_allow_reattach_but_disconnected_writes_close_ssh() {
    for message in [
        json!({"type":"input","data":"text","generation":0}),
        json!({"type":"resize","cols":132,"rows":42,"generation":0}),
    ] {
        let h = Local::default();
        let mut r = Registry::default();
        let id = create(&mut r, &h).unwrap();
        open(&mut r, &h, &id, "ws", false);

        h.cancelled.set(true);
        assert_eq!(send(&mut r, &h, message.clone()), json!({}));
        h.cancelled.set(false);
        r.socket(&h, json!({"id":"ws","event":"close","code":1001}))
            .unwrap();
        let snapshot = frame(&open(&mut r, &h, &id, "ws", false));
        assert_eq!(snapshot["closed"], false);
        assert_eq!(snapshot["cols"], 80);
        assert_eq!(snapshot["rows"], 24);
        h.output.replace(b"still running".to_vec());
        assert_eq!(
            poll(&mut r, &h, "ws")["frames"][0]["data"],
            STANDARD.encode("still running")
        );
        assert!(h.input.borrow().is_empty());
        assert!(h.resizes.borrow().is_empty());
        assert_eq!(h.closed.get(), 0);

        h.disconnected.set(true);
        assert_eq!(frame(&send(&mut r, &h, message))["type"], "ssh-lost");
        assert_eq!(r.items[&id].info.terminal, Terminal::Lost);
        assert!(r.stop(&h));
        assert_eq!(h.closed.get(), 1);
    }
}

#[test]
fn first_terminal_dial_preserves_the_selected_revision_through_confirmation() {
    let mut registry = Registry::default();
    let host = Local::default();
    for revision in [json!(-1), Value::Null, json!("1")] {
        let value = json!({"connectionId":CONNECTION,"expectedUpdatedAt":revision});
        assert_eq!(
            request(&mut registry, &host, "POST", "/sessions", value),
            Err(INVALID)
        );
    }
    let body = json!({"connectionId":CONNECTION,"expectedUpdatedAt":1234});
    let mut confirmed = body.clone();
    confirmed["hostKeyFingerprint"] = json!(PIN);
    for value in [body, confirmed] {
        let plan = begin(&mut registry, &host, "/sessions", value);
        assert_eq!(plan["rpc"]["input"]["expectedUpdatedAt"], 1234);
    }
}

#[test]
fn dial_errors_use_declared_categories_and_project_only_public_fields() {
    let host = Local::default();
    let mut r = Registry::default();
    let mut failure = |body: Value| {
        let plan = begin(
            &mut r,
            &host,
            "/sessions",
            json!({"connectionId":CONNECTION}),
        );
        r.resume(
            &host,
            json!({"state":plan["state"],"reply":{"status":409,"body":body}}),
        )
    };
    let unknown = Err(Problem(502, "WORKSPACE_OPERATION_FAILED"));
    assert_eq!(failure(json!({"code":"SSH_CONNECTION_FAILED"})), unknown);
    assert_eq!(
        failure(
            json!({"source":"ssh","stage":"target","reason":"unknown","code":"SSH_CONNECTION_FAILED"})
        ),
        unknown
    );
    assert_eq!(failure(json!({"source":"ssh","stage":"target","reason":"failure","code":"SSH_CONNECTION_FAILED"})).unwrap()["status"],502);
    assert_eq!(failure(json!({"source":"connections","stage":"proxy","reason":"transient","code":"OTHER_TIMEOUT","extra":HANDLE})).unwrap(),
        json!({"status":503,"body":{"code":"OTHER_TIMEOUT"}}));
    assert_eq!(
        failure(
            json!({"source":"credentials","stage":"target","reason":"credential","code":"CREDENTIALS_NOT_FOUND"})
        ),
        Err(Problem(409, "WORKSPACE_CREDENTIAL_REQUIRED"))
    );
    for stage in ["proxy", "jump"] {
        assert_eq!(
            failure(
                json!({"source":"credentials","stage":stage,"reason":"credential","code":"CREDENTIALS_NOT_FOUND"})
            ),
            Err(Problem(409, "WORKSPACE_CREDENTIAL_REQUIRED"))
        );
    }
    let jump = failure(json!({"source":"connections","stage":"jump","reason":"hostKey","code":"VERIFY_PIN","host":"fixture","port":22,"connectionId":CONNECTION,"fingerprint":PIN,"internal":HANDLE})).unwrap();
    assert_eq!(
        jump["body"]["result"],
        json!({"state":"confirm-host","fingerprint":PIN,"jump":{"host":"fixture","port":22,"connectionId":CONNECTION}})
    );
    assert!(r.items.is_empty());
}

#[test]
fn cross_device_checkpoint_replays_only_contiguous_output_from_the_attached_owner() {
    let host = Local::default();
    let mut registry = Registry::default();
    let id = create(&mut registry, &host).unwrap();
    let initial = frame(&open(&mut registry, &host, &id, "ws", false));
    let attachment = &initial["attachmentId"];
    let submit = |registry: &mut Registry,
                  owner: &Value,
                  generation: u32,
                  offset: usize,
                  cols: u32,
                  screen: &str| {
        send(
            registry,
            &host,
            json!({"type":"checkpoint","attachmentId":owner,"generation":generation,
            "offset":offset,"cols":cols,"rows":24,"data":screen}),
        )
    };
    let first = "中\x1b[?2004h";
    host.output.replace(first.as_bytes().to_vec());
    poll(&mut registry, &host, "ws");
    let screen = "中\x1b[?2004h\x1b[1;3H";
    assert_eq!(
        submit(&mut registry, attachment, 0, first.len(), 80, screen),
        json!({})
    );
    host.output.replace("界".as_bytes().to_vec());
    poll(&mut registry, &host, "ws");
    let pos = first.len() + "界".len();
    submit(&mut registry, &json!(CONNECTION), 0, pos, 80, "wrong owner");
    submit(&mut registry, attachment, 1, pos, 80, "wrong generation");
    submit(&mut registry, attachment, 0, pos, 100, "wrong size");
    send(
        &mut registry,
        &host,
        json!({"type":"resize","cols":120,"rows":27,"generation":0}),
    );
    registry
        .socket(&host, json!({"id":"ws","event":"close","code":1006}))
        .unwrap();
    host.output.replace(b"offline".to_vec());
    registry.tick(&host);
    let resumed = frame(&open(&mut registry, &host, &id, "device2", false));
    assert_ne!(&resumed["attachmentId"], attachment);
    assert_eq!(resumed["offset"], pos + 7);
    assert_eq!(resumed["data"], screen);
    assert_eq!(
        resumed["tail"],
        json!([
            {"data":"界","cols":80,"rows":24},
            {"data":"offline","cols":120,"rows":27}
        ])
    );
    assert_eq!(
        submit(&mut registry, attachment, 0, pos, 80, "retired")["close"],
        1000
    );
    assert!(host.input.borrow().is_empty());
}

#[test]
fn ssh_test_uses_only_a_saved_connection_and_closes_the_handle() {
    let mut registry = Registry::default();
    let host = Local::default();
    for invalid in [
        json!({"connectionId":CONNECTION,"password":"unused"}),
        json!({"connectionId":CONNECTION,"rememberTarget":true}),
        json!({"connectionId":CONNECTION,"rememberJumpHosts":[CONNECTION]}),
        json!({"connectionId":CONNECTION,"terminal":{}}),
    ] {
        assert_eq!(
            request(&mut registry, &host, "POST", "/sessions/test", invalid),
            Err(INVALID)
        );
    }
    let body = json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN,"expectedUpdatedAt":19});
    for cancel in [false, true] {
        let plan = begin(&mut registry, &host, "/sessions/test", body.clone());
        assert_eq!(plan["rpc"]["input"]["rememberTarget"], false);
        assert_eq!(plan["rpc"]["input"]["expectedUpdatedAt"], 19);
        let reply = complete(&host, plan);
        host.cancelled.set(cancel);
        let outcome = registry.resume(&host, reply);
        if cancel {
            assert!(outcome.is_err())
        } else {
            let value = outcome.unwrap();
            assert_eq!(value["body"]["result"]["state"], "tested");
            assert!(!value.to_string().contains(HANDLE));
        }
        assert!(registry.items.is_empty());
    }
    assert_eq!(host.closed.get(), 0);
}
