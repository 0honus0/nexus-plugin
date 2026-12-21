//! Exercise the browser DTOs through the same callbacks the native loader supplies.
//! Files and handles live in this fixture only.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use runtime::State;
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, VecDeque},
    io::{Cursor, Read},
};

const CONNECTION: &str = "c08b50d8-0896-443d-bad3-d54540bf4dbd";
const PIN: &str = "SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BINDING: &str = "4a994142308fbbef1d2d32fd68fe56b708d49586763b1fde38e2aacaf15e5fae";
const CREDENTIAL: &str = "528d8b3f-5e61-4c4a-939a-ea7241085195";
type PendingWrites = BTreeMap<String, (String, u64, Vec<u8>)>;
#[derive(Default)]
pub(crate) struct Fixture {
    bodies: RefCell<BTreeMap<String, Vec<u8>>>,
    pub(crate) output: RefCell<Vec<u8>>,
    pub(crate) input: RefCell<Vec<u8>>,
    terminal_dials: Cell<u32>,
    seq: Cell<u32>,
    pub(crate) files: RefCell<BTreeMap<String, Option<Vec<u8>>>>,
    pub(crate) chunks: RefCell<VecDeque<Vec<u8>>>,
    closed: Cell<u32>,
    fail_close: Cell<bool>,
    canceled: Cell<bool>,
    stopping: Cell<bool>,
    cancel_on_write: Cell<bool>,
    cancel_on_read: Cell<bool>,
    dial_mode: Cell<&'static str>,
    stage_closes: Cell<u32>,
    candidate: Cell<Option<&'static str>>,
    stat_revision: Cell<u32>,
    stage_close_failures: Cell<u8>,
    links: RefCell<BTreeMap<String, String>>,
    archive_mode: Cell<&'static str>,
    archive_closes: Cell<u32>,
    archive_items: Cell<usize>,
    archive_batches: Cell<u32>,
    direct_mode: Cell<&'static str>,
    direct_job: RefCell<Option<Value>>,
    polls: Cell<u32>,
    relay_writes: Cell<u32>,
    writes: RefCell<PendingWrites>,
    rename_issue: Cell<Option<&'static str>>,
    renames: Cell<u32>,
    lose_rename_reply: Cell<bool>,
    lose_stage_mkdir_reply: Cell<bool>,
    pub(crate) page_size: Cell<usize>,
    listings: RefCell<BTreeMap<String, Vec<Value>>>,
    lose_listing: Cell<bool>,
}
impl Fixture {
    pub(crate) fn body(&self, req: &mut Request, bytes: &[u8]) {
        if !bytes.is_empty() {
            req.upload = self.uuid().unwrap();
            self.bodies
                .borrow_mut()
                .insert(req.upload.clone(), bytes.to_vec());
        }
    }

