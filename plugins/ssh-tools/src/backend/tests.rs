use super::*;
use std::cell::RefCell;
use std::ffi::CStr;

const STAGE: &str = "/dest/private-job";
const UNKNOWN: Problem = Problem(409, "OPERATION_OUTCOME_UNKNOWN");
const UNSAFE: Problem = Problem(400, "SSH_TOOLS_ARCHIVE_UNSAFE");

#[derive(Default)]
struct Fixture {
    calls: RefCell<Vec<Value>>,
    listings: HashMap<String, Vec<Value>>,
    existing: HashMap<String, String>,
    ready: Option<Value>,
    issue: Option<&'static str>,
    cancel_pending: bool,
    cleanup_failed: bool,
    rename_failed: bool,
    missing_method: bool,
    late_conflict: bool,
    overwrite: bool,
    status: Option<Value>,
    fail_sample_close: bool,
}

impl Fixture {
    fn count(&self, method: &str) -> usize {
        self.calls
            .borrow()
            .iter()
            .filter(|v| v["method"] == method)
            .count()
    }

    fn finish(&self, service: &mut Service) -> Result<Value, Problem> {
        let mut bytes = 0;
        for _ in 0..100 {
            let result = service.run(self, "archive.poll", job());
            if let Ok((200, body)) = &result {
                let current = body["bytes"].as_u64().unwrap();
                assert!(current >= bytes);
                bytes = current;
                if body["state"] == "running" {
                    continue;
                }
                assert_eq!(body["state"], "completed");
            }
            let (code, body) = service.run(self, "archive.close", job()).unwrap();
            assert_eq!(code, 200);
            if result.is_ok() {
                assert_eq!(body["state"], "completed");
            } else if result == Err(UNKNOWN) {
                assert_eq!(body["state"], "unknown");
            }
            assert!(service.archives.is_empty());
            return result.map(|(_, body)| body);
        }
        panic!("polling did not finish")
    }
}

// RPC metadata only. Archive tests fail if any file content is transferred,
// a command is replayed or a password is passed to an unrelated operation.
impl Host for Fixture {
    fn uuid(&self) -> Result<String, Problem> {
        Ok("local".into())
    }

    fn invoke(&self, _: &CStr, _: Value) -> Result<Value, Problem> {
        panic!("unexpected host callback")
    }
}

