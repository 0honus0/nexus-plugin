use super::*;
use crate::Service;
use nexus_plugin::{Host, Response};
use std::{
    cell::{Cell, RefCell},
    ffi::CStr,
};
const LOGIN: &str = "aaaaaaaa-1111-4444-8888-000000000001";

const SECRET: &str = "fixture-secret";
fn pin(c: char) -> String {
    format!("SHA256:{}", c.to_string().repeat(43))
}

fn dispatch(f: &Fixture, event: &str, input: Value) -> Step {
    f.service.borrow_mut().dispatch(f, event, input)
}
#[derive(Default)]
struct Fixture {
    service: RefCell<Service>,

    routes: RefCell<BTreeMap<String, Value>>,
    commits: RefCell<Vec<Value>>,
    stale: Cell<bool>,
    next: Cell<u32>,
    attempts: RefCell<Vec<Value>>,
    cancelled: Cell<bool>,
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
impl Host for Fixture {
    fn uuid(&self) -> Result<String, Problem> {
        self.next.set(self.next.get() + 1);
        Ok(format!("cccccccc-1111-4444-8888-{:012}", self.next.get()))
    }
    fn invoke(&self, method: &CStr, request: Value) -> Result<Value, Problem> {
        match method.to_bytes() {
            b"request.cancelled" => Ok(json!({"cancelled":self.cancelled.get()})),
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
                    (CONNECTIONS, "ssh.route") => {
                        let routes = self.routes.borrow();
                        let target = &routes[input["id"].as_str().unwrap()];
                        let mut hops = Vec::new();
                        if let Some(ids) = target["route"]["connectionIds"].as_array() {
                            for id in ids {
                                hops.push(routes[id.as_str().unwrap()].clone())
                            }
                        }
                        hops.push(target.clone());
                        (200, json!({"hops":hops}))
                    }
                    (CONNECTIONS, "ssh.trust") => {
                        if self.stale.get() {
                            (409, json!({"code":"CONNECTIONS_TARGET_CHANGED"}))
                        } else {
                            for hop in input["hops"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .filter(|h| h["remember"] == true)
                            {
                                self.commits.borrow_mut().push(hop.clone());
                                self.routes
                                    .borrow_mut()
                                    .get_mut(hop["id"].as_str().unwrap())
                                    .unwrap()["pin"] = hop["expected"].clone();
                            }
                            (200, json!({}))
                        }
                    }
                    (CREDENTIALS, "resolve") => (
                        200,
                        json!({"type":"password","username":"fixture-user","password":SECRET,"updatedAt":99}),
                    ),
                    (CREDENTIALS, "get") if self.metadata_missing.get() => (404, Value::Null),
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

    fn create(&self, mut value: Value) -> String {
        let id = self.uuid().unwrap();
        value["id"] = json!(id);
        value["revision"] = json!(1);
        self.routes.borrow_mut().insert(id.clone(), value);
        id
    }
    fn last(&self) -> Value {
        self.attempts.borrow().last().unwrap().clone()
    }
}

#[test]
fn host_trust_and_transport_cleanup() {
    let f = Fixture::default();
    let id = f.create(conn("server.test"));
    let ask = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
    assert_eq!(ask.0, 200);
    assert_eq!(ask.1["kind"], "confirmation");
    assert_eq!(ask.1["code"], "CONNECTIONS_TARGET_HOST_KEY_CONFIRM");
    assert!(ask.1.get("privateDetail").is_none());
    let (_, saved) = rpc(
        &f,
        "session.open",
        json!({"connectionId":id,"hostKeyFingerprint":pin('A')}),
    )
    .unwrap();
    assert!(saved["sessionId"].is_string());
    assert_eq!(saved["origin"]["fingerprint"], pin('A'));
    assert_eq!(saved["origin"]["binding"].as_str().unwrap().len(), 64);
    assert!(saved.get("credentialUpdatedAt").is_none());
    assert_eq!(
        rpc(&f, "session.open", json!({"connectionId":id}))
            .unwrap()
            .0,
        200
    );
    assert_eq!(f.closed.borrow().len(), 0);
    f.metadata_missing.set(true);
    assert_eq!(
        rpc(&f, "session.open", json!({"connectionId":id}))
            .unwrap()
            .1["code"],
        "CONNECTIONS_CREDENTIAL_CHANGED"
    );
    assert_eq!(f.closed.borrow().len(), 1);
    f.metadata_missing.set(false);
    f.rotated.set(true);
    let (_, changed) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
    assert_eq!(changed["code"], "CONNECTIONS_TARGET_HOST_KEY_CHANGED");
    assert_eq!(changed["previousFingerprint"], pin('A'));
    assert_eq!(changed["fingerprint"], pin('C'));
}

#[test]
fn dial_waits_for_the_same_job_and_releases_malformed_replies() {
    let f = Fixture::default();
    let id = f.create(conn("server.test"));
    f.waiting.set(2);
    let (_, result) = rpc(
        &f,
        "session.open",
        json!({"connectionId":id,"hostKeyFingerprint":pin('A')}),
    )
    .unwrap();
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
    assert_eq!(
        f.service.borrow().dials.sessions[result["sessionId"].as_str().unwrap()].handle,
        "transport-1"
    );
    assert_eq!(f.attempts.borrow().len(), 1);
    assert_eq!(f.polls.get(), 3);
    assert_eq!(f.closed_jobs.get(), 1);
    assert!(f.closed.borrow().is_empty());
    f.malformed_poll.set(true);
    let (status, problem) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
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
            "session.open",
            json!({"connectionId":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{jump:pin('B')}}),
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
    let (_, problem) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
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
    let (status, issue) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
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
    let initial = json!({"connectionId":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')}});
    let (status, result) = rpc(&f, "session.open", initial.clone()).unwrap();
    assert_eq!(status, 200);
    assert_eq!(result["allowDirectTransfer"], false);
    let mut request = json!({"connectionId":id,"expectedOrigin":result["origin"],"expectedRoute":result["routeIdentity"],"jumpHostFingerprints":{&jump:pin('B')}});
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
        let (status, problem) = rpc(&f, "session.open", wrong.clone()).unwrap();
        assert_eq!(status, 409);
        assert_eq!(problem["code"], code);
        if matches!(field, "host" | "port") {
            wrong["expectedOrigin"]["manual"] = json!(true);
            assert_eq!(rpc(&f, "session.open", wrong).unwrap().1["code"], code);
        }
    }
    let mut rerouted = request.clone();
    rerouted["expectedRoute"] = json!("a".repeat(64));
    assert_eq!(
        rpc(&f, "session.open", rerouted).unwrap().1["code"],
        "CONNECTIONS_TARGET_CHANGED"
    );
    for changed in [&f.rename_during_dial, &f.update_during_dial] {
        changed.set(true);
        assert_eq!(
            rpc(&f, "session.open", request.clone()).unwrap().1["code"],
            "CONNECTIONS_CREDENTIAL_CHANGED"
        );
        changed.set(false);
    }
    let mut files = request.clone();
    files.as_object_mut().unwrap().remove("expectedRoute");
    files["expectedOrigin"]["binding"] = json!("b".repeat(64));
    assert_eq!(
        rpc(&f, "session.open", files).unwrap().1["code"],
        "CONNECTIONS_TARGET_CHANGED"
    );
    assert_eq!(f.attempts.borrow().len(), attempts);
    let (status, again) = rpc(&f, "session.open", request.clone()).unwrap();
    assert_eq!(status, 200);
    assert_eq!(again["origin"], result["origin"]);
    assert_eq!(again["serverIdentity"], result["serverIdentity"]);
    let mut manual = request;
    manual["expectedOrigin"]["manual"] = json!(true);
    manual["expectedOrigin"]["binding"] = json!("a".repeat(64));
    manual.as_object_mut().unwrap().remove("expectedRoute");
    assert_eq!(rpc(&f, "session.open", manual).unwrap().0, 200);
}

#[test]
fn dial_attaches_the_requested_terminal_only_to_the_target() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"kind":"jump","connectionIds":[jump]});
    let id = f.create(target);
    let terminal = json!({"term":"xterm-256color","cols":80,"rows":25});
    let mut request = json!({"connectionId":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')},"terminal":terminal});
    for field in ["terminal", "expectedOrigin", "expectedRoute"] {
        let mut invalid = request.clone();
        invalid[field] = Value::Null;
        assert_eq!(rpc(&f, "session.open", invalid), Err(BAD));
    }
    for (field, bad) in [
        ("term", json!("line\nfeed")),
        ("rows", json!(0)),
        ("cols", json!(4097)),
        ("extra", json!(true)),
    ] {
        let mut invalid = request.clone();
        invalid["terminal"][field] = bad;
        assert_eq!(rpc(&f, "session.open", invalid), Err(BAD));
    }
    assert!(f.attempts.borrow().is_empty());
    let (_, reply) = rpc(&f, "session.open", request.clone()).unwrap();
    assert_eq!(
        f.service.borrow().dials.sessions[reply["sessionId"].as_str().unwrap()].shells
            [reply["shell"].as_str().unwrap()],
        "pty-handle"
    );
    assert_eq!(
        f.service.borrow().dials.sessions[reply["sessionId"].as_str().unwrap()].handle,
        "transport-2"
    );
    assert!(f.attempts.borrow()[0].get("terminal").is_none());
    assert_eq!(f.last()["terminal"], terminal);
    assert!(f.last().get("updatedAt").is_none());

    f.omit_shell.set(true);
    let (status, problem) = rpc(&f, "session.open", request.clone()).unwrap();
    assert_eq!(status, 409);
    assert_eq!(problem["code"], "SSH_CHANNEL_FAILED");
    assert_eq!(*f.closed.borrow(), ["transport-4"]);
    request.as_object_mut().unwrap().remove("terminal");
    let (status, reply) = rpc(&f, "session.open", request).unwrap();
    assert_eq!(status, 200);
    assert!(reply.get("shell").is_none());
    assert!(f.last().get("terminal").is_none());
}

#[test]
fn credential_edits_during_first_dial_and_reconnect_close_the_new_transport() {
    let origin = {
        let f = Fixture::default();
        let id = f.create(conn("server.test"));
        rpc(
            &f,
            "session.open",
            json!({"connectionId":id,"hostKeyFingerprint":pin('A')}),
        )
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
            let mut request = json!({"connectionId":id,"hostKeyFingerprint":pin('A'),"terminal":{"term":"xterm","cols":80,"rows":25}});
            if let Some(manual) = manual {
                request["expectedOrigin"] = origin.clone();
                request["expectedOrigin"]["manual"] = json!(manual);
            }
            let (status, problem) = rpc(&f, "session.open", request).unwrap();
            assert_eq!(status, 409);
            assert_eq!(problem["code"], "CONNECTIONS_CREDENTIAL_CHANGED");
            assert_eq!(*f.closed.borrow(), ["transport-1"]);
            assert_eq!(f.closed_jobs.get(), 1);
            assert!(f.commits.borrow().is_empty());
        }
    }
}

#[test]
fn first_dial_rejects_superseded_connection_before_any_ssh_attempt() {
    let f = Fixture::default();
    let id = f.create(conn("one.test"));

    let request = json!({"connectionId":id,"expectedUpdatedAt":0});
    let (status, problem) = rpc(&f, "session.open", request).unwrap();
    assert_eq!(status, 409);
    assert_eq!(problem["code"], "CONNECTIONS_TARGET_CHANGED");
    assert!(f.attempts.borrow().is_empty());
    for bad in [json!(-1), json!(true), Value::Null] {
        assert_eq!(
            rpc(
                &f,
                "session.open",
                json!({"connectionId":id,"expectedUpdatedAt":bad})
            ),
            Err(BAD)
        );
    }
    assert!(f.attempts.borrow().is_empty());
    let fresh = json!({"connectionId":id,"expectedUpdatedAt":1,"hostKeyFingerprint":pin('A')});
    assert_eq!(rpc(&f, "session.open", fresh).unwrap().0, 200);
    assert_eq!(f.attempts.borrow().len(), 1);
}

fn begin(f: &Fixture, id: &str) -> Value {
    let turn = dispatch(
        f,
        "rpc.handle",
        json!({"method":"session.open","input":{"connectionId":id,"hostKeyFingerprint":pin('A')}}),
    )
    .unwrap();
    assert!(turn["wait"].as_str().is_some_and(valid_id));
    assert_eq!(turn, json!({"wait":turn["wait"]}));
    turn
}

#[test]
fn changed_route_closes_the_late_transport() {
    let f = Fixture::default();
    let id = f.create(conn("a.test"));
    let waiting = begin(&f, &id);
    f.stale.set(true);
    let result = drive(&f, waiting).unwrap();
    assert_eq!(result["body"]["code"], TARGET_CHANGED);
    assert!(f.commits.borrow().is_empty());
    assert_eq!(*f.closed.borrow(), ["transport-1"]);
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
            "method":"session.open","input":{"connectionId":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')}}
        })).unwrap();
        let ticket = &pending["wait"];
        let next = dispatch(&f, "request.resume", json!({"id":ticket})).unwrap();
        assert_eq!(next, pending);
        assert_eq!(f.closed_jobs.get(), 1);
        assert_eq!(f.attempts.borrow().len(), 2);
        assert!(!f.service.borrow().dials.idle());
        if stop {
            dispatch(&f, "plugin.stop", json!({})).unwrap();
        }
        for _ in 0..2 {
            dispatch(&f, "request.resume", json!({"id":ticket,"cancel":true})).unwrap();
        }
        assert!(f.service.borrow().dials.idle());
        assert_eq!(f.closed_jobs.get(), 2);
        assert_eq!(*f.closed.borrow(), ["transport-1"]);
        assert_eq!(
            dispatch(&f, "request.resume", json!({"id":ticket})),
            Err(FAILED)
        );
        assert!(f.commits.borrow().is_empty());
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
            json!({"method":"session.open","input":{"connectionId":first}})
        ),
        Err(Problem(503, "CONNECTIONS_OPERATION_FAILED"))
    );
    assert_eq!(f.attempts.borrow().len(), 32);
    f.create(conn("third.test"));
    let second_result = drive(&f, turns.remove(1)).unwrap();
    assert_eq!(second_result["body"]["connectionId"], second);
    assert_eq!(
        f.service.borrow().dials.sessions[second_result["body"]["sessionId"].as_str().unwrap()]
            .handle,
        "transport-2"
    );
    let first_result = drive(&f, turns.remove(0)).unwrap();
    assert_eq!(first_result["body"]["connectionId"], first);
    assert_eq!(
        f.service.borrow().dials.sessions[first_result["body"]["sessionId"].as_str().unwrap()]
            .handle,
        "transport-1"
    );
    dispatch(&f, "plugin.stop", json!({})).unwrap();
    assert!(f.service.borrow().dials.idle());
    assert_eq!(f.closed_jobs.get(), 32);
    assert_eq!(f.closed.borrow().len(), 2);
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
        let (status, body) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
        assert_eq!(status, 409);
        assert_eq!(body["source"], source);
        assert_eq!(body["reason"], reason);
        assert_eq!(body["code"], code);
        assert!(body.get("detail").is_none());
    }
}