    pub(crate) fn binary_rpc(&self, host: &dyn Host, frame: &[u8]) -> Result<Vec<u8>, Problem> {
        let n = u32::from_le_bytes(frame[..4].try_into().unwrap()) as usize;
        let request: Value = serde_json::from_slice(&frame[4..4 + n]).unwrap();
        let forward = request["forward"] == true;
        if request["upload"] == "interrupt" {
            self.canceled.set(true);
            return Err(SIZE_MISMATCH);
        }
        let mut data = frame[4 + n..].to_vec();
        if let Some(id) = request["upload"].as_str() {
            if let Some(bytes) = self.bodies.borrow_mut().remove(id) {
                data.extend(bytes);
            }
            for b in self.chunks.take() {
                data.extend(b);
            }
        }
        self.input.replace(data);
        self.output.take();
        let result = host.invoke(c"plugin.call", request)?;
        let meta = serde_json::to_vec(&result).unwrap();
        let mut out = (meta.len() as u32).to_le_bytes().to_vec();
        out.extend(meta);
        if !forward {
            out.extend(self.output.take());
        }
        Ok(out)
    }
}
impl Host for Fixture {
    fn binary(&self, m: &std::ffi::CStr, v: &[u8]) -> Result<Vec<u8>, Problem> {
        match m.to_bytes() {
            b"stream.push" => {
                self.output.replace(v.to_vec());
                Ok(vec![])
            }
            b"stream.pull" => {
                if let Some(bytes) = self
                    .bodies
                    .borrow_mut()
                    .remove(std::str::from_utf8(v).unwrap())
                {
                    let mut out = vec![1];
                    out.extend(bytes);
                    return Ok(out);
                }
                let mut list = self.chunks.borrow_mut();
                let Some(chunk) = list.pop_front() else {
                    self.canceled.set(true);
                    return Err(INTERNAL);
                };
                let mut out = vec![u8::from(list.is_empty() && v != b"interrupt")];
                out.extend(chunk);
                Ok(out)
            }
            b"plugin.stream" => self.binary_rpc(self, v),
            _ => panic!("{m:?}"),
        }
    }
    fn uuid(&self) -> Result<String, Problem> {
        self.seq.set(self.seq.get() + 1);
        Ok(format!("c08b50d8-0896-443d-bad3-{:012}", self.seq.get()))
    }
    fn invoke(&self, m: &std::ffi::CStr, v: Value) -> ResultValue {
        match m.to_bytes() {
            b"storage.get" => return Ok(json!({"value":null})),
            b"storage.set" => return Ok(json!({})),
            b"request.cancelled" => return Ok(json!({"cancelled":self.canceled.get()})),
            b"plugin.call"
                if (self.canceled.get() || self.stopping.get())
                    && !text(&v["method"])?.ends_with(".close") =>
            {
                return Err(INTERNAL)
            }
            b"plugin.call" => (),
            _ => panic!("unexpected callback"),
        }
        let args = &v["input"];
        let method = text(&v["method"])?;
        let path = args["path"].as_str().unwrap_or_default();
        let key = format!("{}{path}", args["sessionId"].as_str().unwrap_or_default());
        let mut files = self.files.borrow_mut();
        let missing = || reply(404, json!({"code":"SSH_FILE_NOT_FOUND"}));
        let mut out = match method {
            "session.open" if !args["expectedOrigin"].is_null() => {
                assert_eq!(args["connectionId"], CONNECTION);
                assert!(args.get("hostKeyFingerprint").is_none());
                assert_eq!(
                    args["expectedOrigin"],
                    json!({"host":"example","port":22,"fingerprint":PIN,"binding":BINDING,"manual":false})
                );
                let mode = self.dial_mode.get();
                if matches!(mode, "port" | "rotated" | "route" | "other-login") {
                    return Ok(reply(409, json!({"code":"CONNECTIONS_TARGET_CHANGED"})));
                }
                self.terminal_dials.set(self.terminal_dials.get() + 1);
                if mode == "dispatched" {
                    return Ok(reply(409, json!({"code":"CONNECTIONS_TARGET_CHANGED"})));
                }
                if mode == "changed-key" {
                    return Ok(reply(
                        409,
                        json!({"code":"CONNECTIONS_TARGET_HOST_KEY_CHANGED","fingerprint":PIN}),
                    ));
                }
                json!({"sessionId":"priv","connectionId":args["connectionId"],"name":"renamed","serverIdentity":"b".repeat(64),"allowDirectTransfer":true,
                    "origin":{"host":"example","fingerprint":PIN,"port":if mode=="late-target"{23}else{22},
                    "binding":if mode=="late-login"{"b".repeat(64)}else{BINDING.to_owned()}}})
            }
            "session.open" if self.dial_mode.get() == "stale-profile" => {
                assert_eq!(args["expectedUpdatedAt"], 1234);
                return Ok(reply(409, json!({"code":"CONNECTIONS_TARGET_CHANGED"})));
            }
            "session.open" if args["hostKeyFingerprint"] != PIN => {
                return Ok(reply(
                    409,
                    json!({"code":"CONNECTIONS_TARGET_HOST_KEY_CONFIRM","fingerprint":PIN}),
                ))
            }
            "session.open" => {
                let mode = self.dial_mode.get();
                match mode {
                    "late" => self.canceled.set(true),
                    "missing" => return Ok(reply(404, json!({"code":"CONNECTIONS_NOT_FOUND"}))),
                    "credential" => {
                        return Ok(reply(
                            409,
                            json!({"code":"CONNECTIONS_CREDENTIAL_REQUIRED"}),
                        ))
                    }
                    _ => (),
                };
                let mut result = json!({"sessionId":"priv","connectionId":args["connectionId"],"name":"server",
                    "serverIdentity":if mode=="jump" {"c".repeat(64)}else{"b".repeat(64)},
                    "allowDirectTransfer":mode!="jump",
                    "origin":{"host":"example","fingerprint":PIN,"port":22,"binding":BINDING,
                              "extra":"hidden","credentialId":CREDENTIAL}});
                match mode {
                    "invalid" => result["serverIdentity"] = json!("bad"),
                    "no-direct-flag" => result["allowDirectTransfer"] = Value::Null,
                    "bad-origin" => result["origin"]["binding"] = json!("bad"),
                    "wrong-connection" => result["connectionId"] = json!("other"),
                    "extra" => result["route"] = json!({"new":"ignored"}),
                    _ => (),
                }
                result
            }
            "session.close" => {
                self.closed.set(self.closed.get() + 1);
                if self.fail_close.replace(false) {
                    return Err(INTERNAL);
                }
                json!({})
            }
            "session.state" => json!({"state":"connected"}),
            "file.stage.path" => {
                assert!(matches!(args["kind"].as_str(), Some("upload" | "copy")));
                if let Some(path) = self.candidate.get() {
                    json!({"path":path})
                } else {
                    json!({"path":join(path, &format!("candidate-{}-{}", text(&args["kind"])?, self.uuid()?))})
                }
            }
            "file.realpath" => json!({"path":path}),
            "archive.start" | "archive.append" => {
                assert!(v.to_string().len() < 1 << 20);
                if method == "archive.start" {
                    assert_eq!(args["operation"], "create");
                    if self.archive_mode.get() == "missing" {
                        return Ok(reply(400, json!({"code":"SSH_TOOLS_ARCHIVE_TOOL_MISSING"})));
                    }
                } else {
                    assert_eq!(args["operationId"], "zip-task");
                    assert!(args.get("password").is_none());
                }
                self.archive_items
                    .set(self.archive_items.get() + args["paths"].as_array().unwrap().len());
                self.archive_batches.set(self.archive_batches.get() + 1);
                json!({"operationId":"zip-task"})
            }
            "operation.poll"
                if self
                    .writes
                    .borrow()
                    .contains_key(text(&args["operationId"])?) =>
            {
                let (key, offset, bytes) = self
                    .writes
                    .borrow_mut()
                    .remove(text(&args["operationId"])?)
                    .unwrap();
                let file = files.get_mut(&key).unwrap().as_mut().unwrap();
                let end = offset as usize + bytes.len();
                file.resize(end.max(file.len()), 0);
                file[offset as usize..end].copy_from_slice(&bytes);
                {
                    use sha2::{Digest, Sha256};
                    json!({"written":bytes.len(),"digest":format!("{:x}",Sha256::digest(&bytes))})
                }
            }
            "operation.poll" if args["operationId"] == "zip-task" => {
                self.polls.set(self.polls.get() + 1);
                json!({"state":if self.polls.get()==1{"running"}else{"completed"},"bytes":11,"completedItems":1,"currentFile":"/dst/b.zip"})
            }
            "operation.close" if args["operationId"] == "zip-task" => {
                assert_eq!(args, &json!({"operationId":"zip-task","sessionId":"priv"}));
                self.archive_closes.set(self.archive_closes.get() + 1);
                match self.archive_mode.get() {
                    "pending" => json!({"state":"pending"}),
                    "partial" => json!({"state":"partial","completedItems":1}),
                    "unknown" => json!({"state":"unknown"}),
                    "finished" => json!({"state":"completed"}),
                    _ => json!({"state":"closed","completedItems":0}),
                }
            }
            "transfer.start" => {
                assert_eq!(args["sessionId"], "priv");
                assert_eq!(
                    args["targetSessionId"],
                    if args["method"] == "local" {
                        "priv"
                    } else {
                        "other"
                    }
                );
                assert_eq!(args.as_object().unwrap().len(), 5);
                assert!(filename(text(&args["destination"])?).starts_with("candidate-copy-"));
                assert_ne!(args["method"], "sftp");
                if self.direct_mode.get().is_empty() {
                    return Ok(reply(200, json!({"state":"unavailable"})));
                }
                assert!(self.direct_job.borrow().is_none());
                self.direct_job.replace(Some(args.clone()));
                self.polls.set(0);
                return Ok(reply(
                    202,
                    json!({"state":"running","operationId":"operation"}),
                ));
            }
            "operation.poll" | "operation.close" => {
                assert_eq!(args["operationId"], "operation");
                let op = self.direct_job.borrow().clone().unwrap();
                let method = if op["method"] == "auto" {
                    "rsync"
                } else {
                    text(&op["method"])?
                };
                let stage = format!(
                    "{}{}",
                    text(&op["targetSessionId"])?,
                    text(&op["destination"])?
                );
                let from = format!("priv{}", op["path"].as_str().unwrap());
                if method == "sftp" {
                    panic!("unexpected direct transport")
                }
                if v["method"] == "operation.close" {
                    self.direct_job.take();
                    if self.direct_mode.get() == "lost-handoff" {
                        return Err(INTERNAL);
                    }
                    if self.direct_mode.get() == "late" {
                        files.insert(stage.clone(), Some(vec![1]));
                    }
                    json!({"state":if files.contains_key(&stage){"copied"}else{"closed"}})
                } else {
                    self.polls.set(self.polls.get() + 1);
                    if self.direct_mode.get() == "unavailable" {
                        json!({"state":"unavailable"})
                    } else if self.direct_mode.get() == "lost-ssh-reply" {
                        return Ok(reply(503, json!({"code":"PLUGIN_DEPENDENCY_NOT_RUNNING"})));
                    } else if self.direct_mode.get() == "unknown" {
                        return Ok(reply(409, json!({"code":"OPERATION_OUTCOME_UNKNOWN"})));
                    } else if self.polls.get() == 1 {
                        json!({"state":"running","method":method,"bytes":3})
                    } else {
                        let mut bytes = files[&from].clone().unwrap();
                        if self.direct_mode.get() == "short" {
                            bytes.pop();
                        }
                        if self.direct_mode.get() == "changed" {
                            files.insert(from, Some(vec![1]));
                        }
                        let len = bytes.len();
                        files.insert(stage, Some(bytes));
                        json!({"state":"copied","method":method,"bytes":len})
                    }
                }
            }
            "file.list.close" => {
                self.listings.borrow_mut().remove(text(&args["cursor"])?);
                json!({})
            }
            "file.list" => {
                let id = text(&args["cursor"])?;
                let offset = args["offset"].as_u64().unwrap() as usize;
                let entries: Vec<_> = if offset == 0 {
                    files
                        .keys()
                        .filter(|p| parent(p) == key)
                        .map(|p| json!({"name":filename(p)}))
                        .collect()
                } else {
                    self.listings.borrow_mut().remove(id).unwrap()
                };
                let count = if self.page_size.get() == 0 {
                    entries.len()
                } else {
                    self.page_size.get()
                };
                let end = (offset + count).min(entries.len());
                let page = json!({"path":path,"entries":entries[offset..end],"truncated":end<entries.len()});
                if end < entries.len() {
                    self.listings.borrow_mut().insert(id.into(), entries);
                }
                if self.lose_listing.replace(false) {
                    return Err(INTERNAL);
                }
                page
            }
            "file.symlink" => {
                self.links
                    .borrow_mut()
                    .insert(key, text(&args["target"])?.to_owned());
                json!({})
            }
            "file.readlink" => json!({"target":self.links.borrow()[&key]}),
            "file.stat" if self.links.borrow().contains_key(&key) => {
                json!({"path":path,"kind":"link","size":self.links.borrow()[&key].len(),"mode":511})
            }
            "file.stat" => match files.get(&key) {
                None => return Ok(missing()),
                Some(None) => json!({"kind":"directory","path":path,"mode":493}),
                Some(Some(file)) => json!({"kind":"file","path":path,"size":file.len(),"mode":420}),
            },
            "file.read.close" => json!({}),
            "file.read" => {
                if self.cancel_on_read.replace(false) {
                    self.canceled.set(true);
                }
                let file = files[&key].as_ref().unwrap();
                let off = args["offset"].as_u64().unwrap() as usize;
                let n = args["length"].as_u64().unwrap() as usize;
                let bytes = &file[off..(off + n).min(file.len())];
                self.output.replace(bytes.to_vec());
                json!({"length":bytes.len()})
            }
            "file.stage.write" => {
                let ticket = self.uuid()?;
                let bytes = self.input.take();
                self.writes.borrow_mut().insert(
                    ticket.clone(),
                    (key, args["offset"].as_u64().unwrap(), bytes),
                );
                json!({"operationId":ticket,"kind":"pending"})
            }
            "file.write" => {
                self.relay_writes.set(self.relay_writes.get() + 1);
                let bytes = self.input.take();
                if args["exclusive"] == true {
                    if filename(path).starts_with("candidate-copy-")
                        || filename(path).starts_with("candidate-upload-")
                    {
                        assert_eq!(args["stage"], true);
                    }
                    assert!(!files.contains_key(&key))
                } else if !files.contains_key(&key) {
                    return Ok(missing());
                }
                let file = files
                    .entry(key)
                    .or_insert_with(|| Some(vec![]))
                    .as_mut()
                    .unwrap();
                if args["offset"] != file.len() {
                    return Ok(reply(409, json!({"code":"SSH_TRANSFER_SIZE_MISMATCH"})));
                }
                file.extend(&bytes);
                if self.cancel_on_write.replace(false) {
                    self.canceled.set(true);
                    return Err(INTERNAL);
                }
                json!({"written":bytes.len()})
            }
            "file.mkdir" => {
                files.insert(key, None);
                if args["stage"] == true && self.lose_stage_mkdir_reply.replace(false) {
                    return Ok(reply(503, json!({"code":"PLUGIN_DEPENDENCY_NOT_RUNNING"})));
                }
                json!({})
            }
            "file.rename" => {
                self.renames.set(self.renames.get() + 1);
                if let Some(code) = self.rename_issue.take() {
                    return Ok(reply(501, json!({"code":code})));
                }
                let to = format!(
                    "{}{}",
                    text(&args["sessionId"])?,
                    text(&args["destination"])?
                );
                if args["overwrite"] != true {
                    assert!(!files.contains_key(&to));
                }
                let link = self.links.borrow_mut().remove(&key);
                if let Some(link) = link {
                    self.links.borrow_mut().insert(to, link);
                } else {
                    let file = files.remove(&key).unwrap();
                    if file.is_none() {
                        let children: Vec<_> = files
                            .keys()
                            .filter(|p| p.starts_with(&format!("{key}/")))
                            .cloned()
                            .collect();
                        for path in children {
                            let moved = files.remove(&path).unwrap();
                            files.insert(format!("{to}{}", &path[key.len()..]), moved);
                        }
                    }
                    files.insert(to, file);
                }
                if self.lose_rename_reply.replace(false) {
                    return Ok(reply(503, json!({"code":"PLUGIN_DEPENDENCY_NOT_RUNNING"})));
                }
                json!({})
            }
            "file.remove" | "file.stage.close" => {
                if method == "file.stage.close" {
                    self.writes.borrow_mut().retain(|_, (p, _, _)| p != &key);
                    self.stage_closes.set(self.stage_closes.get() + 1);
                    assert_eq!(args.as_object().unwrap().len(), 2);
                    assert!(
                        filename(path).starts_with("candidate-copy-")
                            || filename(path).starts_with("candidate-upload-")
                    );
                    if let Some(left) = self.stage_close_failures.get().checked_sub(1) {
                        self.stage_close_failures.set(left);
                        return Err(INTERNAL);
                    }
                }
                if !files.contains_key(&key) && !self.links.borrow().contains_key(&key) {
                    return Ok(missing());
                }
                if method == "file.stage.close" || args["recursive"] == true {
                    files.retain(|p, _| !p.starts_with(&format!("{key}/")));
                } else {
                    assert!(!files.keys().any(|k| parent(k) == key));
                }
                files.remove(&key);
                self.links.borrow_mut().remove(&key);
                json!({})
            }
            "file.chmod" => json!({}),
            _ => panic!("unexpected operation {method}"),
        };
        if method == "file.stat" {
            self.stat_revision.set(self.stat_revision.get() + 1);
            out["extra"] = json!(self.stat_revision.get());
        }
        if method == "file.list" {
            out["internal"] = json!(true);
            for entry in out["entries"].as_array_mut().unwrap() {
                entry["extra"] = json!("ignored");
            }
        }
        Ok(reply(200, out))
    }
}
fn text_or_empty(v: &Value) -> &str {
    v.as_str().unwrap()
}
pub(crate) fn request(method: &str, path: &str, body: Value) -> Request {
    Request {
        method: method.into(),
        path: path.into(),
        session: "tester".into(),
        body,
        ..Default::default()
    }
}
pub(crate) fn open(h: &Fixture, s: &mut State) -> String {
    let out = s
        .http(
            h,
            request(
                "POST",
                "/sessions",
                json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN}),
            ),
        )
        .unwrap();
    assert_eq!(out["body"]["result"]["state"], "opened");
    assert!(!out.to_string().contains("priv"));
    out["body"]["result"]["session"]["id"]
        .as_str()
        .unwrap()
        .into()
}

#[test]
fn standalone_origin_can_only_reopen_matching_server_and_login() {
    let h = Fixture::default();
    let mut s = State::default();
    let initial = s
        .http(
            &h,
            request(
                "POST",
                "/sessions",
                json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN}),
            ),
        )
        .unwrap();
    let origin = &initial["body"]["result"]["origin"];
    assert_eq!(
        origin,
        &json!({"host":"example","port":22,"fingerprint":PIN,
                        "binding":"4a994142308fbbef1d2d32fd68fe56b708d49586763b1fde38e2aacaf15e5fae"})
    );
    assert!(!initial.to_string().contains("hidden") && !initial.to_string().contains(CREDENTIAL));
    let list = s
        .http(&h, request("GET", "/sessions", Value::Null))
        .unwrap();
    assert!(list["body"]["items"][0].get("origin").is_none());
    let retry = |s: &mut State| {
        s.http(
            &h,
            request(
                "POST",
                "/terminal-sessions",
                json!({"connectionId":CONNECTION,"endpoint":origin}),
            ),
        )
    };
    for mode in ["port", "rotated", "route", "other-login"] {
        h.dial_mode.set(mode);
        assert_eq!(
            retry(&mut s).unwrap_err(),
            Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED")
        );
    }
    assert_eq!(h.terminal_dials.get(), 0);
    h.dial_mode.set("");
    let same = retry(&mut s).unwrap();
    assert_eq!(&same["body"]["result"]["origin"], origin);
    assert_eq!(same["body"]["result"]["session"]["name"], "renamed");
    assert_eq!(h.terminal_dials.get(), 1);
    assert!(s.stop(&h));
    assert_eq!(h.closed.get(), 2);
}

