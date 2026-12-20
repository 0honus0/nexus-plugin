use super::*;
use std::{
    fs,
    path::Path,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tokio::process::{Child, Command};
use tokio::time::timeout;

#[test]
fn paths_and_fragment_sizes_are_validated() {
    for path in ["/", "a", "//x", "/x/", "/a/./b", "/a/../b", "/x\0"] {
        assert!(!mutable_path(path));
    }
    assert!(mutable_path("/电影/.文件"));
    for bad in [
        json!({"path":"x","length":CHUNK+1}),
        json!({"path":"x","offset":-1}),
        json!({"path":"x","offset":1u64<<53}),
        json!({"path":"x","follow":"true"}),
    ] {
        assert!(matches!(Request::parse(bad), Err(INVALID)));
    }
    assert_eq!(join("/dir", "../a"), Err(INVALID));
}

// Use OpenSSH over anonymous pipes. No sockets, logins or configured servers.
async fn fixture() -> Option<(Child, channel::Session)> {
    let executable = [
        "/usr/lib/openssh/sftp-server",
        "/usr/libexec/openssh/sftp-server",
        "/usr/libexec/sftp-server",
    ]
    .into_iter()
    .find(|file| Path::new(file).is_file())?;
    let mut server = Command::new(executable)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let io = tokio::io::join(server.stdout.take().unwrap(), server.stdin.take().unwrap());
    let session = channel::Session::start(io).await.unwrap();
    Some((server, session))
}

async fn shutdown(mut server: Child, session: channel::Session) {
    session.close().await.unwrap();
    drop(session);
    timeout(Duration::from_secs(5), server.wait())
        .await
        .unwrap()
        .unwrap();
}

async fn call(fs: &SftpSession, method: &str, args: Value) -> FileResult<Value> {
    let mut args = args;
    let req = if method == "sftp.write" {
        let bytes = args.as_object_mut().unwrap().remove("bytes").unwrap();
        let mut req = Request::parse_operation(method, args)?;
        req.data = serde_json::from_value(bytes).unwrap();
        req
    } else {
        Request::parse_operation(method, args)?
    };
    req.execute(fs, method, &mut HashMap::new()).await
}

#[tokio::test]
async fn offsets_permissions_and_atomic_publication() {
    let Some((server, session)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("目录/new");
    let destination = temp.path().join("published");
    call(
        &session,
        "sftp.mkdir",
        json!({"path":path.parent(),"parents":true}),
    )
    .await
    .unwrap();
    let bytes = vec![9u8; CHUNK];
    let result = call(
        &session,
        "sftp.write",
        json!({"path":path,"exclusive":true,"bytes":bytes}),
    )
    .await
    .unwrap();
    assert_eq!(result["written"], CHUNK);
    assert_eq!(
        call(
            &session,
            "sftp.write",
            json!({"path":path,"exclusive":true,"bytes":[]})
        )
        .await,
        Err(EXISTS)
    );
    call(
        &session,
        "sftp.write",
        json!({"path":path,"offset":CHUNK,"bytes":b"abc"}),
    )
    .await
    .unwrap();
    let mut reads = reads::Reads::default();
    let request = |offset, length| {
        Request::parse_operation(
            "sftp.read",
            json!({"path":path,"offset":offset,"length":length,"cursor":"test"}),
        )
        .unwrap()
    };
    assert_eq!(
        reads.block(&session, &request(CHUNK, 2)).await.unwrap(),
        b"ab"
    );
    assert_eq!(
        reads
            .block(&session, &request(CHUNK + 2, 10))
            .await
            .unwrap(),
        b"c"
    );
    call(&session, "sftp.chmod", json!({"path":path,"mode":0o640}))
        .await
        .unwrap();
    let attrs = call(&session, "sftp.stat", json!({"path":path}))
        .await
        .unwrap();
    assert_eq!(attrs["mode"].as_u64().unwrap() & 0o777, 0o640);
    assert_eq!(attrs["size"], CHUNK + 3);
    assert!(attrs["uid"].is_number());
    fs::write(&destination, "old").unwrap();
    assert_eq!(
        call(
            &session,
            "sftp.rename",
            json!({"path":path,"destination":destination})
        )
        .await,
        Err(EXISTS)
    );
    assert_eq!(fs::read(&destination).unwrap(), b"old");
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 2);
    call(
        &session,
        "sftp.rename",
        json!({"path":path,"destination":destination,"overwrite":true}),
    )
    .await
    .unwrap();
    assert!(!path.exists());
    assert_eq!(fs::read(&destination).unwrap()[CHUNK..], *b"abc");
    shutdown(server, session).await;
}

#[tokio::test]
async fn continuation_requires_an_existing_stage_at_the_exact_offset() {
    let Some((server, session)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("stage");
    let first = json!({"path":path,"offset":0,"exclusive":true,"bytes":b"abc"});
    let next = json!({"path":path,"offset":3,"exclusive":false,"bytes":b"def"});
    call(&session, "sftp.write", first.clone()).await.unwrap();
    fs::rename(&path, temp.path().join("moved")).unwrap();
    assert_eq!(
        call(&session, "sftp.write", next.clone()).await,
        Err(NOT_FOUND)
    );
    assert!(!path.exists());
    assert_eq!(fs::read(temp.path().join("moved")).unwrap(), b"abc");

    for contents in ["ab", "abcd"] {
        fs::write(&path, contents).unwrap();
        assert_eq!(
            call(&session, "sftp.write", next.clone()).await,
            Err(SIZE_MISMATCH)
        );
        assert_eq!(fs::read(&path).unwrap(), contents.as_bytes());
    }

    for flag in ["truncate", "exclusive"] {
        let mut invalid = next.clone();
        invalid[flag] = json!(true);
        assert_eq!(call(&session, "sftp.write", invalid).await, Err(INVALID));
    }
    assert_eq!(call(&session, "sftp.write", first).await, Err(EXISTS));
    fs::write(&path, "abc").unwrap();
    call(&session, "sftp.write", next).await.unwrap();
    assert_eq!(fs::read(path).unwrap(), b"abcdef");
    shutdown(server, session).await;
}

#[tokio::test]
async fn ordered_pages_and_search_do_not_follow_links() {
    let Some((server, session)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("dir");
    fs::create_dir_all(root.join("sub")).unwrap();
    for n in 0..1001 {
        fs::write(root.join(format!("{n:04}")), []).unwrap();
    }
    fs::write(root.join("sub/README"), "hello").unwrap();
    call(
        &session,
        "sftp.symlink",
        json!({"path":root.join("alias"),"target":"sub"}),
    )
    .await
    .unwrap();
    let mut files = Files::default();
    let request = |id: &str, offset: u64| {
        Request::parse_operation(
            "sftp.list",
            json!({"path":root, "offset":offset,"cursor":id}),
        )
        .unwrap()
    };
    let first = listing::page(&session, request("one", 0), &mut files.listings)
        .await
        .unwrap();
    assert_eq!(first["entries"].as_array().unwrap().len(), 1000);
    assert_eq!(first["entries"][0]["name"], "0000");
    assert!(first["entries"][0].get("uid").is_none());
    assert_eq!(first["truncated"], true);
    fs::write(root.join("0000a"), []).unwrap();
    let fresh = listing::page(&session, request("two", 0), &mut files.listings)
        .await
        .unwrap();
    assert_eq!(fresh["entries"][1]["name"], "0000a");
    assert_eq!(files.listings.len(), 2);
    let last = listing::page(&session, request("one", 1000), &mut files.listings)
        .await
        .unwrap();
    assert_eq!(last["entries"][0]["name"], "1000");
    assert_eq!(last["entries"][1]["kind"], "link");
    assert_eq!(last["truncated"], false);
    assert!(!files.listings.contains_key("one"));
    assert_eq!(
        listing::page(&session, request("two", 999), &mut files.listings).await,
        Err(INVALID)
    );
    assert!(files.listings.is_empty());
    listing::page(&session, request("three", 0), &mut files.listings)
        .await
        .unwrap();
    files.close().await;
    assert!(files.listings.is_empty());
    let matches = call(
        &session,
        "sftp.search",
        json!({"path":root,"query":"readme"}),
    )
    .await
    .unwrap();
    assert_eq!(matches["entries"].as_array().unwrap().len(), 1);
    assert_eq!(matches["entries"][0]["relativePath"], "sub/README");
    shutdown(server, session).await;
}

#[tokio::test]
async fn recursive_remove_preserves_link_targets_and_handles_deep_trees() {
    let Some((server, session)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("tree");
    let deep = root.join("d/".repeat(140));
    fs::create_dir_all(&deep).unwrap();
    fs::create_dir(root.join("empty")).unwrap();
    fs::write(deep.join("text"), "payload").unwrap();
    fs::write(temp.path().join("outside"), "outside").unwrap();
    call(
        &session,
        "sftp.symlink",
        json!({"path":root.join("link"),"target":"../outside"}),
    )
    .await
    .unwrap();
    let link = call(&session, "sftp.readlink", json!({"path":root.join("link")}))
        .await
        .unwrap();
    assert_eq!(link["target"], "../outside");
    assert!(call(&session, "sftp.remove", json!({"path":root}))
        .await
        .is_err());
    assert_eq!(fs::read(deep.join("text")).unwrap(), b"payload");
    call(
        &session,
        "sftp.remove",
        json!({"path":root,"recursive":true}),
    )
    .await
    .unwrap();
    assert!(!root.exists());
    assert_eq!(fs::read(temp.path().join("outside")).unwrap(), b"outside");
    shutdown(server, session).await;
}

#[tokio::test]
async fn cleanup_restores_access_to_owned_read_only_directories() {
    let Some((server, session)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("stage");
    let sub = root.join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sub.join("file"), "payload").unwrap();
    for dir in [&sub, &root] {
        chmod(&session, dir.to_str().unwrap(), 0o500).await.unwrap();
    }
    remove_tree(&session, root.to_str().unwrap(), true)
        .await
        .unwrap();
    assert!(!root.exists());
    shutdown(server, session).await;
}

pub(in crate::protocol) struct Cancellation(pub(in crate::protocol) Arc<AtomicBool>);

impl Host for Cancellation {
    fn invoke(&self, method: &std::ffi::CStr, _: Value) -> FileResult<Value> {
        assert_eq!(method, c"request.cancelled");
        Ok(json!({"cancelled":self.0.load(Ordering::Acquire)}))
    }
}

#[tokio::test]
async fn cancellation_interrupts_an_unanswered_packet() {
    let (stream, mut server) = tokio::io::duplex(1024);
    let signal = Arc::new(AtomicBool::new(false));
    let host = Cancellation(signal.clone());
    let peer = tokio::spawn(async move {
        let mut init = [0; 9];
        server.read_exact(&mut init).await.unwrap();
        assert_eq!(init, [0, 0, 0, 5, 1, 0, 0, 0, 3]);
        server
            .write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3])
            .await
            .unwrap();
        let len = server.read_u32().await.unwrap();
        server.read_exact(&mut vec![0; len as usize]).await.unwrap();
        signal.store(true, Ordering::Release);
        let mut rest = vec![];
        server.read_to_end(&mut rest).await.unwrap();
        assert!(rest.is_empty());
    });
    let session = channel::Session::start(stream).await.unwrap();
    let request = Request::parse(json!({"path":"/test"})).unwrap();
    let result = timeout(
        Duration::from_secs(2),
        dispatch(&session, "sftp.stat", request, &host, &mut Files::default()),
    )
    .await
    .unwrap();
    assert_eq!(result, Err(UNKNOWN));
    session.close().await.unwrap();
    drop(session);
    timeout(Duration::from_secs(2), peer)
        .await
        .unwrap()
        .unwrap();
}

#[test]
fn stage_candidates_are_scoped_to_the_requested_directory() {
    let uuid = "00000000-0000-4000-8000-000000000000";
    for (dir, kind) in [("/", "copy"), ("/tmp", "upload")] {
        let candidate = stage_path(&json!({"handle":"h","path":dir,"kind":kind}), uuid).unwrap();
        assert_eq!(Path::new(&candidate).parent(), Some(Path::new(dir)));
    }
    for (dir, kind) in [
        ("relative", "copy"),
        ("/tmp/..", "upload"),
        ("/", "unknown"),
    ] {
        assert_eq!(
            stage_path(&json!({"handle":"h","path":dir,"kind":kind}), uuid),
            Err(INVALID)
        );
    }
}

#[tokio::test]
async fn stage_cleanup_requires_exclusive_creation_on_the_same_connection() {
    let Some((server, session)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let candidate = |kind: &str| {
        stage_path(
            &json!({"handle":"h","path":root,"kind":kind}),
            "00000000-0000-4000-8000-000000000000",
        )
        .unwrap()
    };
    let stage = std::path::PathBuf::from(candidate("copy"));
    let upload = std::path::PathBuf::from(candidate("upload"));
    let dest = root.join("published");
    let close = |path: &Path| {
        Request::parse_operation("sftp.stage.close", json!({"handle":"h","path":path})).unwrap()
    };
    let create = || {
        let mut req = Request::parse_operation(
            "sftp.write",
            json!({"path":stage,"exclusive":true,"stage":true}),
        )
        .unwrap();
        req.data = b"a".to_vec();
        req
    };
    let mut stages = HashMap::new();
    let mut foreign = HashMap::new();
    for invalid in [
        json!({"handle":"h","path":dest}),
        json!({"handle":"h","path":stage,"recursive":true}),
        json!({"handle":"h","path":"/.nexus-copy-invalid"}),
        json!({"handle":"h","path":"/../.nexus-copy-00000000-0000-4000-8000-000000000000"}),
    ] {
        assert!(matches!(
            Request::parse_operation("sftp.stage.close", invalid),
            Err(INVALID)
        ));
    }
    for invalid in [
        json!({"path":stage,"stage":true}),
        json!({"path":stage,"stage":true,"exclusive":true,"offset":1}),
        json!({"path":dest,"stage":true,"exclusive":true}),
    ] {
        assert!(matches!(
            Request::parse_operation("sftp.write", invalid),
            Err(INVALID)
        ));
    }
    fs::write(&stage, "foreign").unwrap();
    assert_eq!(
        create().execute(&session, "sftp.write", &mut stages).await,
        Err(EXISTS)
    );
    assert_eq!(
        close(&stage)
            .execute(&session, "sftp.stage.close", &mut stages)
            .await,
        Err(NOT_FOUND)
    );
    assert_eq!(fs::read(&stage).unwrap(), b"foreign");
    fs::remove_file(&stage).unwrap();

    create()
        .execute(&session, "sftp.write", &mut stages)
        .await
        .unwrap();
    assert_eq!(
        close(&stage)
            .execute(&session, "sftp.stage.close", &mut foreign)
            .await,
        Err(NOT_FOUND)
    );
    assert_eq!(fs::read(&stage).unwrap(), b"a");
    Request::parse_operation("sftp.rename", json!({"path":stage,"destination":dest}))
        .unwrap()
        .execute(&session, "sftp.rename", &mut stages)
        .await
        .unwrap();
    assert!(stages.is_empty());
    assert_eq!(fs::read(&dest).unwrap(), b"a");
    for missing in [false, true] {
        create()
            .execute(&session, "sftp.write", &mut stages)
            .await
            .unwrap();
        if missing {
            fs::remove_file(&stage).unwrap();
        }
        close(&stage)
            .execute(&session, "sftp.stage.close", &mut stages)
            .await
            .unwrap();
        assert!(!stage.exists());
        assert!(stages.is_empty());
    }

    Request::parse_operation("sftp.mkdir", json!({"path":upload,"stage":true}))
        .unwrap()
        .execute(&session, "sftp.mkdir", &mut stages)
        .await
        .unwrap();
    fs::write(upload.join("0"), "part").unwrap();
    close(&upload)
        .execute(&session, "sftp.stage.close", &mut stages)
        .await
        .unwrap();
    assert!(!upload.exists());

    let mut files = Files::default();
    fs::create_dir(&stage).unwrap();
    fs::write(stage.join("child"), "copied").unwrap();
    files.adopt_copy(stage.to_str().unwrap());
    close(&stage)
        .execute(&session, "sftp.stage.close", files.stages.get_mut())
        .await
        .unwrap();
    assert!(!stage.exists());
    shutdown(server, session).await;
}

#[tokio::test]
async fn simultaneous_offset_writes_keep_their_ranges_and_close_together() {
    let Some((server, fs)) = fixture().await else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("staged");
    fs::write(&path, []).unwrap();
    let name = path.to_str().unwrap();
    let fs = Arc::new(fs);
    let mut writes = writes::Writes::default();
    struct Pipe(RefCell<Option<fs::File>>);
    impl Host for Pipe {
        fn invoke(&self, _: &std::ffi::CStr, _: Value) -> FileResult<Value> {
            unreachable!()
        }
        fn take_input(&self, _: &str) -> FileResult<fs::File> {
            Ok(self.0.take().unwrap())
        }
    }
    let part = |writes: &mut writes::Writes, offset: u64, data: &[u8], complete: bool| {
        use std::{io::Write, os::fd::OwnedFd};
        let (r, mut w) = io::pipe().unwrap();
        w.write_all(&(data.len() as u32).to_le_bytes()).unwrap();
        w.write_all(data).unwrap();
        if complete {
            w.write_all(&[0; 4]).unwrap();
        }
        let pipe = Pipe(RefCell::new(Some(OwnedFd::from(r).into())));
        writes.start(
            fs.clone(),
            Request {
                path: name.into(),
                offset,
                ..Default::default()
            },
            data.len() as u64,
            offset == 0,
            AsyncInput::open(&pipe, "").unwrap(),
        )
    };
    part(&mut writes, 3, b"def", true).unwrap();
    part(&mut writes, 0, b"abc", true).unwrap();
    assert_eq!(part(&mut writes, 1, b"xyz", true), Err(INVALID));
    for offset in [3, 0] {
        timeout(Duration::from_secs(5), async {
            loop {
                let (status, reply) = writes.poll(name, offset).await.unwrap();
                if status == 200 {
                    assert_eq!(reply["written"], 3);
                    if offset == 0 {
                        assert_eq!(
                            reply["digest"],
                            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
                        );
                    } else {
                        assert!(reply.get("digest").is_none());
                    }
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
    assert_eq!(fs::read(&path).unwrap(), b"abcdef");
    assert!(!writes.busy(name));
    part(&mut writes, 6, b"ghi", false).unwrap();
    loop {
        match writes.poll(name, 6).await {
            Ok((202, _)) => tokio::task::yield_now().await,
            other => {
                assert_eq!(other, Err(SIZE_MISMATCH));
                break;
            }
        }
    }
    part(&mut writes, 6, b"ghi", true).unwrap();
    writes.close(name).await;
    assert_eq!(writes.poll(name, 6).await, Err(NOT_FOUND));
    shutdown(server, Arc::into_inner(fs).unwrap()).await;
}