#[test]
fn trust_is_only_saved_after_success_and_for_the_requested_hop() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"connectionIds":[jump]});
    let id = f.create(target);
    let mut input = json!({"connectionId":id,"jumpHostFingerprints":{&jump:pin('B')},"rememberJumpHosts":[jump],"rememberTarget":false});
    assert_eq!(
        rpc(&f, "session.open", input.clone()).unwrap().1["code"],
        "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
    );
    assert!(f.commits.borrow().is_empty());
    input["hostKeyFingerprint"] = json!(pin('A'));
    assert_eq!(rpc(&f, "session.open", input).unwrap().0, 200);
    assert_eq!(f.commits.borrow().len(), 1);
    assert_eq!(f.commits.borrow()[0]["id"], jump);
}

#[test]
fn proxy_uses_resolved_credential_and_reports_the_failed_endpoint() {
    let f = Fixture::default();
    let mut target = conn("server.test");
    target["proxy"] =
        json!({"protocol":"http-connect","host":"proxy.test","port":1080,"credentialId":LOGIN});
    let id = f.create(target);
    f.ssh_error.set(Some("SSH_CONNECTION_REFUSED"));
    let (_, issue) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
    assert_eq!(issue["code"], "CONNECTIONS_PROXY_FAILED");
    assert_eq!(issue["stage"], "proxy");
    assert_eq!(f.last()["proxy"]["password"], SECRET);
    assert_eq!(f.last()["proxy"]["type"], "http-connect");
}