#[test]
fn standalone_dial_guards_both_initial_and_confirmed_requests() {
    let h = Fixture::default();
    let mut s = State::default();
    let open = |s: &mut State, b| s.http(&h, request("POST", "/sessions", b));
    for invalid in [json!(-1), json!("1234"), json!(null)] {
        assert_eq!(
            open(
                &mut s,
                json!({"connectionId":CONNECTION,"expectedUpdatedAt":invalid})
            )
            .unwrap_err(),
            INVALID
        );
    }
    h.dial_mode.set("stale-profile");
    let mut body = json!({"connectionId":CONNECTION,"expectedUpdatedAt":1234});
    for confirmed in [false, true] {
        if confirmed {
            body["hostKeyFingerprint"] = json!(PIN);
        }
        assert_eq!(
            open(&mut s, body.clone()).unwrap_err(),
            Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED")
        );
        assert!(s.sessions.is_empty());
    }
    h.dial_mode.set("");
    assert_eq!(
        open(&mut s, body).unwrap()["body"]["result"]["state"],
        "opened"
    );
    assert!(s.stop(&h));
    assert_eq!(h.closed.get(), 1);
}

#[test]
fn terminal_files_reject_profile_drift_before_dial_and_release_late_mismatches() {
    let endpoint = json!({"host":"example","port":22,"fingerprint":PIN,
                        "binding":"4a994142308fbbef1d2d32fd68fe56b708d49586763b1fde38e2aacaf15e5fae"});
    let body = json!({"connectionId":CONNECTION,"endpoint":endpoint});
    let open = |h: &Fixture, s: &mut State, b| s.http(h, request("POST", "/terminal-sessions", b));
    for (mode, sent, closed) in [
        ("port", 0, 0),
        ("route", 0, 0),
        ("rotated", 0, 0),
        ("dispatched", 1, 0),
        ("changed-key", 1, 0),
        ("late-target", 1, 1),
        ("late-login", 1, 1),
    ] {
        let h = Fixture::default();
        let mut s = State::default();
        h.dial_mode.set(mode);
        assert_eq!(
            open(&h, &mut s, body.clone()).unwrap_err(),
            Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED"),
            "{mode}"
        );
        assert_eq!(h.terminal_dials.get(), sent, "{mode}");
        assert_eq!(h.closed.get(), closed, "{mode}");
        assert!(s.sessions.is_empty());
    }
    let h = Fixture::default();
    let mut s = State::default();
    for input in [
        json!({"connectionId":CONNECTION}),
        json!({"connectionId":CONNECTION,"endpoint":null}),
        json!({"connectionId":CONNECTION,"endpoint":endpoint,"hostKeyFingerprint":PIN}),
    ] {
        assert!(open(&h, &mut s, input).is_err());
    }
    assert!(s.sessions.is_empty());
    assert_eq!(h.terminal_dials.get(), 0);
    let reply = open(&h, &mut s, body).unwrap();
    assert_eq!(reply["body"]["result"]["state"], "opened");
    assert_eq!(h.terminal_dials.get(), 1);
    assert!(s.stop(&h));
    assert_eq!(h.closed.get(), 1);
}

#[test]
fn dial_uses_the_authenticated_endpoint_and_releases_rejected_handles() {
    let h = Fixture::default();
    let mut s = State::default();
    let direct = open(&h, &mut s);
    h.dial_mode.set("jump");
    let routed = open(&h, &mut s);
    assert!(
        s.sessions[&direct].allow_direct_transfer && !s.sessions[&routed].allow_direct_transfer
    );
    h.dial_mode.set("extra");
    let extra = open(&h, &mut s);
    assert!(s.sessions[&extra].allow_direct_transfer);
    assert_eq!(s.sessions[&direct].identity, s.sessions[&extra].identity);
    assert_ne!(s.sessions[&direct].identity, s.sessions[&routed].identity);
    assert_eq!(s.sessions[&routed].name, "server");
    assert!(s.stop(&h));

    for (mode, expected, closed) in [
        (
            "missing",
            Problem(409, "WORKSPACE_CONNECTION_REQUIRED"),
            false,
        ),
        (
            "credential",
            Problem(409, "WORKSPACE_CREDENTIAL_REQUIRED"),
            false,
        ),
        ("invalid", FAILED, true),
        ("no-direct-flag", FAILED, true),
        ("bad-origin", FAILED, true),
        ("wrong-connection", FAILED, true),
        ("late", FAILED, true),
    ] {
        for failed_close in [false, true] {
            let h = Fixture::default();
            h.dial_mode.set(mode);
            h.fail_close.set(failed_close);
            let req = request(
                "POST",
                "/sessions",
                json!({"connectionId":CONNECTION,"hostKeyFingerprint":PIN}),
            );
            assert_eq!(s.http(&h, req).unwrap_err(), expected);
            assert!(s.sessions.is_empty());
            assert_eq!(h.closed.get(), u32::from(closed));
            assert_eq!(s.stop(&h), !(closed && failed_close));
        }
    }
}

fn finish_request(s: &mut State, h: &Fixture, mut req: Request) -> ResultValue {
    if !req.query.contains_key("size") {
        let size = h.bodies.borrow().get(&req.upload).map_or(0, Vec::len);
        req.headers
            .insert("content-length".into(), size.to_string());
    }
    if req.upload == "interrupt" {
        req.headers.insert("content-length".into(), "16".into());
    }
    let mut result = s.http(h, req)?;
    while let Some(ticket) = result["wait"].as_str() {
        result = s.resume_upload(h, json!({"id":ticket}))?;
    }
    Ok(result)
}

fn assert_attached(reply: Value, id: &str) {
    let frame = text(&reply["frames"][0]["data"]).unwrap();
    let payload: Value = serde_json::from_slice(&STANDARD.decode(frame).unwrap()).unwrap();
    assert_eq!(payload, json!({"type":"attached","attachmentId":id}));
}

#[test]
fn sessions_require_confirmation_and_are_bound_to_their_owner() {
    let h = Fixture::default();
    let mut s = State::default();
    let challenge = s
        .http(
            &h,
            request("POST", "/sessions", json!({"connectionId":CONNECTION})),
        )
        .unwrap();
    assert_eq!(
        challenge["body"]["result"],
        json!({"state":"confirm-host","fingerprint":PIN})
    );
    assert!(s.sessions.is_empty());
    let id = open(&h, &mut s);
    let socket = h.uuid().unwrap();
    let mut attach = json!({"event":"open","path":"/file-session","session":"other","id":socket,"query":{"sessionId":id}});
    assert_eq!(s.ws(&h, attach.clone()).unwrap()["close"], 1008);
    attach["session"] = json!("tester");
    assert_attached(s.ws(&h, attach.clone()).unwrap(), &socket);
    attach["event"] = json!("poll");
    assert_eq!(
        s.ws(&h, attach.clone()).unwrap(),
        json!({"pollAfterMs":1000})
    );
    attach["event"] = json!("close");
    attach["code"] = json!(1000);
    s.ws(&h, attach).unwrap();
    assert_eq!(h.closed.get(), 1);
    assert!(s.sessions.is_empty());
}

#[test]
fn streamed_upload_range_edit_conflict_and_notification() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    let ws =
        |event: &str| json!({"id":"monitor","session":"tester","path":"/transfers","event":event});
    s.ws(&h, ws("open")).unwrap();
    assert_eq!(s.ws(&h, ws("poll")).unwrap(), json!({"pollAfterMs":250}));
    let mut put = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
    put.query = BTreeMap::from([("path".into(), "/file".into()), ("size".into(), "6".into())]);
    h.chunks
        .borrow_mut()
        .extend([b"abc".to_vec(), b"def".to_vec()]);
    put.upload = "upload-1".into();
    assert_eq!(finish_request(&mut s, &h, put).unwrap()["status"], 204);
    let event = s.ws(&h, ws("poll")).unwrap();
    let delta: Value = serde_json::from_slice(
        &STANDARD
            .decode(text_or_empty(&event["frames"][0]["data"]))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(delta["tasks"][0]["state"], "completed");
    assert_eq!(delta["directorySessions"], json!([id]));
    let mut get = request("GET", &format!("/sessions/{id}/file"), Value::Null);
    get.query.insert("path".into(), "/file".into());
    get.headers.insert("range".into(), "bytes=2-4".into());
    let dl = s.http(&h, get).unwrap();
    assert_eq!(dl["status"], 206);
    assert_eq!(dl["headers"]["content-range"], "bytes 2-4/6");
    let chunk = s
        .stream(&h, json!({"event":"read","id":dl["stream"]}))
        .unwrap();
    assert_eq!(chunk, json!({"done":true}));
    assert_eq!(h.output.take(), b"cde");
    let mut edit = request("PUT", &format!("/sessions/{id}/text"), Value::Null);
    edit.query = BTreeMap::from([
        ("path".into(), "/file".into()),
        ("size".into(), "3".into()),
        ("expectedHash".into(), "0".repeat(64)),
        ("encoding".into(), "utf-8".into()),
        ("bom".into(), "false".into()),
        ("maxBytes".into(), "1024".into()),
    ]);
    h.body(&mut edit, b"xyz");
    assert_eq!(s.http(&h, edit), Err(CONFLICT));
    let files = h.files.borrow();
    assert_eq!(files.len(), 1);
    assert_eq!(files["priv/file"], Some(b"abcdef".to_vec()));
}

#[test]
fn text_cancel_during_source_verification_only_releases_the_stage() {
    use sha2::{Digest, Sha256};
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(b"old".to_vec()));
    let mut edit = request("PUT", &format!("/sessions/{id}/text"), Value::Null);
    edit.query = BTreeMap::from([
        ("path".into(), "/file".into()),
        ("size".into(), "3".into()),
        (
            "expectedHash".into(),
            format!("{:x}", Sha256::digest(b"old")),
        ),
        ("encoding".into(), "utf-16le".into()),
        ("bom".into(), "true".into()),
        ("maxBytes".into(), "1024".into()),
    ]);
    h.body(&mut edit, b"new");
    h.cancel_on_read.set(true);
    assert!(s.http(&h, edit).is_err());
    assert!(h.canceled.get());
    assert_eq!(h.renames.get(), 0);
    assert_eq!(h.stage_closes.get(), 1);
    assert_eq!(h.files.borrow().len(), 1);
    assert_eq!(
        h.files.borrow()["priv/file"].as_deref(),
        Some(b"old".as_slice())
    );
    assert!(s.stop(&h));
}

fn tree_upload(h: &Fixture, id: &str) -> Request {
    let dir = format!("/sessions/{id}/files");
    let manifest = json!({"entries":[{"kind":"directory","path":"dir"},{"kind":"file","path":"dir/测试.txt","size":4}]});
    let mut upload = request("POST", &format!("{dir}/upload-tree"), Value::Null);
    upload.query.insert("directory".into(), "/root".into());
    upload.headers.insert(
        "content-type".into(),
        "multipart/form-data; boundary=boundary".into(),
    );
    let body=format!("--boundary\r\nContent-Disposition: form-data; name=\"manifest\"\r\n\r\n{manifest}\r\n--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"file\"\r\nContent-Type: application/octet-stream\r\n\r\ndata\r\n--boundary--\r\n");
    h.body(&mut upload, body.as_bytes());
    upload
}

