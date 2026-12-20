use super::*;
use crate::protocol::Peer;

#[test]
fn endpoint_and_pin_are_taken_only_from_the_connected_peer() {
    let mut peer = Peer {
        host: "[2001:db8::7]".into(),
        port: 2222,
        user: "fixture".into(),
        key: "ssh-ed25519 fixture".into(),
        indirect: false,
    };
    assert!(command::supported(&peer));
    assert_eq!(
        command::known_host(&peer),
        "[2001:db8::7]:2222 ssh-ed25519 fixture\n"
    );
    peer.host = "Example.test".into();
    peer.port = 22;
    assert_eq!(
        command::known_host(&peer),
        "example.test ssh-ed25519 fixture\n"
    );
    peer.indirect = true;
    assert!(!command::supported(&peer));
    peer.indirect = false;
    for host in [
        "@example.test",
        "-example.test",
        "host name",
        "host/path",
        "host\nother",
    ] {
        peer.host = host.into();
        assert!(!command::supported(&peer));
    }
    peer.host = "localhost".into();
    for user in ["", "-user", "user@other", "user\tname"] {
        peer.user = user.into();
        assert!(!command::supported(&peer));
    }
}

#[test]
fn command_options_and_shell_quoting() {
    let peer = Peer {
        host: "[::1]".into(),
        port: 2201,
        user: "fixture".into(),
        key: "ssh-ed25519 fixture".into(),
        indirect: false,
    };
    let pin = "/tmp/.nexus-transfer-id/known_hosts";
    let source = "/dir/a 'single' file";
    let directory = "/target's dir/.nexus-direct-id";
    for method in ["scp", "rsync"] {
        let (probe, copy) = command::commands(&peer, method, pin, source, directory, false);
        for arg in [
            "-F /dev/null",
            "BatchMode=yes",
            "ForwardAgent=no",
            "IdentityAgent=none",
            "StrictHostKeyChecking=yes",
            "UserKnownHostsFile=/tmp/.nexus-transfer-id/known_hosts",
            "PreferredAuthentications=publickey",
        ] {
            assert!(probe.contains(arg) && copy.contains(arg), "{arg}");
        }
        assert!(probe.contains("'fixture@::1'"));
        assert!(copy.contains(&crate::protocol::quote(source)));
        assert!(!copy.contains(&peer.key));
        let payload = format!("{directory}/payload");
        let dest = if method == "scp" {
            assert!(copy.starts_with("exec scp -O "));
            crate::protocol::quote(&payload)
        } else {
            assert!(copy.starts_with("exec rsync -s -W --inplace "));
            payload
        };
        assert!(copy.ends_with(&crate::protocol::quote(&format!("fixture@[::1]:{dest}"))));
    }
}

#[tokio::test]
async fn validates_request_before_accessing_peers() {
    let mut transfers = Transfers::default();
    let peers = HashMap::new();
    let stage = "/dir/.nexus-copy-60f04d9f-9626-4a3a-9737-86c716f398ef";
    let request = json!({"handle":"src","targetHandle":"dst","path":"/file","destination":stage,"method":"auto"});
    assert_eq!(
        transfers
            .call(&peers, "transfer.start", request.clone())
            .await,
        Err(DISCONNECTED)
    );
    let mut local = request.clone();
    local["method"] = json!("local");
    assert_eq!(
        transfers
            .call(&peers, "transfer.start", local.clone())
            .await,
        Err(INVALID)
    );
    local["targetHandle"] = json!("src");
    assert_eq!(
        transfers.call(&peers, "transfer.start", local).await,
        Err(DISCONNECTED)
    );
    for (field, value) in [
        ("destination", "/dir/real-file"),
        (
            "destination",
            "/.nexus-copy-60f04d9f-9626-4a3a-9737-86c716f398eg",
        ),
        ("method", "sftp"),
        ("path", "/"),
        ("host", "override"),
        ("password", "override"),
    ] {
        let mut invalid = request.clone();
        invalid[field] = json!(value);
        assert_eq!(
            transfers.call(&peers, "transfer.start", invalid).await,
            Err(INVALID)
        );
    }
    let ticket = json!({"handle":"src","id":"missing"});
    assert_eq!(
        transfers
            .call(&peers, "transfer.poll", ticket.clone())
            .await,
        Err(UNKNOWN)
    );
    for _ in 0..2 {
        assert_eq!(
            transfers
                .call(&peers, "transfer.close", ticket.clone())
                .await,
            closed()
        );
    }
    assert!(transfers.jobs.is_empty());
}