#[test]
fn identity_tracks_credential_and_jump_changes_but_ignores_labels() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"connectionIds":[jump]});
    let id = f.create(target);
    let dial = || {
        rpc(
            &f,
            "session.open",
            json!({"connectionId":id,"hostKeyFingerprint":pin('A'),"jumpHostFingerprints":{&jump:pin('B')}}),
        )
        .unwrap()
        .1
    };
    let first = dial();
    f.routes.borrow_mut().get_mut(&id).unwrap()["name"] = json!("new label");
    let renamed = dial();
    for key in ["origin", "routeIdentity", "serverIdentity"] {
        assert_eq!(first[key], renamed[key]);
    }
    let mut req = json!({"connectionId":id,"expectedOrigin":first["origin"],"expectedRoute":first["routeIdentity"]});
    req["expectedOrigin"]["manual"] = json!(false);
    let attempts = f.attempts.borrow().len();
    f.routes.borrow_mut().get_mut(&id).unwrap()["credentialId"] = json!(jump);
    assert_eq!(
        rpc(&f, "session.open", req.clone()).unwrap().1["code"],
        CREDENTIAL_CHANGED
    );
    f.routes.borrow_mut().get_mut(&jump).unwrap()["host"] = json!("moved.test");
    assert_eq!(
        rpc(&f, "session.open", req).unwrap().1["code"],
        TARGET_CHANGED
    );
    assert_eq!(f.attempts.borrow().len(), attempts);
}