#[test]
fn lost_tree_stage_reply_cleans_only_the_owned_directory() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    h.files.borrow_mut().insert("priv/root".into(), None);
    h.lose_stage_mkdir_reply.set(true);

    assert_eq!(s.http(&h, tree_upload(&h, &id)), Err(UNKNOWN));
    assert_eq!(s.tasks[0].view["state"], "unknown");
    assert_eq!(h.stage_closes.get(), 1);
    assert_eq!(h.renames.get(), 0);
    assert_eq!(h.files.borrow().len(), 1);
    assert!(h.files.borrow().contains_key("priv/root"));
    assert!(s.stop(&h));
}

#[test]
fn multipart_tree_and_one_use_zip_round_trip() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    h.files.borrow_mut().insert("priv/root".into(), None);
    let dir = format!("/sessions/{id}/files");
    let upload = tree_upload(&h, &id);
    assert_eq!(s.http(&h, upload).unwrap()["status"], 204);
    let completed = &s.tasks[0].view;
    assert_eq!(completed["state"], "completed");
    assert_eq!(completed["label"], "dir");
    assert_eq!(completed["paths"], json!(["/root/dir"]));
    assert_eq!(completed["destinationPath"], "/root");
    assert_eq!(completed["totalBytes"], 4);
    assert_eq!(completed["bytes"], 4);
    assert_eq!(completed["totalItems"], 2);
    assert_eq!(completed["completedItems"], 2);
    let ticket = s
        .http(
            &h,
            request(
                "POST",
                &format!("{dir}/download-archive"),
                json!({"paths":["/root/dir"]}),
            ),
        )
        .unwrap();
    let url = format!(
        "{dir}/download-archive/{}",
        text_or_empty(&ticket["body"]["ticket"])
    );
    let download = s.http(&h, request("GET", &url, Value::Null)).unwrap();
    assert!(s.http(&h, request("GET", &url, Value::Null)).is_err());
    let mut zip_bytes = vec![];
    loop {
        let chunk = s
            .stream(&h, json!({"event":"read","id":download["stream"]}))
            .unwrap();
        zip_bytes.extend(h.output.take());
        if chunk["done"] == true {
            break;
        }
    }
    let mut zip = zip::ZipArchive::new(Cursor::new(zip_bytes)).unwrap();
    let mut data = vec![];
    zip.by_name("dir/测试.txt")
        .unwrap()
        .read_to_end(&mut data)
        .unwrap();
    assert_eq!(data, b"data");
}

#[test]
fn moves_across_servers_publish_all_files_before_removing_sources() {
    let h = Fixture::default();
    let mut s = State::default();
    let a = open(&h, &mut s);
    let b = open(&h, &mut s);
    let dest = s.sessions.get_mut(&b).unwrap();
    dest.handle = "other".into();
    dest.identity = "other".into();
    h.files.borrow_mut().extend([
        ("priv/folder".into(), None),
        ("priv/folder/file".into(), Some(b"contents".to_vec())),
        ("other/dst".into(), None),
    ]);
    let req = request(
        "POST",
        &format!("/sessions/{b}/files/transfer"),
        json!({"sourceSessionId":a,"destination":"/dst","paths":["/folder"],"move":true,"method":"sftp"}),
    );
    assert_eq!(s.http(&h, req).unwrap()["status"], 202);
    s.advance(&h);
    s.advance(&h);
    assert_eq!(
        h.files.borrow()["other/dst/folder/file"],
        h.files.borrow()["priv/folder/file"]
    );
    s.advance(&h);
    s.advance(&h);
    assert!(!h.files.borrow().contains_key("priv/folder"));
    assert_eq!(s.tasks[0].view["state"], "completed");
}

#[test]
fn upload_rejects_out_of_scope_and_colliding_candidates_before_any_write() {
    for path in ["/other/temp", "/dir/../temp", "temp", "/dir/file"] {
        let h = Fixture::default();
        let mut s = State::default();
        let id = open(&h, &mut s);
        h.candidate.set(Some(path));
        let mut put = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
        put.query.insert("path".into(), "/dir/file".into());
        h.body(&mut put, b"uploaded");
        assert_eq!(finish_request(&mut s, &h, put), Err(FAILED));
        assert_eq!(h.relay_writes.get(), 0);
        assert_eq!(h.stage_closes.get(), 0);
        assert!(s.stop(&h));
    }
}

#[test]
fn upload_cleanup_retries_once_and_requires_confirmation_for_reuse() {
    for retry_fails in [false, true] {
        let h = Fixture::default();
        let mut s = State::default();
        let id = open(&h, &mut s);
        let session = s.sessions[&id].clone();
        let stage = format!("/candidate-upload-{}", h.uuid().unwrap());
        h.files
            .borrow_mut()
            .insert(format!("priv{stage}"), Some(vec![1]));
        h.stage_close_failures.set(1);
        s.cleanup_upload(&h, &session, stage);
        assert_eq!(s.deferred.len(), 1);
        h.stage_close_failures.set(u8::from(retry_fails));
        s.tick(&h);
        s.tick(&h);
        assert_eq!(h.stage_closes.get(), 2);
        assert_eq!(s.stop(&h), !retry_fails);
        assert_eq!(h.files.borrow().is_empty(), !retry_fails);
    }
}

#[test]
fn upload_with_lost_publish_reply_is_not_retryable() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    let mut put = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
    put.query.insert("path".into(), "/file".into());
    h.body(&mut put, b"uploaded");
    h.lose_rename_reply.set(true);

    assert_eq!(finish_request(&mut s, &h, put), Err(UNKNOWN));
    assert_eq!(s.tasks[0].view["state"], "unknown");
    assert_eq!(s.tasks[0].view["retryable"], false);
    assert_eq!(h.renames.get(), 1);
    assert_eq!(h.stage_closes.get(), 1);
    assert_eq!(h.files.borrow()["priv/file"], Some(b"uploaded".to_vec()));
}

#[test]
fn interrupted_upload_cleans_staging_on_tick() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    let mut req = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
    req.query.insert("path".into(), "/file".into());
    h.stage_close_failures.set(1);
    req.upload = "interrupt".into();
    h.chunks.borrow_mut().push_back(b"partial".to_vec());
    assert_eq!(finish_request(&mut s, &h, req), Err(SIZE_MISMATCH));
    assert_eq!(h.stage_closes.get(), 1);
    assert_eq!(s.deferred.len(), 1);
    assert_eq!(h.files.borrow().len(), 1);
    assert!(!h.files.borrow().contains_key("priv/file"));
    h.canceled.set(false);
    s.tick(&h);
    assert!(s.deferred.is_empty());
    assert!(h.files.borrow().is_empty());
}

#[test]
fn only_an_owner_cancel_acknowledges_an_interrupted_upload() {
    for tree in [false, true] {
        let h = Fixture::default();
        let mut s = State::default();
        let id = open(&h, &mut s);
        let mut req = if tree {
            tree_upload(&h, &id)
        } else {
            let mut req = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
            req.query.insert("path".into(), "/file".into());
            h.chunks.borrow_mut().push_back(b"partial".to_vec());
            req
        };
        req.upload = "interrupt".into();
        assert!(finish_request(&mut s, &h, req).is_err());
        assert!(h.canceled.get());
        h.canceled.set(false);
        let task = s.tasks[0].id().to_owned();
        assert_eq!(s.tasks[0].view["state"], "failed");
        assert_eq!(
            s.tasks[0].view["error"]["code"],
            "WORKSPACE_UPLOAD_INTERRUPTED"
        );
        s.cancel(&h, "other", &task, false).unwrap();
        assert_eq!(s.tasks[0].view["state"], "failed");
        s.controls(&h, "tester", "POST", &["cancel"], &json!({"ids":[task]}))
            .unwrap();
        assert_eq!(s.tasks[0].view["state"], "canceled");
        assert!(s.tasks[0].view.get("error").is_none());
        s.cancel(&h, "tester", &task, false).unwrap();
        assert_eq!(s.tasks[0].view["state"], "canceled");
        assert!(h.files.borrow().is_empty());
    }
}

#[test]
fn late_cancel_preserves_real_size_errors_and_committed_or_uncertain_uploads() {
    for (size, lost, state) in [
        (8, false, "failed"),
        (4, false, "completed"),
        (4, true, "unknown"),
    ] {
        let h = Fixture::default();
        let mut s = State::default();
        let id = open(&h, &mut s);
        let mut req = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
        req.query.insert("path".into(), "/file".into());
        req.query.insert("size".into(), size.to_string());
        h.body(&mut req, b"data");
        h.lose_rename_reply.set(lost);
        let result = finish_request(&mut s, &h, req);
        let task = s.tasks[0].id().to_owned();
        assert_eq!(s.tasks[0].view["state"], state);
        if state == "failed" {
            assert_eq!(result, Err(SIZE_MISMATCH));
        }
        let before = s.tasks[0].view.clone();
        s.cancel(&h, "tester", &task, false).unwrap();
        assert_eq!(s.tasks[0].view, before);
    }
}

#[test]
fn skipped_conflicts_and_owner_only_transfer_history() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    let task = h.uuid().unwrap();
    let mut put = request("PUT", &format!("/sessions/{id}/file"), Value::Null);
    put.query = BTreeMap::from([
        ("path".into(), "/existing".into()),
        ("taskId".into(), task.clone()),
        ("batchId".into(), h.uuid().unwrap()),
        ("conflict".into(), "prompt".into()),
    ]);
    h.files
        .borrow_mut()
        .insert("priv/existing".into(), Some(vec![]));
    assert_eq!(finish_request(&mut s, &h, put), Err(EXISTS));
    assert_eq!(s.tasks[0].view["state"], "conflict");
    s.cancel(&h, "other", &task, true).unwrap();
    assert_eq!(s.tasks[0].view["state"], "conflict");
    s.http(
        &h,
        request("POST", &format!("/transfers/{task}/skip"), json!({})),
    )
    .unwrap();
    assert_eq!(s.tasks[0].view["state"], "skipped");
    let mut clear = request("DELETE", "/transfers/history", Value::Null);
    clear.session = "other".into();
    s.http(&h, clear).unwrap();
    assert_eq!(s.tasks.len(), 1);
    s.http(&h, request("DELETE", "/transfers/history", Value::Null))
        .unwrap();
    assert!(s.tasks.is_empty());
    assert_eq!(h.files.borrow()["priv/existing"], Some(vec![]));
}

#[test]
fn send_fails_if_target_changes_after_enqueue_or_before_confirmation_retry() {
    for retry in [false, true] {
        let h = Fixture::default();
        let mut s = State::default();
        let sid = open(&h, &mut s);
        let url = format!("/sessions/{sid}/files/send");
        let mut body = json!({"paths":["/data"],"batchId":h.uuid().unwrap(),"targets":[{"connectionId":h.uuid().unwrap(),"destination":"/remote","expectedUpdatedAt":1234}]});
        let before = h.files.borrow().clone();
        let queued = s.http(&h, request("POST", &url, body.clone())).unwrap();
        let id = text(&queued["body"]["tasks"][0]["id"]).unwrap();
        if retry {
            s.advance(&h);
            assert_eq!(s.tasks[0].view["host"]["fingerprint"], PIN);
            s.http(
                &h,
                request(
                    "POST",
                    &format!("/transfers/{id}/retry"),
                    json!({"fingerprint":PIN}),
                ),
            )
            .unwrap();
        }
        h.dial_mode.set("stale-profile");
        s.advance(&h);
        assert_eq!(s.tasks[0].view["state"], "failed");
        assert_eq!(
            s.tasks[0].view["error"]["code"],
            "WORKSPACE_RECONNECT_TARGET_CHANGED"
        );
        assert_eq!(before, *h.files.borrow());
        body["batchId"] = json!(h.uuid().unwrap());
        for bad in [json!(-2), json!("1234"), Value::Null] {
            body["targets"][0]["expectedUpdatedAt"] = bad;
            assert_eq!(
                s.http(&h, request("POST", &url, body.clone())),
                Err(INVALID_FILE)
            );
        }
        body["targets"][0]
            .as_object_mut()
            .unwrap()
            .remove("expectedUpdatedAt");
        assert_eq!(s.http(&h, request("POST", &url, body)), Err(INVALID_FILE));
    }
}