impl Context for Fixture {
    fn sdk(&self) -> &dyn Host {
        self
    }
    fn ssh(&self, rpc: &str, request: Value) -> Response {
        let req = &request;
        assert_eq!(req["handle"], "fixture");
        if req.get("password").is_some() {
            assert!(matches!(rpc, "archive.create" | "archive.extract"));
        }
        self.calls
            .borrow_mut()
            .push(json!({"method":rpc,"input":request}));
        let path = req["path"].as_str().unwrap_or_default();
        let mut status = 200;
        let body = match rpc {
            "status.poll" => {
                let v = self.status.as_ref().ok_or(INTERNAL)?;
                return Ok((v["status"].as_u64().unwrap() as u16, v["body"].clone()));
            }
            "status.close" if self.fail_sample_close => return Err(INTERNAL),
            "ssh.close" | "status.close" => json!({}),
            "transfer.start" | "transfer.poll" | "transfer.close" | "shell.open"
            | "sftp.readlink" | "sftp.symlink" | "sftp.stage.path" | "sftp.stage.close" => {
                req.clone()
            }
            "sftp.realpath" => json!({"path":path}),
            "archive.create" | "archive.extract" | "archive.append" => {
                assert_eq!(
                    self.count("archive.create") + self.count("archive.extract"),
                    1
                );
                if rpc == "archive.append" {
                    assert_eq!(req["job"], "remote");
                }
                json!({"job":"remote"})
            }
            "archive.poll" => {
                assert_eq!(req["job"], "remote");
                if self.count(rpc) == 1 {
                    json!({"job":"remote","pending":true,"bytes":12u64<<20})
                } else if let Some(code) = self.issue {
                    status = 400;
                    json!({"code":code})
                } else {
                    let file = if self.count("archive.create") > 0 {
                        "bundle"
                    } else {
                        "members"
                    };
                    self.ready.clone().unwrap_or_else(|| json!({"job":"remote","executed":true,"stage":STAGE,"artifact":format!("{STAGE}/{file}"),"bytes":54u64<<20}))
                }
            }
            "sftp.stat" if path == STAGE || path == format!("{STAGE}/members") => {
                json!({"kind":"directory"})
            }
            "sftp.stat" if path.starts_with(&format!("{STAGE}/bundle")) => {
                json!({"kind":"file","size":55u64<<20})
            }
            "sftp.stat" => {
                if let Some(kind) = self.existing.get(path) {
                    json!({"kind":kind})
                } else {
                    status = 404;
                    json!({"code":if self.missing_method {"METHOD_NOT_FOUND"}else{"SSH_FILE_NOT_FOUND"}})
                }
            }
            "sftp.list.close" => {
                assert_eq!(req["cursor"], "local");
                json!({})
            }
            "sftp.list" => {
                assert_eq!(req["cursor"], "local");
                assert!(req.get("page").is_none());
                let relative = path.strip_prefix(&format!("{STAGE}/members")).unwrap();
                let items = self
                    .listings
                    .get(relative)
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let offset = req["offset"].as_u64().unwrap() as usize;
                let end = (offset + 767).min(items.len());
                json!({"entries":items[offset..end],"truncated":end<items.len()})
            }
            "sftp.chmod" => {
                assert!(path.starts_with(&format!("{STAGE}/bundle")));
                assert_eq!(req["mode"], 0o600);
                json!({})
            }
            "sftp.rename" => {
                assert!(path.starts_with(&format!("{STAGE}/")));
                assert!(req["destination"].as_str().unwrap().starts_with("/dest/"));
                assert_eq!(req["overwrite"], self.overwrite);
                if self.late_conflict && self.count(rpc) == 2 {
                    status = 409;
                    json!({"code":"SSH_FILE_EXISTS"})
                } else if self.rename_failed {
                    status = 409;
                    json!({"code":"OPERATION_OUTCOME_UNKNOWN"})
                } else {
                    json!({})
                }
            }
            "archive.job.close" => {
                assert_eq!(req, &json!({"handle":"fixture","job":"remote"}));
                if self.cleanup_failed {
                    status = 409;
                    json!({"code":UNKNOWN.1})
                } else {
                    json!({"pending": if self.count("sftp.stat") > 0 {self.count(rpc)==1} else {self.cancel_pending}})
                }
            }
            _ => panic!("unexpected RPC {rpc}"),
        };
        Ok((status, body))
    }
}

fn job() -> Value {
    json!({"handle":"fixture","id":"local"})
}

fn extract() -> Value {
    json!({"handle":"fixture","operation":"extract","format":"zip","destination":"/dest","archive":"/input.zip"})
}

fn entry(name: &str, kind: &str) -> Value {
    json!({"name":name,"kind":kind,"mode":0o644,"size":42u64<<20})
}

#[test]
fn routing_and_direct_transfer() {
    let host = Fixture::default();
    let mut service = Service::default();
    for (method, input) in [
        (
            "transfer.start",
            json!({"handle":"fixture","targetHandle":"other","method":"auto","path":"/file","destination":"/target"}),
        ),
        ("transfer.poll", job()),
        ("transfer.close", job()),
        ("shell.open", json!({"handle":"fixture","cols":80})),
        (
            "sftp.stage.path",
            json!({"handle":"fixture","path":"/","kind":"copy"}),
        ),
        ("sftp.readlink", json!({"handle":"fixture","path":"/link"})),
        (
            "sftp.stage.close",
            json!({"handle":"fixture","path":"/candidate"}),
        ),
        (
            "sftp.symlink",
            json!({"handle":"fixture","path":"/link","target":"/file"}),
        ),
    ] {
        let result = service.run(&host, method, input.clone()).unwrap();
        assert_eq!(result, (200, input));
        assert_eq!(host.count(method), 1);
    }
    let calls = host.calls.borrow().len();
    for (method, input) in [
        ("ssh.state", json!({})),
        (
            "sftp.stage.close",
            json!({"handle":"fixture","path":"/file","recursive":true}),
        ),
        ("sftp.stage.close", job()),
        ("archive.create", job()),
        ("shell.exec", job()),
        (
            "transfer.poll",
            json!({"handle":"fixture","id":"local","password":"invalid"}),
        ),
        (
            "transfer.start",
            json!({"handle":"fixture","targetHandle":"","method":"auto","path":"/a","destination":"/b"}),
        ),
        ("transfer.close", json!({"handle":"fixture","id":3})),
    ] {
        assert_eq!(service.run(&host, method, input), Err(BAD));
    }
    assert_eq!(host.calls.borrow().len(), calls);
    assert_eq!(
        service.dispatch(&host, "http.handle", json!({})),
        Err(NOT_FOUND)
    );
}