#[test]
fn one_use_confirm_and_test_release_transports() {
    let f = Fixture::default();
    let id = f.create(conn("server.test"));
    let (_, ask) = rpc(
        &f,
        "connection.test",
        json!({"connectionId":id,"expectedUpdatedAt":1}),
    )
    .unwrap();
    let input = json!({"challengeId":ask["challengeId"],"decision":"once"});
    let (_, tested) = rpc(&f, "session.confirm", input.clone()).unwrap();
    assert_eq!(tested["kind"], "tested");
    assert!(tested.get("sessionId").is_none());
    assert_eq!(
        rpc(&f, "session.confirm", input),
        Err(nexus_plugin::NOT_FOUND)
    );
    assert_eq!(*f.closed.borrow(), ["transport-2"]);
    assert!(f.commits.borrow().is_empty());
    let (_, ask) = rpc(&f, "session.open", json!({"connectionId":id})).unwrap();
    let (_, ready) = rpc(
        &f,
        "session.confirm",
        json!({"challengeId":ask["challengeId"],"decision":"remember"}),
    )
    .unwrap();
    assert_eq!(ready["kind"], "ready");
    assert!(ready.get("handle").is_none());
    assert_eq!(f.commits.borrow().len(), 1);
    for _ in 0..2 {
        rpc(&f, "session.close", json!({"sessionId":ready["sessionId"]})).unwrap();
    }
    assert_eq!(*f.closed.borrow(), ["transport-2", "transport-4"]);
}