#[test]
fn transfer_retries_only_after_confirming_the_reported_fingerprint() {
    let h = Fixture::default();
    let mut s = State::default();
    let sid = open(&h, &mut s);
    let url = format!("/sessions/{sid}/files/send");
    let body = json!({"paths":["/data"],"batchId":h.uuid().unwrap(),"targets":[{"connectionId":h.uuid().unwrap(),"destination":"/remote","expectedUpdatedAt":1234}]});
    let queued = s.http(&h, request("POST", &url, body.clone())).unwrap();
    let id = text(&queued["body"]["tasks"][0]["id"]).unwrap();
    assert_eq!(queued, s.http(&h, request("POST", &url, body)).unwrap());
    s.advance(&h);
    assert_eq!(s.tasks[0].view["host"]["fingerprint"], PIN);
    let retry = format!("/transfers/{id}/retry");
    assert_eq!(
        s.http(&h, request("POST", &retry, json!({}))),
        Err(CONFLICT)
    );
    let input = json!({"fingerprint":PIN});
    let replacement = s.http(&h, request("POST", &retry, input.clone())).unwrap();
    assert_eq!(s.tasks[1].view["replacedBy"], replacement["body"]["id"]);
    assert_eq!(s.http(&h, request("POST", &retry, input)), Err(CONFLICT));
    s.http(
        &h,
        request(
            "POST",
            "/transfers/cancel",
            json!({"ids":[replacement["body"]["id"]]}),
        ),
    )
    .unwrap();
    assert_eq!(s.tasks[0].view["state"], "canceled");
}

fn queue_move(h: &Fixture, s: &mut State, method: &str) -> String {
    let src = open(h, s);
    let dst = open(h, s);
    let dest = s.sessions.get_mut(&dst).unwrap();
    dest.handle = "other".into();
    dest.identity = "other".into();
    h.files.borrow_mut().extend([
        ("priv/file".into(), Some(b"archive".to_vec())),
        ("other/dst".into(), None),
    ]);
    let result=s.http(h,request("POST",&format!("/sessions/{dst}/files/transfer"),json!({
        "sourceSessionId":src,"destination":"/dst","paths":["/file"],"move":true,"method":method
    }))).unwrap();
    text(&result["body"]["id"]).unwrap().into()
}

#[test]
fn explicit_and_auto_direct_use_the_selected_method_and_report_progress() {
    for method in ["scp", "rsync", "auto"] {
        let h = Fixture::default();
        h.direct_mode.set("copy");
        let mut s = State::default();
        queue_move(&h, &mut s, method);
        s.advance(&h);
        assert_eq!(s.tasks[0].view["state"], "connecting");
        s.advance(&h);
        let t = &s.tasks[0].view;
        assert_eq!(t["state"], "transferring");
        assert_eq!(t["method"], if method == "auto" { "rsync" } else { method });
        assert_eq!(t["bytes"], 3);
        assert_eq!(t["totalBytes"], 7);
        assert_eq!(t["fallback"], false);
        s.advance(&h);
        assert!(h.direct_job.borrow().is_none());
        assert_eq!(
            h.files.borrow()["priv/file"],
            h.files.borrow()["other/dst/file"]
        );
        assert_eq!(h.relay_writes.get(), 0);
        s.advance(&h);
        assert_eq!(s.tasks[0].view["state"], "completed");
        assert_eq!(s.tasks[0].view["bytes"], 7);
        assert!(!h.files.borrow().contains_key("priv/file"));
    }
}

#[test]
fn preferred_transports_fall_back_only_after_confirmed_unavailability() {
    for method in ["scp", "rsync", "auto", "sftp"] {
        let h = Fixture::default();
        h.direct_mode.set("unavailable");
        let mut s = State::default();
        queue_move(&h, &mut s, method);
        for _ in 0..4 {
            s.advance(&h);
        }
        let t = &s.tasks[0].view;
        assert_eq!(t["fallback"], method != "sftp");
        assert_eq!(t["state"], "completed");
        assert_eq!(t["method"], "sftp");
        assert_eq!(h.relay_writes.get(), 1);
        assert!(h.direct_job.borrow().is_none());
    }
}

#[test]
fn direct_move_rejects_short_staging_source_changes_and_ambiguous_completion() {
    for (mode, error) in [
        ("short", SIZE_MISMATCH),
        ("changed", SOURCE_CHANGED),
        ("unknown", UNKNOWN),
        ("lost-ssh-reply", UNKNOWN),
    ] {
        let h = Fixture::default();
        h.direct_mode.set(mode);
        let mut s = State::default();
        let id = queue_move(&h, &mut s, "auto");
        for _ in 0..4 {
            s.advance(&h);
        }
        let t = &s.tasks[0].view;
        assert_eq!(t["error"]["code"], error.1);
        assert_eq!(h.relay_writes.get(), 0);
        assert!(h.direct_job.borrow().is_none());
        assert!(h.files.borrow().contains_key("priv/file"));
        assert_eq!(h.files.borrow().len(), 2);
        if error == UNKNOWN {
            assert_eq!(t["state"], "unknown");
            assert_eq!(t["retryable"], false);
            assert_eq!(
                s.controls(&h, "tester", "POST", &[&id, "retry"], &json!({})),
                Err(CONFLICT)
            );
        }
    }
}

#[test]
fn cancel_handles_late_direct_completion_without_deleting_source_or_foreign_staging() {
    for mode in ["copy", "late"] {
        let h = Fixture::default();
        h.direct_mode.set(mode);
        let mut s = State::default();
        let id = queue_move(&h, &mut s, "scp");
        h.files
            .borrow_mut()
            .insert("other/dst/candidate-copy-other".into(), Some(vec![42]));
        s.advance(&h);
        s.cancel(&h, "other", &id, false).unwrap();
        assert!(h.direct_job.borrow().is_some());
        h.canceled.set(true);
        s.cancel(&h, "tester", &id, false).unwrap();
        assert_eq!(h.stage_closes.get(), u32::from(mode == "late"));
        assert!(h.direct_job.borrow().is_none());
        assert_eq!(s.tasks[0].view["state"], "canceled");
        assert!(h.files.borrow().contains_key("priv/file"));
        assert_eq!(
            h.files.borrow()["other/dst/candidate-copy-other"],
            Some(vec![42])
        );
        assert_eq!(h.files.borrow().len(), 3);
    }
}

#[test]
fn lost_direct_handoff_blocks_reuse_without_replaying_close() {
    let h = Fixture::default();
    let mut state = State::default();
    h.direct_mode.set("lost-handoff");
    queue_move(&h, &mut state, "scp");
    for _ in 0..3 {
        state.advance(&h);
    }
    assert_eq!(state.tasks[0].view["state"], "unknown");
    assert!(h.direct_job.borrow().is_none());
    assert_eq!(h.renames.get(), 0);
    assert_eq!(h.stage_closes.get(), 0);
    assert!(h.files.borrow().contains_key("priv/file"));
    assert!(!state.stop(&h));
}

#[test]
fn canceled_copy_retries_only_stage_cleanup_and_blocks_reuse_if_unconfirmed() {
    for method in ["sftp", "scp"] {
        for failures in [1, 2] {
            let h = Fixture::default();
            let mut state = State::default();
            h.direct_mode.set("late");
            let id = queue_move(&h, &mut state, method);
            let source = vec![9; stream::CHUNK as usize + 1];
            h.files
                .borrow_mut()
                .insert("priv/file".into(), Some(source.clone()));
            state.advance(&h);
            h.stage_close_failures.set(failures);
            let result = state.cancel(&h, "tester", &id, false);
            let confirmed = failures == 1;
            assert_eq!(result, if confirmed { Ok(()) } else { Err(UNKNOWN) });
            assert_eq!(
                state.tasks[0].view["state"],
                if confirmed { "canceled" } else { "unknown" }
            );
            assert_eq!(h.stage_closes.get(), 2);
            assert_eq!(h.relay_writes.get(), u32::from(method == "sftp"));
            assert_eq!(h.renames.get(), 0);
            assert!(h.direct_job.borrow().is_none());
            assert_eq!(h.files.borrow()["priv/file"], Some(source));
            assert_eq!(h.files.borrow().len(), if confirmed { 2 } else { 3 });
            assert_eq!(state.stop(&h), confirmed);
        }
    }
}

#[test]
fn interrupted_relay_move_cannot_publish_or_remove_the_source() {
    for lost in [true, false] {
        let h = Fixture::default();
        let mut s = State::default();
        queue_move(&h, &mut s, "sftp");
        let data = vec![7; stream::CHUNK as usize + 12];
        h.files
            .borrow_mut()
            .insert("priv/file".into(), Some(data.clone()));
        s.advance(&h);
        let stage = h
            .files
            .borrow()
            .keys()
            .find(|p| p.contains("candidate-copy-"))
            .unwrap()
            .clone();
        if lost {
            h.files.borrow_mut().remove(&stage);
        } else {
            h.files.borrow_mut().insert(stage.clone(), Some(vec![]));
        }
        s.advance(&h);
        assert_eq!(s.tasks[0].view["state"], "failed");
        assert_eq!(s.tasks[0].view["retryable"], true);
        assert_eq!(h.stage_closes.get(), 1);
        assert_eq!(h.files.borrow()["priv/file"], Some(data));
        assert!(!h.files.borrow().contains_key("other/dst/file"));
        assert!(!h.files.borrow().contains_key(&stage));
        assert_eq!(h.renames.get(), 0);
    }
}

#[test]
fn moved_files_are_retained_when_a_published_target_changes() {
    let h = Fixture::default();
    let mut s = State::default();
    queue_move(&h, &mut s, "sftp");
    s.advance(&h);
    h.files
        .borrow_mut()
        .insert("other/dst/file".into(), Some(vec![1]));
    s.advance(&h);
    assert_eq!(s.tasks[0].view["error"]["code"], SOURCE_CHANGED.1);
    assert!(h.files.borrow().contains_key("priv/file"));
}

#[test]
fn job_fifo_survives_history_removal_and_new_records_between_steps() {
    let h = Fixture::default();
    let mut s = State::default();
    let sid = open(&h, &mut s);
    let record = |s: &mut State| {
        let task =
            transfer::Task::new(&h, &s.sessions[&sid], "download", &["/file".into()], "/").unwrap();
        let id = task.id().to_owned();
        s.enqueue(task).unwrap();
        s.finish(&id, "completed", None);
    };
    for _ in 0..100 {
        record(&mut s);
    }
    assert_eq!(s.job_search_end, 0);
    assert!(!s.advance(&h));
    let first = queue_move(&h, &mut s, "sftp");
    record(&mut s);
    let second = queue_move(&h, &mut s, "sftp");
    assert_eq!(s.job_search_end, 3);
    s.controls(&h, "tester", "DELETE", &["history"], &Value::Null)
        .unwrap();
    s.advance(&h);
    assert_eq!(s.tasks[1].id(), first);
    assert_ne!(s.tasks[1].view["state"], "queued");
    assert_eq!(s.tasks[0].id(), second);
    assert_eq!(s.tasks[0].view["state"], "queued");
    assert_eq!(s.job_search_end, 2);
    record(&mut s);
    s.cancel(&h, "tester", &first, false).unwrap();
    s.advance(&h);
    assert_eq!(s.tasks[1].id(), second);
    assert_ne!(s.tasks[1].view["state"], "queued");
    s.cancel(&h, "tester", &second, false).unwrap();
    assert!(!s.advance(&h));
    assert_eq!(s.job_search_end, 0);
}

