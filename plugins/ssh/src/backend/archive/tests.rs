use super::*;
use russh::ChannelMsg;
use std::{fs, path::Path, process::Stdio};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::{sleep, timeout},
};

/// Exercise the same channel protocol through local pipes in temporary
/// directories. util-linux script supplies a real PTY without a transcript.
pub(super) struct Local {
    child: Child,
    stdout: bool,
    stderr: bool,
    tty: bool,
    secret: Zeroizing<Vec<u8>>,
    observed: Vec<u8>,
}

impl Local {
    pub(super) fn open(root: &Path, command: String, tty: bool) -> Self {
        let mut cmd = if tty {
            let mut cmd = Command::new("script");
            cmd.args(["-qef", "-E", "never", "-c", &command, "/dev/null"]);
            cmd
        } else {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", &command]);
            cmd
        };
        let child = cmd
            .kill_on_drop(true)
            .current_dir(root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("SHELL", "/bin/sh")
            .env("HOME", root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        Self {
            child,
            stdout: true,
            stderr: true,
            tty,
            secret: Zeroizing::new(Vec::new()),
            observed: Vec::new(),
        }
    }

    pub(super) fn eof(&mut self) {
        self.child.stdin.take();
    }

    pub(super) async fn write(&mut self, data: &[u8]) -> Result<()> {
        if self.tty {
            self.secret.clear();
            self.secret
                .extend_from_slice(data.strip_suffix(b"\n").unwrap());
        }
        self.child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(data)
            .await
            .map_err(|_| FAILED)
    }

    pub(super) async fn wait(&mut self) -> Option<ChannelMsg> {
        let mut out = [0; 509];
        let mut err = [0; 29];
        while self.stdout || self.stderr {
            tokio::select! {
                read = self.child.stdout.as_mut().unwrap().read(&mut out), if self.stdout => {
                    let n = read.unwrap();
                    if n == 0 {
                        self.stdout = false;
                        continue;
                    }
                    if self.tty {
                        self.observed.extend_from_slice(&out[..n]);
                        if !self.secret.is_empty() {
                            let echoed = self.observed.windows(self.secret.len())
                                .any(|p| p == self.secret.as_slice());
                            assert!(!echoed, "PTY echoed password");
                        }
                    }
                    return Some(ChannelMsg::Data { data: out[..n].to_vec().into() });
                }
                read = self.child.stderr.as_mut().unwrap().read(&mut err), if self.stderr => {
                    let n = read.unwrap();
                    if n == 0 {
                        self.stderr = false;
                        continue;
                    }
                    return Some(ChannelMsg::ExtendedData { data: err[..n].to_vec().into(), ext: 1 });
                }
            }
        }
        let status = self.child.wait().await.unwrap();
        Some(ChannelMsg::ExitStatus {
            exit_status: status.code()? as u32,
        })
    }
}

async fn call(archives: &mut Archives, root: &Path, method: &str, input: Value) -> Result<Value> {
    timeout(Duration::from_secs(25), async {
        loop {
            let (_, data) = archives
                .dispatch(Endpoint::Local(root.to_owned()), method, input.clone())
                .await?;
            if data["pending"] != true {
                return Ok(data);
            }
            sleep(Duration::from_millis(4)).await;
        }
    })
    .await
    .expect("local archive timed out")
}

async fn run(archives: &mut Archives, root: &Path, method: &str, input: Value) -> Result<Value> {
    let job = call(archives, root, method, input).await?;
    call(archives, root, "archive.poll", job).await
}

async fn release(archives: &mut Archives, root: &Path, result: &Value) {
    let stage = result["stage"].as_str().unwrap();
    call(archives, root, "archive.stage.close", json!({"path":stage}))
        .await
        .unwrap();
    assert!(!Path::new(stage).exists());
    assert!(archives.jobs.is_empty());
}

#[tokio::test]
async fn local_tools_round_trip() {
    for (format, encrypted) in [
        ("zip", false),
        ("tar.gz", false),
        ("tar.bz2", false),
        ("zip", true),
    ] {
        if encrypted && !cfg!(target_os = "linux") {
            continue;
        }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let mut jobs = Archives::default();
        let dir = root.join("- [abc] '私有' $HOME");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(" file"), "contents").unwrap();
        fs::write(root.join(".hidden"), "").unwrap();
        let destination = root.join(format!("bundle.{format}"));
        let password = if encrypted {
            format!("{} 空格 ' \" $", crate::token())
        } else {
            String::new()
        };
        let create = json!({"paths":[dir,root.join(".hidden")],"destination":destination,"format":format,"password":password});
        let data = run(&mut jobs, root, "archive.create", create)
            .await
            .unwrap();
        let stage = Path::new(data["stage"].as_str().unwrap());
        fs::rename(stage.join(format!("packed.{format}")), &destination).unwrap();
        release(&mut jobs, root, &data).await;
        let mut extract = json!({"destination":root,"format":format,"archive":destination});
        if encrypted {
            assert_eq!(
                run(&mut jobs, root, "archive.extract", extract.clone()).await,
                Err(PASSWORD_REQUIRED)
            );
            extract["password"] = json!("incorrect");
            assert_eq!(
                run(&mut jobs, root, "archive.extract", extract.clone()).await,
                Err(BAD_PASSWORD)
            );
            extract["password"] = json!(password);
        }
        let data = run(&mut jobs, root, "archive.extract", extract)
            .await
            .unwrap();
        let output = Path::new(data["stage"].as_str().unwrap()).join("output");
        assert_eq!(
            fs::read_to_string(output.join(dir.file_name().unwrap()).join(" file")).unwrap(),
            "contents"
        );
        assert!(output.join(".hidden").is_file());
        release(&mut jobs, root, &data).await;
    }
}

#[test]
fn rejects_unsafe_members_before_extracting() {
    for names in [
        vec!["../outside"],
        vec!["/outside"],
        vec!["d/../a"],
        vec!["a", "a"],
        vec!["a/b", "a"],
        vec!["a", "a/b"],
        vec!["a^Jb"],
        vec!["a\\b"],
        vec!["archive.zip"],
        vec!["C:/file"],
    ] {
        let mut listing = listing::Listing::default();
        listing
            .zip_header(
                "Archive:  snapshot.zip",
                &format!(
                    "Zip file size: 425 bytes, number of entries: {}",
                    names.len()
                ),
            )
            .unwrap();
        let check = names
            .iter()
            .try_for_each(|name| {
                listing.push(
                    &format!("-rw-r--r--  3.0 unx   9 bx  9 stor 20260101.000000 {name}"),
                    "/archive.zip",
                )
            })
            .and_then(|_| listing.finish());
        assert_eq!(check, Err(UNSAFE), "{names:?}");
    }
    for mode in [
        "lrwxrwxrwx",
        "hrw-------",
        "prw-------",
        "crw-------",
        "-rwsr-xr-x",
    ] {
        let mut listing = listing::Listing::default();
        assert_eq!(
            listing.push(&format!("{mode} 0/0   4 2026-01-01 15:30 \"entry\""), ""),
            Err(UNSAFE)
        );
    }
    let mut listing = listing::Listing::default();
    listing
        .push(
            r#"-rw------- 0/0   4 2026-01-01 15:30 "./\346\265\213\350\257\225""#,
            "",
        )
        .unwrap();
    assert_eq!(
        listing.push(r#"-rw------- 0/0   4 2026-01-01 15:30 "测试""#, ""),
        Err(UNSAFE)
    );
}

#[tokio::test]
async fn batches_and_lost_ready_reply() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut jobs = Archives::default();
    let paths: Vec<_> = (0..4097)
        .map(|i| root.join(format!("{}-{i}", "path".repeat(12))))
        .collect();
    for path in &paths {
        fs::write(path, []).unwrap()
    }
    fs::File::options()
        .write(true)
        .open(&paths[0])
        .unwrap()
        .set_len(33 << 20)
        .unwrap();
    let destination = root.join("bundle.tar.gz");
    let input =
        json!({"format":"tar.gz","destination":destination,"paths":paths[..2000],"more":true});
    let id = call(&mut jobs, root, "archive.create", input)
        .await
        .unwrap();
    let append = json!({"job":id["job"],"more":false,"paths":paths[2000..]});
    assert_eq!(
        call(&mut jobs, root, "archive.append", append)
            .await
            .unwrap(),
        id
    );
    let data = call(&mut jobs, root, "archive.poll", id.clone())
        .await
        .unwrap();
    assert!(data["bytes"].as_u64().unwrap() > 32 << 20);
    let stage = Path::new(data["stage"].as_str().unwrap());
    fs::rename(stage.join("packed.tar.gz"), &destination).unwrap();
    call(&mut jobs, root, "archive.cancel.close", id)
        .await
        .unwrap();
    assert!(!stage.exists());
    let data = run(
        &mut jobs,
        root,
        "archive.extract",
        json!({"archive":destination,"destination":root,"format":"tar.gz"}),
    )
    .await
    .unwrap();
    let output = Path::new(data["stage"].as_str().unwrap()).join("output");
    assert_eq!(fs::read_dir(&output).unwrap().count(), paths.len());
    assert_eq!(
        output
            .join(paths[0].file_name().unwrap())
            .metadata()
            .unwrap()
            .len(),
        33 << 20
    );
    release(&mut jobs, root, &data).await;
}

#[tokio::test]
async fn reject_invalid_requests_and_cancel_batches() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut jobs = Archives::default();
    let source = root.join("note");
    fs::write(&source, b"kept").unwrap();
    let create = json!({"handle":"fixture", "paths":[source],"destination":root.join("out.zip"), "format":"zip", "more":true, "overwrite":false});
    for (field, value) in [
        ("paths", json!([])),
        ("paths", json!([source, source])),
        ("paths", json!([source, "/other/item"])),
        ("paths", json!(["/a/../b"])),
        ("paths", json!(["/file\nname"])),
        ("destination", json!(source)),
        ("destination", json!(source.join("out.zip"))),
        ("format", json!("unknown")),
        ("command", json!("unsupported")),
    ] {
        let mut invalid = create.clone();
        invalid[field] = value;
        assert_eq!(
            call(&mut jobs, root, "archive.create", invalid).await,
            Err(UNSAFE)
        );
    }
    let job = call(&mut jobs, root, "archive.create", create.clone())
        .await
        .unwrap();
    let repeated = json!({"job":job["job"],"paths":[source],"more":false});
    assert_eq!(
        call(&mut jobs, root, "archive.append", repeated).await,
        Err(UNSAFE)
    );
    let job = call(&mut jobs, root, "archive.create", create.clone())
        .await
        .unwrap();
    call(&mut jobs, root, "archive.cancel.close", job)
        .await
        .unwrap();
    let mut immediate = create;
    immediate["more"] = json!(false);
    let job = call(&mut jobs, root, "archive.create", immediate)
        .await
        .unwrap();
    call(&mut jobs, root, "archive.cancel.close", job)
        .await
        .unwrap();
    call(
        &mut jobs,
        root,
        "archive.stage.close",
        json!({"path":source}),
    )
    .await
    .unwrap();
    assert_eq!(fs::read(&source).unwrap(), b"kept");
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    assert!(jobs.jobs.is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn native_tools_reject_links_without_publishing() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let symlink = root.join("link");
    fs::write(root.join("original"), "original").unwrap();
    std::os::unix::fs::symlink("original", &symlink).unwrap();
    let mut jobs = Archives::default();
    for format in ["zip", "tar.gz"] {
        let request = json!({"paths":[symlink],"format":format,"destination":root.join(format!("out.{format}"))});
        assert_eq!(
            run(&mut jobs, root, "archive.create", request).await,
            Err(UNSAFE)
        );
    }
    assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    assert!(jobs.jobs.is_empty());
}

#[tokio::test]
async fn new_requests_cannot_consume_another_jobs_pending_close_result() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for stage_ready in [true, false] {
        let mut archives = Archives::default();
        let progress = Arc::new(Progress {
            stage: "/stage".into(),
            bytes: Default::default(),
            ready: AtomicBool::new(stage_ready),
            release: CancellationToken::new(),
        });
        let (finish, wait) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move {
            wait.await.unwrap();
            Err(UNKNOWN)
        });
        archives.jobs.insert(
            "old".into(),
            Job::Running {
                progress: progress.clone(),
                worker,
            },
        );
        let (method, input) = if stage_ready {
            ("archive.stage.close", json!({"path":"/stage"}))
        } else {
            ("archive.cancel.close", json!({"job":"old"}))
        };
        let endpoint = || Endpoint::Local(root.to_owned());
        let (_, reply) = archives
            .dispatch(endpoint(), method, input.clone())
            .await
            .unwrap();
        assert_eq!(reply["pending"], true);
        assert!(progress.release.is_cancelled());
        finish.send(()).unwrap();
        while matches!(archives.jobs.get("old"), Some(Job::Running{worker,..}) if !worker.is_finished())
        {
            tokio::task::yield_now().await;
        }
        let next = json!({"format":"zip","destination":root.join("out.zip"),"paths":[root.join("file")],"more":true});
        let (_, next) = archives
            .dispatch(endpoint(), "archive.create", next)
            .await
            .unwrap();
        assert_eq!(
            archives.dispatch(endpoint(), method, input).await,
            Err(UNKNOWN)
        );
        archives
            .dispatch(endpoint(), "archive.cancel.close", next)
            .await
            .unwrap();
        assert!(archives.jobs.is_empty());
    }
}