#[test]
fn stop_releases_only_outstanding_samples_even_before_first_result() {
    for action in [
        "pending",
        "failed-close",
        "ssh.close",
        "status.close",
        "finished",
    ] {
        let mut host = Fixture {
            status: Some(json!({"status":202,"body":{}})),
            ..Default::default()
        };
        let mut service = Service::default();
        for _ in 0..2 {
            service.run(&host, "status.poll", job()).unwrap();
        }
        assert!(service.samples.is_empty());
        assert_eq!(service.pending_samples.len(), 1);
        match action {
            "failed-close" => host.fail_sample_close = true,
            "pending" => (),
            "finished" => {
                host.status = Some(json!({"status":200,"body":{"timestamp":1}}));
                // An aged sample maps to 202 locally but the SSH task is over.
                assert_eq!(service.run(&host, "status.poll", job()).unwrap().0, 202);
            }
            method => {
                service.run(&host, method, job()).unwrap();
            }
        }
        service.dispatch(&host, "plugin.stop", json!({})).unwrap();
        assert_eq!(
            host.count("status.close"),
            usize::from(!matches!(action, "ssh.close" | "finished"))
        );
        assert_eq!(service.cleanup_unconfirmed, action == "failed-close");
        assert!(service.pending_samples.is_empty());
    }
}

#[test]
fn lost_sample_reply_triggers_cleanup_and_stop_retries_failed_close() {
    let mut host = Fixture {
        fail_sample_close: true,
        ..Default::default()
    };
    let mut service = Service::default();
    assert_eq!(service.run(&host, "status.poll", job()), Err(INTERNAL));
    assert_eq!(host.count("status.close"), 1);
    host.fail_sample_close = false;
    service.dispatch(&host, "plugin.stop", json!({})).unwrap();
    assert_eq!(host.count("status.close"), 2);
    assert!(!service.cleanup_unconfirmed);
}

#[test]
fn interrupted_poll_closes_the_previously_accepted_sample() {
    for code in ["SSH_OPERATION_CANCELLED", "SSH_CONNECTION_CLOSED"] {
        let mut host = Fixture {
            status: Some(json!({"status":202,"body":{}})),
            ..Default::default()
        };
        let mut service = Service::default();
        service.run(&host, "status.poll", job()).unwrap();
        host.status = Some(json!({"status":409,"body":{"code":code}}));
        assert_eq!(service.run(&host, "status.poll", job()).unwrap().0, 409);
        assert_eq!(host.count("status.close"), 1, "{code}");
        assert!(service.pending_samples.is_empty());
    }
}

#[test]
fn status_pending_invalid_and_close() {
    let mut host = Fixture::default();
    let mut service = Service::default();
    host.status = Some(json!({"status":202,"body":{"pending":true}}));
    assert_eq!(
        service.run(&host, "status.poll", job()),
        Ok((202, json!({"pending":true})))
    );
    host.status = Some(json!({"status":200,"body":{"sample":"invalid"}}));
    assert_eq!(
        service.run(&host, "status.poll", job()),
        Err(Problem(502, "SSH_TOOLS_STATUS_UNAVAILABLE"))
    );
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let sample = |at: u64, rx: u64| {
        json!({"status":200,"body":{"timestamp":at,
            "sample":format!("__MEMORY__\nMemTotal: 42 kB\n__CPU__\ncpu 1 2 3 4\n__NET__\neth0: {rx} 0 0 0 0 0 0 0 42")
        }})
    };
    host.status = Some(sample(now - 2000, 100));
    let (_, first) = service.run(&host, "status.poll", job()).unwrap();
    assert_eq!(first["timestamp"], now - 2000);
    assert!(service.samples.contains_key("fixture"));
    assert_eq!(host.calls.borrow()[0]["input"], json!({"handle":"fixture"}));
    host.status = Some(sample(now - 1000, 150));
    let (_, next) = service.run(&host, "status.poll", job()).unwrap();
    assert_eq!(next["netRxRate"], 50.0);
    service.run(&host, "status.close", job()).unwrap();
    assert_eq!(host.count("status.close"), 1);
    assert!(service.samples.is_empty());
    host.status = Some(sample(now, 200));
    let (_, reopened) = service.run(&host, "status.poll", job()).unwrap();
    assert!(reopened["netRxRate"].is_null());
    host.status = Some(json!({"status":504,"body":{"code":"SSH_STATUS_UNAVAILABLE"}}));
    assert_eq!(
        service.run(&host, "status.poll", job()).unwrap(),
        (504, json!({"code":"SSH_TOOLS_STATUS_UNAVAILABLE"}))
    );
    assert!(service.samples.is_empty());
    host.status = Some(sample(now, 250));
    service.run(&host, "status.poll", job()).unwrap();
    host.status = Some(sample(now - 60000, 0));
    assert_eq!(service.run(&host, "status.poll", job()).unwrap().0, 202);
    assert!(service.samples.is_empty());
    host.status = Some(sample(now, 300));
    service.run(&host, "status.poll", job()).unwrap();
    service.run(&host, "ssh.close", job()).unwrap();
    assert!(service.samples.is_empty());
}