#[test]
fn rpc_confirm_revalidates_each_hop_without_retaining_a_live_jump() {
    let f = Fixture::default();
    let jump = f.create(conn("jump.test"));
    let mut target = conn("server.test");
    target["route"] = json!({"connectionIds":[jump]});
    let id = f.create(target);
    let args = json!({"connectionId":id,"expectedUpdatedAt":1});
    let (_, first) = rpc(&f, "session.open", args.clone()).unwrap();
    assert_eq!(first["stage"], "jump");
    let (_, second) = rpc(
        &f,
        "session.confirm",
        json!({"decision":"remember","challengeId":first["challengeId"]}),
    )
    .unwrap();
    assert_eq!(second["stage"], "target");
    assert!(f.commits.borrow().is_empty());
    assert_eq!(*f.closed.borrow(), ["transport-2"]);
    let (_, ready) = rpc(
        &f,
        "session.confirm",
        json!({"decision":"once","challengeId":second["challengeId"]}),
    )
    .unwrap();
    assert_eq!(ready["kind"], "ready");
    assert_eq!(f.commits.borrow().len(), 1);
    assert_eq!(f.commits.borrow()[0]["id"], jump);
    rpc(&f, "session.close", json!({"sessionId":ready["sessionId"]})).unwrap();
    let (_, ask) = rpc(&f, "session.open", args).unwrap();
    f.update_during_dial.set(true);
    let (_, problem) = rpc(
        &f,
        "session.confirm",
        json!({"decision":"remember","challengeId":ask["challengeId"]}),
    )
    .unwrap();
    assert_eq!(problem["code"], CREDENTIAL_CHANGED);
    assert_eq!(f.commits.borrow().len(), 1);
}

impl Context for Fixture {
    fn sdk(&self) -> &dyn Host {
        self
    }
    fn ssh(&self, method: &str, args: Value) -> Response {
        let input = &args;
        if let Some((name, issued)) = self.cancel_at.get() {
            if method == name && self.attempts.borrow().len() == issued {
                self.cancelled.set(true)
            }
        }
        Ok(match method {
            "ssh.close" => {
                self.closed
                    .borrow_mut()
                    .push(input["handle"].as_str().unwrap().to_owned());
                (200, Value::Null)
            }
            "ssh.connect" => {
                self.attempts.borrow_mut().push(input.clone());
                (
                    202,
                    json!({"job":format!("job-{}",self.attempts.borrow().len())}),
                )
            }
            "ssh.connect.close" => {
                let job = self.job(input);
                assert!(self.released_jobs.borrow_mut().insert(job));
                self.closed_jobs.set(self.closed_jobs.get() + 1);
                (200, json!({}))
            }
            "ssh.connect.poll" => {
                let job = self.job(input);
                self.polls.set(self.polls.get() + 1);
                if self.malformed_poll.get() {
                    return Ok((202, json!({"job":"unrelated"})));
                }
                if self.waiting.get() > 0
                    && (self.cancel_at.get().is_none() || self.cancelled.get())
                {
                    self.waiting.set(self.waiting.get() - 1);
                    return Ok((202, input.clone()));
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
            _ => panic!("unexpected protocol operation {method}"),
        })
    }
}