#[test]
fn observers_receive_only_progress_until_metadata_changes_and_reconnect_independently() {
    let h = Fixture::default();
    let mut s = State::default();
    let sid = open(&h, &mut s);
    let event = |id: &str, event: &str| json!({"id":id,"session":"tester","path":"/transfers","event":event});
    let frame = |s: &mut State, id: &str, kind: &str| {
        let response = s.ws(&h, event(id, kind)).unwrap();
        let bytes = STANDARD
            .decode(response["frames"][0]["data"].as_str().unwrap())
            .unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    assert_eq!(frame(&mut s, "first", "open")["tasks"], json!([]));
    assert_eq!(
        s.ws(&h, event("first", "poll")).unwrap(),
        json!({"pollAfterMs":250})
    );
    let paths = (0..100)
        .map(|i| format!("/selection/{i}"))
        .collect::<Vec<_>>();
    let mut task = transfer::Task::new(&h, &s.sessions[&sid], "download", &paths, "/").unwrap();
    let id = task.id().to_owned();
    task.progress(1, "file");
    s.enqueue(task).unwrap();
    let initial = frame(&mut s, "first", "poll");
    assert_eq!(initial["tasks"][0]["paths"], json!(paths));
    assert_eq!(s.ws(&h, event("first", "poll")).unwrap(), json!({}));
    assert_eq!(frame(&mut s, "second", "open")["tasks"], initial["tasks"]);
    s.notify(&id);
    assert_eq!(s.ws(&h, event("first", "poll")).unwrap(), json!({}));
    s.tasks[0].progress(2, "file");
    s.notify(&id);
    let delta = frame(&mut s, "first", "poll");
    assert_eq!(delta["tasks"], json!([]));
    assert_eq!(delta["progress"][0]["bytes"], 2);
    assert_eq!(delta["progress"][0]["id"], id);
    assert!(delta["progress"][0].get("paths").is_none());
    assert!(delta.to_string().len() < initial.to_string().len() / 2);
    s.tasks[0].view["method"] = json!("sftp");
    s.notify(&id);
    for window in ["first", "second"] {
        let change = frame(&mut s, window, "poll");
        assert_eq!(change["tasks"][0]["bytes"], 2);
        assert_eq!(change["tasks"][0]["method"], "sftp");
        assert_eq!(change["progress"], json!([]));
    }
    s.ws(&h, event("second", "close")).unwrap();
    s.finish(&id, "canceled", None);
    let result = frame(&mut s, "first", "poll");
    assert_eq!(result["tasks"][0]["state"], "canceled");
    assert_eq!(
        s.ws(&h, event("first", "poll")).unwrap(),
        json!({"pollAfterMs":250})
    );
    assert_eq!(frame(&mut s, "third", "open")["tasks"], result["tasks"]);
    s.controls(&h, "tester", "DELETE", &["history"], &Value::Null)
        .unwrap();
    for window in ["first", "third"] {
        assert_eq!(frame(&mut s, window, "poll")["removed"], json!([id]));
        assert_eq!(
            s.ws(&h, event(window, "poll")).unwrap(),
            json!({"pollAfterMs":250})
        );
    }
}

#[test]
fn large_batches_share_paths_and_stream_all_task_pages() {
    let h = Fixture::default();
    let mut s = State::default();
    let sid = open(&h, &mut s);
    let mut paths = vec![format!("/{}", "p".repeat(3500))];
    paths.extend((1..300).map(|i| format!("/file{i}")));
    let targets = (0..325)
        .map(|_| json!({"connectionId":h.uuid().unwrap(),"destination":"/dst","expectedUpdatedAt":1234}))
        .collect::<Vec<_>>();
    let payload =
        json!({"paths":paths,"batchId":h.uuid().unwrap(),"method":"auto","targets":targets});
    let response = s
        .http(
            &h,
            request("POST", &format!("/sessions/{sid}/files/send"), payload),
        )
        .unwrap();
    assert_eq!(response["status"], 202);
    assert_eq!(s.tasks.len(), 325);
    if let Some(stream) = response.get("stream") {
        s.stream(&h, json!({"event":"close","id":stream})).unwrap();
    }
    let event =
        |name: &str| json!({"id":"transfers","session":"tester","path":"/transfers","event":name});
    let mut ids = vec![];
    let mut pages = 0;
    loop {
        let frame = s
            .ws(&h, event(if pages == 0 { "open" } else { "poll" }))
            .unwrap();
        if frame["frames"].is_null() {
            break;
        }
        assert!(frame.to_string().len() < 4 << 20);
        let data = STANDARD
            .decode(frame["frames"][0]["data"].as_str().unwrap())
            .unwrap();
        let message: Value = serde_json::from_slice(&data).unwrap();
        assert_eq!(message["type"], "snapshot");
        if pages == 0 {
            // Updates to earlier pages arrive only after the last snapshot page.
            let id = message["tasks"][0]["id"].as_str().unwrap();
            s.tasks
                .iter_mut()
                .find(|t| t.id() == id)
                .unwrap()
                .progress(1, "file");
            s.notify(id);
        }
        for task in message["tasks"].as_array().unwrap() {
            assert_eq!(task["pathCount"], 300);
            assert_eq!(task["totalItems"], 300);
            assert_eq!(task["paths"].as_array().unwrap().len(), 1);
            ids.push(task["id"].clone());
        }
        pages += 1;
        assert_eq!(message["more"], ids.len() < 325);
        if message["more"] == false {
            break;
        }
    }
    assert!(pages > 1);
    assert_eq!(ids.len(), 325);
    let update = s.ws(&h, event("poll")).unwrap();
    let data = STANDARD
        .decode(update["frames"][0]["data"].as_str().unwrap())
        .unwrap();
    let delta: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(delta["type"], "changed");
    assert_eq!(delta["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(delta["tasks"][0]["id"], ids[0]);
    assert!(s.ws(&h, event("poll")).unwrap()["frames"].is_null());
    s.controls(&h, "tester", "POST", &["cancel"], &json!({"ids":ids}))
        .unwrap();
    assert!(s.tasks.iter().all(|t| t.view["state"] == "canceled"));
    s.controls(&h, "tester", "DELETE", &["history"], &Value::Null)
        .unwrap();
    assert!(s.tasks.is_empty());
}

#[test]
fn local_move_merges_paged_directories_by_renaming_whole_children() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    h.page_size.set(1);
    h.files.borrow_mut().extend([
        ("priv/src".into(), None),
        ("priv/src/a".into(), None),
        ("priv/src/a/sub".into(), Some(vec![1])),
        ("priv/src/b".into(), Some(vec![2])),
        ("priv/src/c".into(), Some(vec![3])),
        ("priv/dst".into(), None),
        ("priv/dst/src".into(), None),
        ("priv/dst/src/keep".into(), Some(vec![4])),
    ]);
    let req = request(
        "POST",
        &format!("/sessions/{id}/files/transfer"),
        json!({"sourceSessionId":id,"destination":"/dst","paths":["/src"],"move":true}),
    );
    s.http(&h, req).unwrap();
    while s.advance(&h) {}
    assert_eq!(s.tasks[0].view["state"], "completed");
    assert_eq!(s.tasks[0].view["method"], "local");
    assert_eq!(h.renames.get(), 3);
    assert_eq!(h.relay_writes.get(), 0);
    assert!(!h.files.borrow().contains_key("priv/src"));
    for (path, byte) in [("a/sub", 1), ("b", 2), ("c", 3), ("keep", 4)] {
        assert_eq!(
            h.files.borrow()[&format!("priv/dst/src/{path}")],
            Some(vec![byte])
        );
    }
}

#[test]
fn local_move_only_uses_remote_copy_after_confirmed_rename_rejection() {
    for (code, expected) in [
        ("SSH_ATOMIC_SAVE_UNAVAILABLE", "completed"),
        ("OPERATION_OUTCOME_UNKNOWN", "unknown"),
        ("SSH_PERMISSION_DENIED", "failed"),
    ] {
        let h = Fixture::default();
        let mut s = State::default();
        let id = open(&h, &mut s);
        h.files
            .borrow_mut()
            .insert("priv/source".into(), Some(vec![5]));
        h.rename_issue.set(Some(code));
        h.direct_mode.set("copy");
        let req = request(
            "POST",
            &format!("/sessions/{id}/files/transfer"),
            json!({"sourceSessionId":id,"destination":"/dst","paths":["/source"],"move":true}),
        );
        s.http(&h, req).unwrap();
        for _ in 0..6 {
            s.advance(&h);
        }
        assert_eq!(s.tasks[0].view["state"], expected);
        assert_eq!(h.relay_writes.get(), 0);
        if expected == "completed" {
            assert_eq!(s.tasks[0].view["method"], "local");
            assert_eq!(h.files.borrow()["priv/dst/source"], Some(vec![5]));
            assert!(!h.files.borrow().contains_key("priv/source"));
        } else {
            assert_eq!(h.polls.get(), 0);
            assert_eq!(h.files.borrow()["priv/source"], Some(vec![5]));
            assert!(!h.files.borrow().contains_key("priv/dst/source"));
        }
    }
}

#[test]
fn lost_abandoned_and_foreign_directory_pages() {
    let h = Fixture::default();
    let mut s = State::default();
    let a = open(&h, &mut s);
    let b = open(&h, &mut s);
    h.page_size.set(1);
    h.files.borrow_mut().extend([
        ("priv/src/a".into(), Some(vec![1])),
        ("priv/src/b".into(), Some(vec![2])),
    ]);
    let first = || {
        let mut get = request("GET", &format!("/sessions/{a}/directory"), Value::Null);
        get.query.insert("path".into(), "/src".into());
        get
    };
    h.lose_listing.set(true);
    assert!(s.http(&h, first()).is_err());
    assert!(h.listings.borrow().is_empty());

    let page = s.http(&h, first()).unwrap();
    let id = text(&page["body"]["cursor"]).unwrap();
    let mut foreign = request("DELETE", &format!("/sessions/{b}/directory"), Value::Null);
    foreign.query.insert("cursor".into(), id.into());
    s.http(&h, foreign).unwrap();
    assert_eq!(h.listings.borrow().len(), 1);
    s.listings.get_mut(id).unwrap().1 = 0;
    s.tick(&h);
    assert!(s.listings.is_empty());
    assert!(h.listings.borrow().is_empty());
}

#[test]
fn canceling_recursive_transfer_and_zip_closes_unread_pages() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    h.page_size.set(1);
    h.files.borrow_mut().extend([
        ("priv/src".into(), None),
        ("priv/src/a".into(), Some(vec![1; 512 << 10])),
        ("priv/src/b".into(), Some(vec![2])),
        ("priv/dst".into(), None),
        ("priv/dst/src".into(), None),
    ]);
    let dir = format!("/sessions/{id}/files");
    s.http(
        &h,
        request(
            "POST",
            &format!("{dir}/transfer"),
            json!({"sourceSessionId":id,"destination":"/dst","paths":["/src"]}),
        ),
    )
    .unwrap();
    for _ in 0..6 {
        if !h.listings.borrow().is_empty() {
            break;
        }
        s.advance(&h);
    }
    assert_eq!(h.listings.borrow().len(), 1);
    let task = s.tasks[0].id().to_owned();
    s.cancel(&h, "tester", &task, false).unwrap();
    assert!(h.listings.borrow().is_empty());

    let ticket = s
        .http(
            &h,
            request(
                "POST",
                &format!("{dir}/download-archive"),
                json!({"paths":["/src"]}),
            ),
        )
        .unwrap();
    let download = s
        .archive(
            &h,
            &s.sessions[&id].clone(),
            text(&ticket["body"]["ticket"]).unwrap(),
            false,
        )
        .unwrap();
    let stream = &download["stream"];
    s.stream(&h, json!({"event":"read","id":stream})).unwrap();
    assert_eq!(h.listings.borrow().len(), 1);
    s.stream(&h, json!({"event":"close","id":stream})).unwrap();
    assert!(h.listings.borrow().is_empty());
}

#[test]
fn paged_directory_and_recursive_move_include_last_page() {
    let h = Fixture::default();
    let mut s = State::default();
    let a = open(&h, &mut s);
    let b = open(&h, &mut s);
    let dest = s.sessions.get_mut(&b).unwrap();
    dest.handle = "other".into();
    dest.identity = "other".into();
    h.page_size.set(1);
    h.files.borrow_mut().extend([
        ("priv/src".into(), None),
        ("priv/src/a".into(), Some(vec![1])),
        ("priv/src/b".into(), Some(vec![2])),
        ("priv/src/c".into(), Some(vec![3])),
        ("other/dst".into(), None),
    ]);
    let url = format!("/sessions/{a}/directory");
    let mut get = request("GET", &url, Value::Null);
    get.query.insert("path".into(), "/src".into());
    let first = s.http(&h, get).unwrap();
    let cursor = text(&first["body"]["cursor"]).unwrap().to_owned();
    let mut get = request("GET", &url, Value::Null);
    get.query = BTreeMap::from([
        ("path".into(), "/src".into()),
        ("offset".into(), "1".into()),
        ("cursor".into(), cursor.clone()),
    ]);
    let result = s.http(&h, get).unwrap();
    assert_eq!(result["body"]["cursor"], cursor);
    let mut cancel = request("DELETE", &url, Value::Null);
    cancel.query.insert("cursor".into(), cursor);
    assert_eq!(s.http(&h, cancel).unwrap()["status"], 204);
    assert!(h.listings.borrow().is_empty());
    assert_eq!(result["body"]["entries"][0]["name"], "b");
    assert!(result["body"]["entries"][0].get("extra").is_none());
    assert!(result["body"].get("internal").is_none());
    assert_eq!(result["body"]["truncated"], true);
    s.http(
        &h,
        request(
            "POST",
            &format!("/sessions/{b}/files/transfer"),
            json!({"sourceSessionId":a,"destination":"/dst","paths":["/src"],"move":true}),
        ),
    )
    .unwrap();
    for _ in 0..32 {
        if s.tasks[0].done() {
            break;
        }
        s.advance(&h);
    }
    assert_eq!(s.tasks[0].view["state"], "completed");
    assert_eq!(s.tasks[0].view["fallback"], true);
    assert_eq!(s.tasks[0].view["completedItems"], 4);
    assert_eq!(h.files.borrow()["other/dst/src/c"], Some(vec![3]));
    assert!(!h.files.borrow().contains_key("priv/src"));
}

#[test]
fn routed_targets_use_sftp_and_links_keep_their_original_target() {
    for link in [false, true] {
        let h = Fixture::default();
        let mut s = State::default();
        let src = open(&h, &mut s);
        let id = open(&h, &mut s);
        let dst = s.sessions.get_mut(&id).unwrap();
        dst.identity = "other".into();
        dst.handle = "other".into();
        dst.allow_direct_transfer = link;
        h.direct_mode.set("copy");
        if link {
            h.links
                .borrow_mut()
                .insert("priv/file".into(), "../missing".into());
        } else {
            h.files
                .borrow_mut()
                .insert("priv/file".into(), Some(vec![6]));
        }
        let result=s.http(&h,request("POST",&format!("/sessions/{id}/files/transfer"),json!({
            "sourceSessionId":src,"destination":"/dst","paths":["/file"],"method":"scp","move":true
        }))).unwrap();
        assert!(result["body"].get("method").is_none());
        for _ in 0..3 {
            s.advance(&h);
        }
        assert_eq!(s.tasks[0].view["state"], "completed");
        assert_eq!(s.tasks[0].view["method"], "sftp");
        assert_eq!(h.polls.get(), 0);
        if link {
            assert_eq!(h.links.borrow()["other/dst/file"], "../missing");
            assert_eq!(h.relay_writes.get(), 0);
            assert_eq!(h.links.borrow().len(), 1);
        } else {
            assert_eq!(h.files.borrow()["other/dst/file"], Some(vec![6]));
            assert_eq!(s.tasks[0].view["fallback"], true);
        }
    }
}

#[test]
fn archive_collects_large_manifest_in_pages_and_yields_between_polls() {
    let h = Fixture::default();
    let mut s = State::default();
    let id = open(&h, &mut s);
    let paths: Vec<_> = (0..1100)
        .map(|n| format!("/src/{n}/{}", "x".repeat(3850)))
        .collect();
    let body =
        json!({"paths":paths,"format":"zip","password":"example-only","destination":"/dst/b.zip"});
    assert!(body.to_string().len() > 4 << 20);
    let result = s
        .http(
            &h,
            request("POST", &format!("/sessions/{id}/files/compress"), body),
        )
        .unwrap();
    assert_eq!(result["body"]["pathCount"], 1100);
    assert!(!result.to_string().contains("example-only"));
    for _ in 0..40 {
        s.advance(&h);
        if h.polls.get() > 0 {
            break;
        }
    }
    assert!(h.archive_batches.get() > 1);
    assert_eq!(h.archive_items.get(), 1100);
    assert_eq!(s.tasks[0].view["state"], "transferring");
    assert_eq!(s.tasks[0].view["bytes"], 11);
    assert_eq!(h.archive_closes.get(), 0);
    s.advance(&h);
    assert_eq!(s.tasks[0].view["state"], "completed");
    assert_eq!(h.archive_closes.get(), 1);
    assert!(!s.tasks[0].view.to_string().contains("example-only"));
}

#[test]
fn archive_cancel_keeps_the_same_job_until_cleanup_is_confirmed() {
    for (mode, expected) in [
        ("closed", "canceled"),
        ("partial", "canceled"),
        ("finished", "completed"),
        ("unknown", "unknown"),
        ("disconnect", "unknown"),
    ] {
        let h = Fixture::default();
        let mut s = State::default();
        let session = open(&h, &mut s);
        let task = s
            .http(
                &h,
                request(
                    "POST",
                    &format!("/sessions/{session}/files/compress"),
                    json!({"paths":["/src/a","/src/b"],"format":"zip","destination":"/dst/b.zip"}),
                ),
            )
            .unwrap();
        let id = text(&task["body"]["id"]).unwrap();
        s.advance(&h);
        h.archive_mode.set("pending");
        s.cancel(&h, "tester", id, false).unwrap();
        assert_eq!(s.tasks[0].view["state"], "canceling");
        s.tick(&h);
        assert_eq!(s.tasks[0].view["state"], "canceling");
        assert_eq!(h.archive_closes.get(), 2);
        if mode == "disconnect" {
            s.http(
                &h,
                request("DELETE", &format!("/sessions/{session}"), json!({})),
            )
            .unwrap();
        } else {
            h.archive_mode.set(mode);
            s.tick(&h);
        }
        assert_eq!(s.tasks[0].view["state"], expected);
        if expected == "canceled" {
            assert_eq!(
                s.tasks[0].view["completedItems"],
                usize::from(mode == "partial")
            );
        }
        assert_eq!(s.tasks[0].view["retryable"], false);
        assert!(s.tasks[0].done());
        s.cancel(&h, "tester", id, false).unwrap();
        s.tick(&h);
        assert_eq!(h.archive_closes.get(), 3);
        assert_eq!(h.archive_batches.get(), 1);
        assert_eq!(h.polls.get(), 0);
    }
}

#[test]
fn archive_cancel_distinguishes_success_uncertainty_and_missing_tools() {
    for (mode, expected) in [
        ("closed", "canceled"),
        ("unknown", "unknown"),
        ("finished", "completed"),
        ("missing", "failed"),
    ] {
        let h = Fixture::default();
        h.archive_mode.set(mode);
        let mut s = State::default();
        let session = open(&h, &mut s);
        let body = json!({"paths":["/src/a"],"format":"zip","destination":"/dst/b.zip"});
        let response = s
            .http(
                &h,
                request("POST", &format!("/sessions/{session}/files/compress"), body),
            )
            .unwrap();
        s.advance(&h);
        let outcome = s.cancel(&h, "tester", text(&response["body"]["id"]).unwrap(), false);
        assert_eq!(outcome.is_err(), mode == "unknown");
        assert_eq!(s.tasks[0].view["state"], expected);
        assert_eq!(h.archive_closes.get(), u32::from(mode != "missing"));
        if mode == "missing" {
            assert_eq!(
                s.tasks[0].view["error"]["code"],
                "SSH_TOOLS_ARCHIVE_TOOL_MISSING"
            );
        }
        assert_eq!(h.relay_writes.get(), 0);
        assert_eq!(h.polls.get(), 0);
    }
}

#[test]
fn rapid_reattachment_requires_the_current_socket_and_ignores_late_closes() {
    let h = Fixture::default();
    let mut s = State::default();
    let session = open(&h, &mut s);
    let other = open(&h, &mut s);
    let event = |name: &str, id: &str| json!({"id":id,"event":name,"session":"tester","path":"/file-session","code":1000,"query":{"sessionId":session}});
    let mut current = h.uuid().unwrap();
    assert_attached(s.ws(&h, event("open", &current)).unwrap(), &current);
    let mut foreign = event("open", &h.uuid().unwrap());
    foreign["query"]["sessionId"] = json!(other);
    assert_attached(
        s.ws(&h, foreign.clone()).unwrap(),
        text(&foreign["id"]).unwrap(),
    );
    let rejected = json!({"close":1008});
    for _ in 0..64 {
        let next = h.uuid().unwrap();
        let mut attach = event("open", &next);
        assert_eq!(s.ws(&h, attach.clone()).unwrap(), rejected);
        attach["query"]["replaces"] = foreign["id"].clone();
        assert_eq!(s.ws(&h, attach.clone()).unwrap(), rejected);
        attach["query"]["replaces"] = json!(current);
        attach["session"] = json!("other");
        assert_eq!(s.ws(&h, attach.clone()).unwrap(), rejected);
        attach["session"] = json!("tester");
        assert_attached(s.ws(&h, attach.clone()).unwrap(), &next);
        attach["id"] = json!(h.uuid().unwrap());
        assert_eq!(s.ws(&h, attach).unwrap(), rejected);
        assert_eq!(s.ws(&h, event("poll", &current)).unwrap(), rejected);
        assert_eq!(s.ws(&h, event("close", &current)).unwrap(), rejected);
        assert_eq!(
            s.ws(&h, event("poll", &next)).unwrap(),
            json!({"pollAfterMs":1000})
        );
        assert_eq!(h.closed.get(), 0);
        current = next;
    }
    s.ws(&h, event("close", &current)).unwrap();
    assert_eq!(h.closed.get(), 1);
    assert!(!s.sessions.contains_key(&session));
    assert!(s.sessions.contains_key(&other));
}

#[test]
fn sessions_allow_parallel_tabs_and_reconnect_for_two_minutes() {
    let h = Fixture::default();
    let mut s = State::default();
    let mut last = String::new();
    for _ in 0..65 {
        last = open(&h, &mut s);
    }
    let event = |name: &str, id: &str| json!({"id":id,"event":name,"session":"tester","path":"/file-session","code":1006,"query":{"sessionId":last}});
    let first = h.uuid().unwrap();
    let second = h.uuid().unwrap();
    assert_attached(s.ws(&h, event("open", &first)).unwrap(), &first);
    let start = now();
    s.ws(&h, event("close", &first)).unwrap();
    assert!(s.sessions[&last].expires >= start + 120000);
    let mut attach = event("open", &second);
    attach["query"]["replaces"] = json!(first);
    assert_attached(s.ws(&h, attach).unwrap(), &second);
    assert_eq!(s.sessions[&last].socket.as_deref(), Some(second.as_str()));
    assert_eq!(
        s.ws(&h, event("poll", &first)).unwrap(),
        json!({"close":1008})
    );
    assert_eq!(
        s.ws(&h, event("poll", &second)).unwrap(),
        json!({"pollAfterMs":1000})
    );
    s.ws(&h, event("close", &second)).unwrap();
    s.sessions.get_mut(&last).unwrap().expires = now();
    s.tick(&h);
    assert!(!s.sessions.contains_key(&last));
    assert_eq!(h.closed.get(), 1);
}

#[test]
fn reset_requires_confirmed_stop_and_drops_the_previous_session_scope() {
    let host = Fixture::default();
    let start = || {
        dispatch(
            &host,
            "http.handle",
            json!({
                "method":"POST","path":"/sessions","session":"tester",
                "body":{"connectionId":CONNECTION,"hostKeyFingerprint":PIN}
            }),
        )
        .unwrap()["body"]["result"]["session"]["id"]
            .clone()
    };
    assert!(reset());
    let previous = start();
    assert!(previous.is_string());
    dispatch(&host, "plugin.stop", json!({})).unwrap();
    assert!(reset());
    assert_eq!(host.closed.get(), 1);
    let list = dispatch(
        &host,
        "http.handle",
        json!({
            "method":"GET","path":"/sessions","session":"tester"
        }),
    )
    .unwrap();
    assert_eq!(list["body"]["items"], json!([]));
    assert_ne!(start(), previous);
    start();
    host.fail_close.set(true);
    assert_eq!(dispatch(&host, "plugin.stop", json!({})), Err(FAILED));
    assert_eq!(host.closed.get(), 3);
    assert!(!reset());
}

#[test]
fn stop_reclaims_a_paused_relay_or_a_late_direct_stage_before_disconnect() {
    for method in ["sftp", "scp"] {
        let h = Fixture::default();
        let mut state = State::default();
        h.direct_mode.set("late");
        queue_move(&h, &mut state, method);
        let source = vec![9; stream::CHUNK as usize + 1];
        h.files
            .borrow_mut()
            .insert("priv/file".into(), Some(source.clone()));
        state.advance(&h);
        assert!(!state.tasks[0].done());
        h.stopping.set(true);
        assert!(state.stop(&h));
        assert_eq!(h.stage_closes.get(), 1);
        assert_eq!(h.closed.get(), 2);
        assert!(h.direct_job.borrow().is_none());
        assert_eq!(h.files.borrow()["priv/file"], Some(source));
        assert_eq!(h.files.borrow().len(), 2);
        assert_eq!(h.renames.get(), 0);
    }
}

#[test]
fn canceled_tick_cleans_the_partial_write_and_preserves_the_next_job() {
    let h = Fixture::default();
    let mut state = State::default();
    let first = queue_move(&h, &mut state, "sftp");
    let second = queue_move(&h, &mut state, "sftp");
    h.canceled.set(true);
    state.tick(&h);
    assert!(state.tasks.iter().all(|t| t.view["state"] == "queued"));
    h.canceled.set(false);
    h.cancel_on_write.set(true);
    state.tick(&h);
    assert_eq!(h.stage_closes.get(), 1);
    assert_eq!(h.files.borrow().len(), 2);
    assert_eq!(state.tasks[1].id(), first);
    assert!(state.tasks[1].done());
    assert_eq!(state.tasks[0].id(), second);
    assert_eq!(state.tasks[0].view["state"], "queued");
    h.canceled.set(false);
    while state.advance(&h) {}
    assert_eq!(state.tasks[0].view["state"], "completed");
    assert_eq!(
        h.files.borrow()["other/dst/file"],
        Some(b"archive".to_vec())
    );
}

fn parallel_request(session: &str, id: &str, size: usize) -> Request {
    let mut r = request("POST", &format!("/sessions/{session}/uploads"), Value::Null);
    for (k, v) in [
        ("path", "/file"),
        ("size", &size.to_string()),
        ("partSize", "65536"),
        ("conflict", "prompt"),
        ("taskId", id),
        ("batchId", id),
    ] {
        r.query.insert(k.into(), v.into());
    }
    r
}

#[test]
fn lost_upload_reply_cleanup_is_scoped_and_preserves_conflicts() {
    let h = Fixture::default();
    let mut state = State::default();
    let sid = open(&h, &mut state);
    let other = open(&h, &mut state);
    let id = h.uuid().unwrap();
    let abort = |session: &str| {
        request(
            "DELETE",
            &format!("/sessions/{session}/uploads/{id}"),
            Value::Null,
        )
    };
    let status = || request("GET", &format!("/transfers/{id}"), Value::Null);
    state.http(&h, parallel_request(&sid, &id, 65539)).unwrap();
    let started = state.http(&h, status()).unwrap();
    assert_eq!(started["body"]["state"], "transferring");
    assert_eq!(started["body"]["bytes"], 0);
    let mut foreign = status();
    foreign.session = "foreign".into();
    assert_eq!(state.http(&h, foreign).unwrap_err().0, 404);
    state.http(&h, abort(&other)).unwrap();
    assert!(state.uploads.contains_key(&id));
    for _ in 0..2 {
        state.http(&h, abort(&sid)).unwrap();
    }
    assert!(state.uploads.is_empty());
    assert_eq!(h.stage_closes.get(), 1);
    assert_eq!(state.http(&h, status()).unwrap()["body"]["state"], "failed");
    assert_eq!(
        state.http(&h, status()).unwrap()["body"]["error"]["code"],
        "WORKSPACE_UPLOAD_INTERRUPTED"
    );
    let rejected = h.uuid().unwrap();
    state
        .http(&h, parallel_request(&sid, &rejected, 65539))
        .unwrap();
    let mut cleanup = request(
        "DELETE",
        &format!("/sessions/{sid}/uploads/{rejected}"),
        Value::Null,
    );
    cleanup
        .query
        .insert("reason".into(), "WORKSPACE_UPLOAD_TOO_LARGE".into());
    state.http(&h, cleanup).unwrap();
    let result = state
        .http(
            &h,
            request("GET", &format!("/transfers/{rejected}"), Value::Null),
        )
        .unwrap();
    assert_eq!(result["body"]["state"], "failed");
    assert_eq!(
        result["body"]["error"]["code"],
        "WORKSPACE_UPLOAD_TOO_LARGE"
    );
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(vec![1]));
    let conflict = h.uuid().unwrap();
    assert_eq!(
        state.http(&h, parallel_request(&sid, &conflict, 65539)),
        Err(EXISTS)
    );
    state
        .http(
            &h,
            request(
                "DELETE",
                &format!("/sessions/{sid}/uploads/{conflict}"),
                Value::Null,
            ),
        )
        .unwrap();
    assert_eq!(state.tasks[0].view["state"], "conflict");
    assert_eq!(h.files.borrow()["priv/file"], Some(vec![1]));
}