#[test]
fn archive_rpc() {
    let paths: Vec<_> = (0..5001).map(|i| format!("/source/f{i}")).collect();
    for format in ["zip", "tar.gz", "tar.bz2"] {
        let host = Fixture::default();
        let mut service = Service::default();
        let mut args = json!({"handle":"fixture","operation":"create","format":format,"destination":format!("/dest/archive.{format}"),"paths":paths[..3000],"more":true});
        if format == "zip" {
            args["password"] = json!("fixture-password");
        }
        let started = service.run(&host, "archive.start", args).unwrap();
        assert_eq!(started, (200, json!({"id":"local"})));
        assert_eq!(
            service.run(&host, "archive.poll", job()),
            Err(Problem(400, "SSH_TOOLS_INVALID_REQUEST"))
        );
        let mut more = job();
        more["paths"] = json!(paths[3000..]);
        more["more"] = json!(false);
        assert_eq!(service.run(&host, "archive.append", more).unwrap(), started);
        host.finish(&mut service).unwrap();
        assert_eq!(host.count("sftp.rename"), 1);
        assert_eq!(host.count("archive.job.close"), 2);
        let calls = host.calls.borrow();
        assert_eq!(calls[1]["input"]["format"], format);
        assert_eq!(
            calls[1]["input"]["password"] == "fixture-password",
            format == "zip"
        );
        assert_eq!(calls[1]["input"]["paths"], json!(paths[..3000]));
        assert_eq!(calls[2]["input"]["paths"], json!(paths[3000..]));
    }
}

#[test]
fn paged_metadata_and_checkpoint_progress() {
    for count in [1u64, 2, 5001] {
        let mut host = Fixture::default();
        let mut service = Service::default();
        host.listings
            .insert("".into(), vec![entry("dir", "directory")]);
        host.listings.insert(
            "/dir".into(),
            (0..count)
                .map(|i| entry(&format!("file{i}"), "file"))
                .collect(),
        );
        let mut args = extract();
        args["format"] = json!("tar.gz");
        args["archive"] = json!("/input.tar.gz");
        service.run(&host, "archive.start", args).unwrap();
        let (_, pending) = service.run(&host, "archive.poll", job()).unwrap();
        assert_eq!(pending["bytes"], 12u64 << 20);
        assert_eq!(pending["state"], "running");
        let result = host.finish(&mut service).unwrap();
        assert_eq!(result["completedItems"], count + 1);
        assert_eq!(result["bytes"], (count * 42).max(54) << 20);
        assert_eq!(host.count("sftp.rename"), 1);
        assert_eq!(host.count("sftp.list"), 1 + count.div_ceil(767) as usize);
    }
}

#[test]
fn rejected_entry_closes_remaining_directory_pages() {
    let mut host = Fixture::default();
    let mut service = Service::default();
    host.listings
        .insert("".into(), vec![entry("../bad", "file"); 768]);
    service.run(&host, "archive.start", extract()).unwrap();
    assert_eq!(host.finish(&mut service), Err(UNSAFE));
    assert_eq!(host.count("sftp.list"), 1);
    assert_eq!(host.count("sftp.list.close"), 1);
    assert_eq!(host.count("sftp.rename"), 0);
}