#[tokio::test]
async fn cancellation_observes_ownership_and_waits_for_the_last_result() {
    let mut transfers = Transfers::default();
    let peers = HashMap::new();
    let ticket = json!({"handle":"src","id":"job"});
    for copied in [false, true] {
        let request = Arc::new(Request {
            handle: "src".into(),
            target_handle: "dst".into(),
            method: "rsync".into(),
            path: "/fixture".into(),
            destination: "/.nexus-copy-60f04d9f-9626-4a3a-9737-86c716f398ef".into(),
        });
        let cancel = CancellationToken::new();
        let signal = cancel.clone();
        let (report, state) = watch::channel(Ok((
            200,
            json!({"state":"running","bytes":3,"method":"rsync"}),
        )));
        let worker = tokio::spawn(async move {
            signal.cancelled().await;
            let _ = report.send_replace(if copied {
                Ok((200, json!({"state":"copied","bytes":4,"method":"rsync"})))
            } else {
                Err(UNKNOWN)
            });
        });
        transfers.jobs.insert(
            "job".into(),
            Job {
                request,
                target: Weak::new(),
                cancel: cancel.clone(),
                state,
                worker,
            },
        );
        let stranger = json!({"handle":"dst","id":"job"});
        assert_eq!(
            transfers.call(&peers, "transfer.close", stranger).await,
            closed()
        );
        assert!(!cancel.is_cancelled());
        let (_, progress) = transfers
            .call(&peers, "transfer.poll", ticket.clone())
            .await
            .unwrap();
        assert_eq!(progress["bytes"], 3);
        let result = transfers
            .call(&peers, "transfer.close", ticket.clone())
            .await;
        if copied {
            assert_eq!(result.unwrap().1["state"], "copied");
        } else {
            assert_eq!(result, Err(UNKNOWN));
        }
        assert!(cancel.is_cancelled());
        assert!(transfers.jobs.is_empty());
    }
}

#[test]
fn directory_never_falls_back_to_scp() {
    assert_eq!(command::methods("auto", false), &["rsync", "scp"]);
    for method in ["auto", "rsync"] {
        assert_eq!(command::methods(method, true), &["rsync"]);
    }
    assert!(command::methods("scp", true).is_empty());
    for directory in [false, true] {
        assert_eq!(command::methods("local", directory), &["local"]);
    }
}

#[test]
fn local_copy_uses_existing_session_even_behind_a_jump_host() {
    let peer = Peer {
        host: "private.test".into(),
        port: 22,
        user: "fixture".into(),
        key: "ssh-ed25519 fixture".into(),
        indirect: true,
    };
    let source = "/文件夹/a 'quoted' name";
    let directory = "/target's dir/.nexus-direct-id";
    let payload = crate::protocol::quote(&format!("{directory}/payload"));
    for tree in [false, true] {
        let (probe, copy) = command::commands(&peer, "local", "/unused", source, directory, tree);
        assert!(probe.starts_with("command -v cp "));
        assert!(probe.contains(&format!("test ! -L {}", crate::protocol::quote(source))));
        assert!(!probe.contains("ssh"));
        assert_eq!(
            copy,
            format!("exec cp -a -- {} {payload}", crate::protocol::quote(source))
        );
    }
}

#[test]
fn rsync_copies_directory_contents_with_modes_and_links_into_one_payload() {
    let peer = Peer {
        host: "example.test".into(),
        port: 22,
        user: "fixture".into(),
        key: "ssh-ed25519 fixture".into(),
        indirect: false,
    };
    let source = "/文件夹/a 'quoted' name";
    let directory = "/target's dir/.nexus-direct-id";
    let (probe, copy) = command::commands(&peer, "rsync", "/tmp/pin", source, directory, true);
    assert!(probe.contains(&format!("test ! -L {}", crate::protocol::quote(source))));
    assert!(copy.starts_with("LC_ALL=C exec rsync -s -W --inplace -rlpt --specials "));
    assert!(copy.contains("$(rsync --info=progress2 --no-human-readable --version >/dev/null 2>&1 && printf '%s' '--info=progress2 --no-human-readable')"));
    assert_eq!(copy.matches("exec rsync ").count(), 1);
    assert!(copy.ends_with(&format!(
        " -- {} {}",
        crate::protocol::quote(&format!("{source}/")),
        crate::protocol::quote(&format!("fixture@example.test:{directory}/payload"))
    )));
}