#[test]
fn part_size_is_validated_before_allocating_a_stage() {
    let h = Fixture::default();
    let mut state = State::default();
    let sid = open(&h, &mut state);
    let id = h.uuid().unwrap();
    for part in [65_535, (32 << 20) + 1, 32 << 20] {
        let mut req = parallel_request(&sid, &id, 64 << 20);
        req.query.insert("partSize".into(), part.to_string());
        let response = state.http(&h, req);
        if part == 32 << 20 {
            response.unwrap();
        } else {
            assert_eq!(response, Err(INVALID_FILE));
        }
    }
}

#[test]
fn pending_parts_are_owned_cancellable_and_never_publish_on_timeout() {
    let h = Fixture::default();
    let mut state = State::default();
    let sid = open(&h, &mut state);
    for mode in ["cancel", "expire", "abort", "close"] {
        let id = h.uuid().unwrap();
        let base = format!("/sessions/{sid}/uploads/{id}");
        state.http(&h, parallel_request(&sid, &id, 65539)).unwrap();
        let part = || {
            let mut r = request("PUT", &format!("{base}/parts/1"), Value::Null);
            h.body(&mut r, b"end");
            r
        };
        let mut foreign = part();
        foreign.session = "foreign".into();
        assert_eq!(state.http(&h, foreign), Err(MISSING));
        let ticket = state.http(&h, part()).unwrap();
        assert_eq!(state.http(&h, part()), Err(CONFLICT));
        assert_eq!(
            state.http(
                &h,
                request("POST", &format!("{base}/complete"), Value::Null)
            ),
            Err(SIZE_MISMATCH)
        );
        match mode {
            "cancel" => state.cancel(&h, "tester", &id, false).unwrap(),
            "expire" => state.expire_uploads(&h, u64::MAX),
            "abort" => {
                state
                    .resume_upload(&h, json!({"id":ticket["wait"],"cancel":true}))
                    .unwrap();
            }
            _ => {
                state
                    .http(
                        &h,
                        request("DELETE", &format!("/sessions/{sid}"), Value::Null),
                    )
                    .unwrap();
            }
        }
        assert!(
            state.uploads.is_empty() && state.writes.is_empty() && h.writes.borrow().is_empty()
        );
        assert!(h.files.borrow().is_empty());
        assert_eq!(
            state.resume_upload(&h, json!({"id":ticket["wait"]})),
            Err(MISSING)
        );
    }
}