#[test]
fn unrelated_not_found_never_authorizes_publication() {
    let mut host = Fixture {
        missing_method: true,
        ..Default::default()
    };
    host.listings.insert("".into(), vec![entry("file", "file")]);
    let mut service = Service::default();
    service.run(&host, "archive.start", extract()).unwrap();
    assert_eq!(
        host.finish(&mut service),
        Err(Problem(502, "SSH_TOOLS_ARCHIVE_FAILED"))
    );
    assert_eq!(host.count("sftp.rename"), 0);
    assert_eq!(host.count("archive.job.close"), 2);
}

#[test]
fn conflicts_are_checked_before_any_rename() {
    for (entries, existing, expected) in [
        (
            vec![entry("good", "file"), entry("../bad", "file")],
            None,
            UNSAFE,
        ),
        (
            vec![entry("same", "file"), entry("same", "file")],
            None,
            UNSAFE,
        ),
        (vec![entry("link", "link")], None, UNSAFE),
        (
            vec![entry("dir", "directory")],
            Some(("/dest/dir", "link")),
            UNSAFE,
        ),
        (
            vec![entry("good", "file"), entry("old", "file")],
            Some(("/dest/old", "file")),
            Problem(409, "SSH_TOOLS_FILE_EXISTS"),
        ),
    ] {
        let mut host = Fixture::default();
        let mut service = Service::default();
        host.listings.insert("".into(), entries);
        if let Some((path, kind)) = existing {
            host.existing.insert(path.into(), kind.into());
        }
        service.run(&host, "archive.start", extract()).unwrap();
        assert_eq!(host.finish(&mut service), Err(expected));
        assert_eq!(host.count("sftp.rename"), 0);
        assert_eq!(host.count("archive.job.close"), 2);
    }
}

#[test]
fn malformed_ready_only_releases_the_original_job() {
    for (job, stage, artifact) in [
        ("other", STAGE, "/dest/private-job/members"),
        ("remote", "/other/job", "/other/job/members"),
        ("remote", STAGE, "/dest/foreign/members"),
        ("remote", STAGE, "/dest/private-job/../members"),
        ("remote", STAGE, ""),
    ] {
        let host = Fixture {
            ready: Some(
                json!({"job":job,"executed":true,"stage":stage,"artifact":artifact,"bytes":1}),
            ),
            ..Default::default()
        };
        let mut service = Service::default();
        service.run(&host, "archive.start", extract()).unwrap();
        assert_eq!(host.finish(&mut service), Err(UNKNOWN));
        assert_eq!(host.count("sftp.stat"), 0);
        assert_eq!(host.count("sftp.rename"), 0);
        assert_eq!(host.count("archive.job.close"), 1);
    }
}

#[test]
fn remote_failure_never_replays() {
    for (upstream, expected) in [
        (
            "SSH_ARCHIVE_TOOL_MISSING",
            Problem(400, "SSH_TOOLS_ARCHIVE_TOOL_MISSING"),
        ),
        (
            "SSH_ARCHIVE_PASSWORD_REQUIRED",
            Problem(400, "SSH_TOOLS_ARCHIVE_PASSWORD_REQUIRED"),
        ),
        (
            "SSH_ARCHIVE_PASSWORD_INVALID",
            Problem(400, "SSH_TOOLS_ARCHIVE_PASSWORD_INVALID"),
        ),
        ("SSH_ARCHIVE_UNSAFE", UNSAFE),
        (
            "SSH_ARCHIVE_FAILED",
            Problem(502, "SSH_TOOLS_ARCHIVE_FAILED"),
        ),
        (UNKNOWN.1, UNKNOWN),
    ] {
        let host = Fixture {
            issue: Some(upstream),
            ..Default::default()
        };
        let mut service = Service::default();
        service.run(&host, "archive.start", extract()).unwrap();
        let result = host.finish(&mut service);
        assert_eq!(host.count("archive.extract"), 1);
        assert_eq!(host.count("sftp.list"), 0);
        assert_eq!(
            host.count("archive.job.close"),
            usize::from(expected == UNKNOWN)
        );
        assert_eq!(result, Err(expected));
    }
}