#[test]
fn small_uploads_yield_and_publish_only_after_sftp_ack() {
    let h = Fixture::default();
    let mut state = State::default();
    let sid = open(&h, &mut state);
    let mut first = parallel_request(&sid, &h.uuid().unwrap(), 3);
    h.body(&mut first, b"abc");
    let mut second = parallel_request(&sid, &h.uuid().unwrap(), 2);
    second.query.insert("path".into(), "/two".into());
    h.body(&mut second, b"xy");
    let a = state.http(&h, first).unwrap();
    let b = state.http(&h, second).unwrap();
    assert_eq!(h.writes.borrow().len(), 2);
    assert!(state
        .tasks
        .iter()
        .all(|task| task.view["state"] == "transferring" && task.view["bytes"] == 0));
    assert!(!h.files.borrow().contains_key("priv/file"));
    for pending in [b, a] {
        state
            .resume_upload(&h, json!({"id":pending["wait"]}))
            .unwrap();
    }
    assert_eq!(h.files.borrow()["priv/file"], Some(b"abc".to_vec()));
    assert_eq!(h.files.borrow()["priv/two"], Some(b"xy".to_vec()));
    let mut truncated = parallel_request(&sid, &h.uuid().unwrap(), 7);
    truncated.query.insert("path".into(), "/three".into());
    let pending = state.http(&h, truncated).unwrap();
    assert_eq!(
        state.resume_upload(&h, json!({"id":pending["wait"]})),
        Err(SIZE_MISMATCH)
    );
    assert!(state.uploads.is_empty() && state.writes.is_empty());
    assert_eq!(h.files.borrow().len(), 2);
}