#[test]
fn overwrite_existing_member_and_report_uncertain_mutation() {
    for (rename_failed, cleanup_failed) in [(true, false), (false, true), (false, false)] {
        let mut host = Fixture {
            rename_failed,
            cleanup_failed,
            overwrite: true,
            ..Default::default()
        };
        let mut service = Service::default();
        host.listings
            .insert("".into(), vec![entry("dir", "directory")]);
        host.listings
            .insert("/dir".into(), vec![entry("a", "file")]);
        host.existing.insert("/dest/dir".into(), "directory".into());
        host.existing.insert("/dest/dir/a".into(), "file".into());
        let mut args = extract();
        args["overwrite"] = json!(true);
        service.run(&host, "archive.start", args).unwrap();
        let result = host.finish(&mut service);
        if rename_failed || cleanup_failed {
            assert_eq!(result, Err(UNKNOWN));
        } else {
            assert_eq!(result.unwrap()["currentFile"], "/dest/dir/a");
        }
        assert_eq!(host.count("sftp.rename"), 1);
        assert!(host.count("archive.job.close") > 0);
        assert_eq!(service.cleanup_unconfirmed, cleanup_failed);
    }
}

#[test]
fn cancellation_is_bound_to_the_handle_and_stop_releases_jobs() {
    for pending in [true, false] {
        let mut host = Fixture {
            cancel_pending: pending,
            ..Default::default()
        };
        let mut service = Service::default();
        service.run(&host, "archive.start", extract()).unwrap();
        assert_eq!(
            service.run(
                &host,
                "archive.close",
                json!({"handle":"other","id":"local"})
            ),
            Err(UNKNOWN)
        );
        let (_, result) = service.run(&host, "archive.close", job()).unwrap();
        if pending {
            assert_eq!(result["state"], "pending");
            assert!(service.archives.contains_key("local"));
            assert!(service.run(&host, "archive.poll", job()).is_err());
            assert_eq!(host.count("archive.poll"), 0);
            assert_eq!(
                service.run(&host, "archive.close", job()).unwrap().1["state"],
                "pending"
            );
            host.cancel_pending = false;
            assert_eq!(
                service.run(&host, "archive.close", job()).unwrap().1["state"],
                "closed"
            );
            assert_eq!(host.count("archive.job.close"), 3);
        } else {
            assert_eq!(result["state"], "closed");
            assert_eq!(host.count("archive.job.close"), 1);
        }
        assert!(service.archives.is_empty());
        assert!(!service.cleanup_unconfirmed);
    }
    for stop in [true, false] {
        let host = Fixture::default();
        let mut service = Service::default();
        service.run(&host, "archive.start", extract()).unwrap();
        if stop {
            service.dispatch(&host, "plugin.stop", json!({})).unwrap();
        } else {
            service.run(&host, "ssh.close", job()).unwrap();
        }
        assert!(service.archives.is_empty());
        assert_eq!(host.count("archive.job.close"), 1);
    }
}

#[test]
fn pending_cancel_preserves_cleanup_failure_and_lost_ready_uncertainty() {
    for lost_reply in [true, false] {
        let mut host = Fixture {
            cancel_pending: true,
            issue: Some(UNKNOWN.1),
            ..Default::default()
        };
        let mut service = Service::default();
        service.run(&host, "archive.start", extract()).unwrap();
        if lost_reply {
            service.run(&host, "archive.poll", job()).unwrap();
            assert_eq!(service.run(&host, "archive.poll", job()), Err(UNKNOWN));
        }
        let close = |s: &mut Service, h: &Fixture| s.run(h, "archive.close", job()).unwrap().1;
        assert_eq!(close(&mut service, &host)["state"], "pending");
        host.cancel_pending = false;
        host.cleanup_failed = !lost_reply;
        assert_eq!(close(&mut service, &host)["state"], "unknown");
        assert!(service.archives.is_empty());
        assert_eq!(host.count("archive.job.close"), 2);
        assert_eq!(service.cleanup_unconfirmed, host.cleanup_failed);
        assert_eq!(host.count("archive.extract"), 1);
    }
}

#[test]
fn cancellation_during_stage_cleanup_reports_actual_publication() {
    for late_conflict in [false, true] {
        let mut host = Fixture {
            late_conflict,
            ..Default::default()
        };
        host.listings
            .insert("".into(), vec![entry("a", "file"), entry("b", "file")]);
        let mut service = Service::default();
        service.run(&host, "archive.start", extract()).unwrap();
        while host.count("archive.job.close") == 0 {
            let (_, data) = service.run(&host, "archive.poll", job()).unwrap();
            assert_eq!(data["state"], "running");
        }
        let (_, result) = service.run(&host, "archive.close", job()).unwrap();
        assert_eq!(
            result["state"],
            if late_conflict {
                "partial"
            } else {
                "completed"
            }
        );
        assert_eq!(result["completedItems"], if late_conflict { 1 } else { 2 });
        assert_eq!(host.count("sftp.rename"), 2);
        assert_eq!(host.count("archive.job.close"), 2);
        assert!(service.archives.is_empty());
    }
}

#[test]
fn reuse_requires_confirmed_archive_cleanup() {
    for (pending, failed) in [(false, false), (true, false), (false, true)] {
        let host = Fixture {
            cancel_pending: pending,
            cleanup_failed: failed,
            ..Default::default()
        };
        let mut plugin = PLUGIN.lock().unwrap();
        let service = &mut plugin.tools;
        service.samples.insert("fixture".into(), Default::default());
        service.run(&host, "archive.start", extract()).unwrap();
        service.dispatch(&host, "plugin.stop", json!({})).unwrap();
        drop(plugin);
        assert_eq!(reset(), !pending && !failed);
        assert_eq!(host.count("archive.job.close"), 1);
        let state = &PLUGIN.lock().unwrap().tools;
        assert!(state.samples.is_empty() && state.archives.is_empty());
    }
    // A normal close can finish before stop. A lost ready reply leaves
    // the publication unknown even if SSH then confirms cancellation.
    for failed in [true, false] {
        let host = Fixture {
            issue: Some(UNKNOWN.1),
            cleanup_failed: failed,
            ..Default::default()
        };
        let mut plugin = PLUGIN.lock().unwrap();
        let service = &mut plugin.tools;
        service.run(&host, "archive.start", extract()).unwrap();
        assert_eq!(host.finish(service), Err(UNKNOWN));
        service.dispatch(&host, "plugin.stop", json!({})).unwrap();
        drop(plugin);
        assert_eq!(reset(), !failed);
        assert_eq!(host.count("archive.job.close"), 1);
    }
    let host = Fixture::default();
    PLUGIN
        .lock()
        .unwrap()
        .tools
        .run(&host, "archive.start", extract())
        .unwrap();
    assert!(!reset(), "reset cannot cancel a job without host callbacks");
    assert_eq!(host.count("archive.job.close"), 0);

    let mut plugin = PLUGIN.lock().unwrap();
    let service = &mut plugin.tools;
    service.pending_samples.insert("fixture".into());
    assert!(!reset(), "a busy service cannot be reused");
    drop(plugin);
    assert!(!reset(), "reset cannot release a pending sample");
    assert_eq!(host.count("status.close"), 0);
}

#[test]
fn tool_operations_are_bound_to_their_own_session() {
    let host = Fixture::default();
    let mut service = Service::default();
    for id in ["one", "two"] {
        service.dials.sessions.insert(
            id.into(),
            api::Session {
                handle: "fixture".into(),
                ..Default::default()
            },
        );
    }
    let tool = |method: &str, input: Value| json!({"method":method,"input":input});
    let dispatch = |service: &mut Service, method: &str, input: Value| {
        service.dispatch(&host, "rpc.handle", tool(method, input))
    };
    assert_eq!(dispatch(&mut service,"transfer.start",json!({"sessionId":"one","targetSessionId":"two","method":"auto","path":"/a","destination":"/b"})).unwrap()["body"]["state"],"unavailable");
    assert!(host.calls.borrow().is_empty());
    let mut input = extract();
    input.as_object_mut().unwrap().remove("handle");
    input["sessionId"] = json!("one");
    let started = dispatch(&mut service, "archive.start", input).unwrap();
    assert_eq!(started["status"], 202);
    let id = &started["body"]["operationId"];
    assert!(id.is_string());
    assert_eq!(
        dispatch(
            &mut service,
            "operation.poll",
            json!({"sessionId":"two","operationId":id})
        ),
        Err(BAD)
    );
    let result = dispatch(&mut service, "operation.close", json!({"operationId":id})).unwrap();
    assert_eq!(result["body"]["state"], "closed");
    assert!(service.operations.is_empty());
    assert_eq!(
        dispatch(&mut service, "operation.poll", json!({"operationId":id})),
        Err(NOT_FOUND)
    );
    assert_eq!(
        dispatch(
            &mut service,
            "file.stat",
            json!({"handle":"fixture","sessionId":"one"})
        ),
        Err(BAD)
    );
}
