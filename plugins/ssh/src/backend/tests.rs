//! Real SSH transport on a loopback socket, generated identities and a fixed
//! echo service. Neither the terminal nor the sample fixture runs a shell.
use super::*;
use russh::{
    keys::{self, ssh_key::LineEnding, Algorithm, HashAlg, PrivateKey},
    server::{self, Auth},
    ChannelId, Pty,
};
use std::{
    ffi::CStr,
    sync::atomic::{AtomicUsize, Ordering},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

struct Local;
impl Host for Local {
    fn invoke(&self, method: &CStr, _: Value) -> Result<Value, Problem> {
        assert_eq!(method, c"request.cancelled");
        Ok(json!({"cancelled":false}))
    }
    fn get(&self, _: &str) -> Result<Value, Problem> {
        unreachable!()
    }
    fn set(&self, _: &str, _: &Value) -> Result<(), Problem> {
        unreachable!()
    }
    fn uuid(&self) -> Result<String, Problem> {
        unreachable!()
    }
}

fn new_key() -> PrivateKey {
    PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()
}

#[test]
fn encrypted_pem_verification_and_single_block() {
    let key = new_key();
    let mut encrypted = Vec::new();
    keys::encode_pkcs8_pem_encrypted(&key, b"fixture", 1000, &mut encrypted).unwrap();
    let encrypted = String::from_utf8(encrypted).unwrap();
    let locked = key
        .encrypt(&mut rand::rng(), b"fixture")
        .unwrap()
        .to_openssh(LineEnding::LF)
        .unwrap();
    for pem in [encrypted.as_str(), locked.as_str()] {
        assert!(connect::validate(json!({"privateKey":pem})).is_err());
        assert!(connect::validate(json!({"privateKey":pem,"passphrase":"wrong"})).is_err());
        let (_, body) =
            connect::validate(json!({"privateKey":pem,"passphrase":"fixture"})).unwrap();
        assert_eq!(body["type"], "ssh-ed25519");
        assert_eq!(
            body["fingerprint"],
            key.fingerprint(HashAlg::Sha256).to_string()
        );
        assert!(connect::validate(
            json!({"privateKey":format!("{pem}\n{pem}"),"passphrase":"fixture"})
        )
        .is_err());
    }
}

#[derive(Clone)]
struct Echo {
    attempts: Arc<AtomicUsize>,
    user_key: keys::PublicKey,
    first_sample: Option<Arc<tokio::sync::Notify>>,
    pty_requested: Arc<tokio::sync::Notify>,
    port: u16,
}
impl server::Handler for Echo {
    type Error = russh::Error;
    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        Ok(if user == "fixture" && password == "temporary" {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }
    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        Ok(if user == "fixture" && key.public_key == &self.user_key {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }
    async fn channel_open_session(
        &mut self,
        _channel: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<server::Msg>,
        name: &str,
        port: u32,
        _: &str,
        _: u32,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(name, "127.0.0.1");
        assert_eq!(port, u32::from(self.port));
        let mut socket = TcpStream::connect(("127.0.0.1", self.port)).await?;
        reply.accept().await;
        tokio::spawn(async move {
            let _ = tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await;
        });
        Ok(())
    }
    async fn pty_request(
        &mut self,
        ch: ChannelId,
        term: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.pty_requested.notify_one();
        if term == "stalled" {
            return Ok(());
        }
        if term == "denied" {
            session.channel_failure(ch)
        } else {
            session.channel_success(ch)
        }
    }
    async fn shell_request(
        &mut self,
        ch: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(ch)
    }
    async fn data(
        &mut self,
        ch: ChannelId,
        data: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if data != b"abc" {
            return Ok(());
        }
        session.data(ch, data.to_vec())?;
        session.exit_status_request(ch, 7)?;
        session.close(ch)
    }
    async fn exec_request(
        &mut self,
        ch: ChannelId,
        command: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if !command.starts_with(b"export LC_ALL=C") {
            return session.channel_failure(ch);
        }
        session.channel_success(ch)?;
        if let Some(started) = self.first_sample.take() {
            // Keep the first sample open until the subscriber detaches.
            started.notify_one();
            return Ok(());
        }
        session.data(ch, b"fixture sample".to_vec())?;
        session.exit_status_request(ch, 0)?;
        session.close(ch)
    }
}

async fn rpc(provider: &mut Provider, method: &str, input: Value) -> Response {
    timeout(Duration::from_secs(5), async {
        let result = provider.call(&Local, method, input).await;
        if method != "ssh.connect" {
            return result;
        }
        let (status, ticket) = result?;
        assert_eq!(status, 202);
        assert!(!ticket["job"].as_str().unwrap().is_empty());
        loop {
            tokio::task::yield_now().await;
            let polled = provider
                .call(&Local, "ssh.connect.poll", ticket.clone())
                .await;
            if !matches!(polled, Ok((202, _))) {
                provider
                    .call(&Local, "ssh.connect.close", ticket)
                    .await
                    .unwrap();
                return polled;
            }
            assert_eq!(polled.unwrap().1, ticket);
        }
    })
    .await
    .expect("stalled RPC")
}

#[tokio::test]
async fn pinned_ssh_and_owned_jump_with_pty_and_sample() {
    let key = new_key();
    let user_key = new_key();
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    let config = Arc::new(server::Config {
        keys: vec![key],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let attempts = Arc::new(AtomicUsize::new(0));
    let started = Arc::new(tokio::sync::Notify::new());
    let echo = Echo {
        first_sample: Some(started.clone()),
        pty_requested: Default::default(),
        attempts: attempts.clone(),
        user_key: user_key.public_key().clone(),
        port,
    };
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let config = config.clone();
            let echo = echo.clone();
            tokio::spawn(async move {
                if let Ok(session) = server::run_stream(config, stream, echo).await {
                    let _ = session.await;
                }
            });
        }
    });
    let mut p = Provider::default();
    let mut login =
        json!({"host":"127.0.0.1","port":port,"username":"fixture","password":"temporary"});
    for pin in ["", "incorrect"] {
        login["hostKeyFingerprint"] = json!(pin);
        let (status, body) = rpc(&mut p, "ssh.connect", login.clone()).await.unwrap();
        assert_eq!(status, 409);
        assert_eq!(body["fingerprint"], fingerprint);
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
    }
    login["hostKeyFingerprint"] = json!(fingerprint);
    // Use the same proxy payload as connections.dial for the first hop.
    let proxy = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let mut proxied = login.clone();
    proxied["proxy"] =
        json!({"type":"http-connect","host":"127.0.0.1","port":proxy.local_addr().unwrap().port()});
    let tunnel = tokio::spawn(async move {
        let (mut stream, _) = proxy.accept().await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.unwrap());
        }
        assert!(head.starts_with(format!("CONNECT 127.0.0.1:{port} HTTP/1.1\r\n").as_bytes()));
        let mut peer = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
        let _ = tokio::io::copy_bidirectional(&mut stream, &mut peer).await;
    });
    let (_, primary) = rpc(&mut p, "ssh.connect", proxied).await.unwrap();
    assert!(primary.get("shell").is_none());
    login.as_object_mut().unwrap().remove("password");
    login["privateKey"] = json!(user_key.to_openssh(LineEnding::LF).unwrap().as_str());
    login["jumpHandle"] = primary["handle"].clone();
    login["ownJump"] = json!(true);
    login["terminal"] = json!({"term":"xterm-256color","cols":80,"rows":24});
    let (_, target) = rpc(&mut p, "ssh.connect", login).await.unwrap();
    let handle = target["handle"].clone();
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert!(p.connections[handle.as_str().unwrap()].peer.indirect);
    assert_eq!(
        rpc(
            &mut p,
            "shell.open",
            json!({"handle":handle,"rows":24,"cols":80,"term":"denied"})
        )
        .await
        .unwrap_err(),
        CHANNEL
    );
    let (_, result) = rpc(
        &mut p,
        "shell.open",
        json!({"handle":handle,"cols":80,"rows":24}),
    )
    .await
    .unwrap();
    let shell = target["shell"].clone();
    assert!(!shell.as_str().unwrap().is_empty());
    assert_ne!(shell, result["shell"]);
    rpc(
        &mut p,
        "shell.close",
        json!({"handle":handle,"shell":result["shell"]}),
    )
    .await
    .unwrap();
    let params = json!({"handle":handle,"shell":shell});
    let (_, idle) = rpc(&mut p, "shell.poll", params.clone()).await.unwrap();
    assert_eq!(idle, json!({"done":false,"data":""}));
    rpc(
        &mut p,
        "shell.resize",
        json!({"handle":handle,"shell":shell,"rows":26,"cols":100}),
    )
    .await
    .unwrap();
    rpc(
        &mut p,
        "shell.input",
        json!({"handle":handle,"shell":shell,"data":"YWJj"}),
    )
    .await
    .unwrap();
    timeout(Duration::from_secs(5), async {
        let mut data = String::new();
        loop {
            let (_, r) = rpc(&mut p, "shell.poll", params.clone()).await.unwrap();
            data.push_str(r["data"].as_str().unwrap());
            if r["done"] == true {
                assert_eq!(r["code"], 7);
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(data, "YWJj");
        let status_request = json!({"handle":handle});
        let (code, _) = rpc(&mut p, "status.poll", status_request.clone())
            .await
            .unwrap();
        assert_eq!(code, 202);
        started.notified().await;
        // Cancelling the in-flight sample must leave the SSH session reusable.
        for _ in 0..2 {
            rpc(&mut p, "status.close", status_request.clone())
                .await
                .unwrap();
        }
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        loop {
            let (status, r) = rpc(&mut p, "status.poll", json!({"handle":handle}))
                .await
                .unwrap();
            if status == 200 {
                assert_eq!(r["sample"], "fixture sample");
                assert!(r["timestamp"].as_u64().unwrap() >= started);
                break;
            }
            assert_eq!(status, 202);
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    rpc(&mut p, "shell.close", params).await.unwrap();
    for _ in 0..2 {
        rpc(&mut p, "ssh.close", json!({"handle":handle}))
            .await
            .unwrap();
    }
    assert!(p.connections.is_empty());
    tunnel.abort();
    server.abort();
}

#[tokio::test]
async fn http_tunnel_preserves_inline_banner_and_aborts_pending_read() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.unwrap())
        }
        assert!(head.starts_with(b"CONNECT [::1]:22 HTTP/1.1\r\n"));
        stream
            .write_all(b"HTTP/1.1 200 Connected\r\n\r\nSSH-2.0-test\r\n")
            .await
            .unwrap();
        let _ = stream.read_u8().await;
    });
    let proxy =
        serde_json::from_value(json!({"host":"127.0.0.1","port":port,"type":"http-connect"}))
            .unwrap();
    let token = tokio_util::sync::CancellationToken::new();
    let mut wire = transport::dial(None, "::1", 22, Some(&proxy), token.clone())
        .await
        .unwrap();
    let mut banner = [0; 14];
    wire.read_exact(&mut banner).await.unwrap();
    assert_eq!(&banner, b"SSH-2.0-test\r\n");
    token.cancel();
    assert!(wire.read_u8().await.is_err());
    drop(wire);
    server.await.unwrap();
}

#[tokio::test]
async fn socks_tunnel_resolves_at_proxy() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut hello = [0u8; 3];
        stream.read_exact(&mut hello).await.unwrap();
        assert_eq!(hello, [5, 1, 0]);
        stream.write_all(&[5, 0]).await.unwrap();
        let mut request = [0; 5];
        stream.read_exact(&mut request).await.unwrap();
        assert_eq!(&request[..4], &[5, 1, 0, 3]);
        let mut addr = vec![0; usize::from(request[4])];
        stream.read_exact(&mut addr).await.unwrap();
        assert_eq!(addr, b"remote.invalid");
        assert_eq!(stream.read_u16().await.unwrap(), 2222);
        stream
            .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 8, 174, 42])
            .await
            .unwrap();
    });
    let proxy =
        serde_json::from_value(json!({"host":"127.0.0.1","port":port,"type":"socks5"})).unwrap();
    let token = tokio_util::sync::CancellationToken::new();
    let mut wire = transport::dial(None, "remote.invalid", 2222, Some(&proxy), token)
        .await
        .unwrap();
    assert_eq!(wire.read_u8().await.unwrap(), 42);
    server.await.unwrap();
}

#[test]
fn runtime_is_released_on_stop_and_can_be_restarted() {
    let observer = Builder::new_current_thread().enable_all().build().unwrap();
    let listener = observer
        .block_on(TcpListener::bind(("127.0.0.1", 0)))
        .unwrap();
    let mut prior = None;
    for stop_first in [true, false, true] {
        if let Some(ticket) = prior.take() {
            assert_eq!(
                dispatch(
                    &Local,
                    "rpc.handle",
                    json!({"method":"ssh.connect.poll","input":ticket})
                ),
                Err(Problem(404, "SSH_CONNECTION_CLOSED"))
            );
        }
        let started = dispatch(
            &Local,
            "rpc.handle",
            json!({"method":"ssh.connect","input":{
                "host":"127.0.0.1","port":listener.local_addr().unwrap().port(),
                "username":"fixture","password":"temporary"
            }}),
        )
        .unwrap();
        assert_eq!(started["status"], 202);
        let mut socket = observer.block_on(async {
            timeout(Duration::from_secs(3), async {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut banner = [0; 4];
                stream.read_exact(&mut banner).await.unwrap();
                assert_eq!(&banner, b"SSH-");
                stream
            })
            .await
            .unwrap()
        });
        let result = dispatch(
            &Local,
            "rpc.handle",
            json!({"method":"ssh.state","input":{"handle":"unknown"}}),
        )
        .unwrap();
        assert_eq!(result, json!({"status":200,"body":{"state":"closed"}}));
        prior = Some(started["body"].clone());
        if stop_first {
            dispatch(&Local, "plugin.stop", json!({})).unwrap();
        }
        assert!(reset());
        assert!(reset());
        assert!(matches!(*INSTANCE.lock().unwrap(), Instance::Idle));
        observer.block_on(async {
            timeout(Duration::from_secs(3), socket.read_to_end(&mut Vec::new()))
                .await
                .unwrap()
                .unwrap();
        });
    }
}

#[test]
fn blocking_worker_timeout_permanently_retires_the_instance() {
    let runtime = Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let (started, ready) = mpsc::channel();
    let (release, blocked) = mpsc::channel();
    let (exited, done) = mpsc::channel();
    let worker = runtime.spawn_blocking(move || {
        started.send(()).unwrap();
        blocked.recv_timeout(Duration::from_secs(3)).unwrap();
        exited.send(()).unwrap();
    });
    ready.recv_timeout(Duration::from_secs(3)).unwrap();
    // A blocking task that has started outlives cancellation of its handle.
    worker.abort();
    let mut instance = Instance::Running(Box::new((runtime, Provider::default())));
    assert!(!instance.stop(Duration::ZERO));
    release.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(3)).unwrap();
    assert!(!instance.stop(THREAD_WAIT));
    assert!(matches!(instance, Instance::Retired));
}

async fn stalled_handshake(provider: &mut Provider) -> (Value, TcpStream) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let login = json!({"host":"127.0.0.1","port":listener.local_addr().unwrap().port(),"username":"fixture","password":"temporary"});
    let (status, ticket) = provider.call(&Local, "ssh.connect", login).await.unwrap();
    assert_eq!(status, 202);
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut banner = [0; 4];
    socket.read_exact(&mut banner).await.unwrap();
    assert_eq!(&banner, b"SSH-");
    (ticket, socket)
}

#[tokio::test]
async fn stalled_handshake_does_not_block_rpc_and_close_releases_the_socket() {
    timeout(Duration::from_secs(3), async {
        let mut p = Provider::default();
        let (ticket, mut socket) = stalled_handshake(&mut p).await;
        assert_eq!(
            p.call(&Local, "ssh.connect.poll", ticket.clone()).await,
            Ok((202, ticket.clone()))
        );
        assert_eq!(
            p.call(&Local, "ssh.state", json!({"handle":"other"})).await,
            Ok((200, json!({"state":"closed"})))
        );
        for _ in 0..2 {
            assert_eq!(
                p.call(&Local, "ssh.connect.close", ticket.clone()).await,
                Ok((200, json!({})))
            );
        }
        socket.read_to_end(&mut Vec::new()).await.unwrap();
        assert_eq!(
            p.call(&Local, "ssh.connect.poll", ticket).await,
            Err(Problem(404, "SSH_CONNECTION_CLOSED"))
        );
        assert!(p.connections.is_empty());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn stalled_handshake_expires_without_polling() {
    let mut p = Provider::default();
    let (ticket, mut socket) = timeout(Duration::from_secs(3), stalled_handshake(&mut p))
        .await
        .unwrap();
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(21)).await;
    tokio::task::yield_now().await;
    tokio::time::resume();
    timeout(Duration::from_secs(3), socket.read_to_end(&mut Vec::new()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        p.call(&Local, "ssh.connect.poll", ticket).await,
        Err(Problem(504, "SSH_HANDSHAKE_TIMEOUT"))
    );
    assert!(p.connections.is_empty());
}

async fn terminal_job(term: &str) -> (Provider, Value, tokio::task::JoinHandle<()>) {
    let key = new_key();
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    let config = Arc::new(server::Config {
        keys: vec![key],
        ..Default::default()
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let pty_requested = Arc::new(tokio::sync::Notify::new());
    let started = pty_requested.clone();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let echo = Echo {
            attempts: Default::default(),
            user_key: new_key().public_key().clone(),
            first_sample: None,
            pty_requested,
            port,
        };
        let session = server::run_stream(config, stream, echo).await.unwrap();
        let _ = session.await;
    });
    let mut p = Provider::default();
    let login = json!({"host":"127.0.0.1","port":port,"username":"fixture","password":"temporary","hostKeyFingerprint":fingerprint,
        "terminal":{"term":term,"rows":24,"cols":80}});
    let (status, ticket) = p.call(&Local, "ssh.connect", login).await.unwrap();
    assert_eq!(status, 202);
    timeout(Duration::from_secs(3), started.notified())
        .await
        .unwrap();
    (p, ticket, server)
}

#[tokio::test]
async fn only_connections_selects_the_expected_host_key() {
    let mut provider = Provider::default();
    let args = json!({"host":"127.0.0.1","port":22,"username":"fixture","password":"temporary",
        "previousFingerprint":"SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"});
    assert_eq!(
        provider.call(&Local, "ssh.connect", args).await,
        Err(INVALID)
    );
}

#[tokio::test]
async fn invalid_terminal_is_rejected_before_accepting_a_job() {
    let mut p = Provider::default();
    for terminal in [
        Value::Null,
        json!({"rows":24,"cols":80}),
        json!({"term":"bad\nterm","rows":24,"cols":80}),
        json!({"term":"xterm","rows":0,"cols":80}),
        json!({"term":"xterm","rows":24,"cols":4097}),
        json!({"term":"xterm","rows":24,"cols":80,"command":"unsupported"}),
    ] {
        let args = json!({"host":"127.0.0.1","port":22,"username":"fixture","password":"temporary","terminal":terminal});
        assert_eq!(p.call(&Local, "ssh.connect", args).await, Err(INVALID));
    }
}

#[tokio::test]
async fn slow_or_rejected_pty_never_publishes_a_connection() {
    for action in ["cancel", "expire", "denied"] {
        let term = if action == "denied" {
            "denied"
        } else {
            "stalled"
        };
        let (mut p, ticket, server) = terminal_job(term).await;
        if action != "denied" {
            assert_eq!(
                p.call(&Local, "ssh.connect.poll", ticket.clone()).await,
                Ok((202, ticket.clone()))
            );
            assert_eq!(
                p.call(&Local, "ssh.state", json!({"handle":"other"})).await,
                Ok((200, json!({"state":"closed"})))
            );
        }
        let expected = match action {
            "cancel" => {
                p.call(&Local, "ssh.connect.close", ticket.clone())
                    .await
                    .unwrap();
                Problem(404, "SSH_CONNECTION_CLOSED")
            }
            "expire" => {
                tokio::time::pause();
                tokio::time::advance(Duration::from_secs(16)).await;
                tokio::task::yield_now().await;
                tokio::time::resume();
                TIMEOUT
            }
            _ => CHANNEL,
        };
        timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            p.call(&Local, "ssh.connect.poll", ticket).await,
            Err(expected)
        );
        assert!(p.connections.is_empty());
    }
}

#[tokio::test]
async fn unclaimed_authenticated_connection_and_shell_are_released_on_expiry() {
    let (mut p, ticket, server) = terminal_job("xterm-256color").await;
    timeout(Duration::from_secs(3), async {
        while !p.connecting.connected(ticket["job"].as_str().unwrap()) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(p.connections.is_empty());
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::task::yield_now().await;
    tokio::time::resume();
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        p.call(&Local, "ssh.connect.poll", ticket).await,
        Err(Problem(404, "SSH_CONNECTION_CLOSED"))
    );
    assert!(p.connections.is_empty());
}

enum Event {
    Opening(server::ChannelOpenHandle),
    Exec,
    Subsystem,
    Closed,
}

async fn delayed_connection() -> (
    Provider,
    Value,
    tokio::sync::mpsc::UnboundedReceiver<Event>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::sync::mpsc;
    struct Delayed(mpsc::UnboundedSender<Event>);
    impl server::Handler for Delayed {
        type Error = russh::Error;
        async fn auth_password(&mut self, _: &str, _: &str) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }
        async fn channel_open_session(
            &mut self,
            _: Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.0.send(Event::Opening(reply)).unwrap();
            Ok(())
        }
        async fn channel_open_direct_tcpip(
            &mut self,
            _: Channel<server::Msg>,
            _: &str,
            _: u32,
            _: &str,
            _: u32,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.0.send(Event::Opening(reply)).unwrap();
            Ok(())
        }
        async fn subsystem_request(
            &mut self,
            _: ChannelId,
            _: &str,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.0.send(Event::Subsystem).unwrap();
            Ok(())
        }
        async fn exec_request(
            &mut self,
            _: ChannelId,
            _: &[u8],
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.0.send(Event::Exec).unwrap();
            Ok(())
        }
        async fn channel_close(
            &mut self,
            _: ChannelId,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.0.send(Event::Closed).unwrap();
            Ok(())
        }
    }

    let key = new_key();
    let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
    let config = Arc::new(server::Config {
        keys: vec![key],
        ..Default::default()
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (send, events) = mpsc::unbounded_channel();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let session = server::run_stream(config, stream, Delayed(send))
            .await
            .unwrap();
        let _ = session.await;
    });
    let mut p = Provider::default();
    let login = json!({"host":"127.0.0.1","port":port,"username":"fixture","password":"temporary","hostKeyFingerprint":fingerprint});
    let (_, connection) = rpc(&mut p, "ssh.connect", login).await.unwrap();
    let request = json!({"handle":connection["handle"]});
    (p, request, events, server)
}

async fn opening(
    events: &mut tokio::sync::mpsc::UnboundedReceiver<Event>,
) -> server::ChannelOpenHandle {
    let Some(Event::Opening(reply)) = timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
    else {
        panic!("expected exactly one pending channel");
    };
    reply
}

async fn release(
    reply: server::ChannelOpenHandle,
    events: &mut tokio::sync::mpsc::UnboundedReceiver<Event>,
) {
    reply.accept().await;
    assert!(matches!(
        timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap(),
        Some(Event::Closed)
    ));
}

#[tokio::test]
async fn late_sftp_open_is_closed_without_subsystem_or_duplicate_retries() {
    use std::sync::atomic::AtomicBool;

    let (mut p, request, mut events, server) = delayed_connection().await;
    let stat = json!({"handle":request["handle"],"path":"/fixture"});
    for expired in [false, true] {
        let signal = Arc::new(AtomicBool::new(false));
        let host = files::Cancellation(signal.clone());
        let reply = {
            let call = p.call(&host, "sftp.stat", stat.clone());
            tokio::pin!(call);
            let reply = tokio::select! {
                result = &mut call => panic!("unexpected early result {result:?}"),
                reply = opening(&mut events) => reply,
            };
            if expired {
                tokio::time::pause();
                tokio::time::advance(CHANNEL_WAIT + Duration::from_secs(1)).await;
                assert_eq!(call.await, Err(TIMEOUT));
                tokio::time::resume();
            } else {
                signal.store(true, Ordering::Release);
                assert_eq!(
                    timeout(Duration::from_secs(1), call).await.unwrap(),
                    Err(CANCELLED)
                );
            }
            reply
        };
        assert_eq!(rpc(&mut p, "sftp.stat", stat.clone()).await, Err(TIMEOUT));
        // A blocked file open must not prevent independent status sessions.
        assert_eq!(
            rpc(&mut p, "status.poll", request.clone()).await.unwrap().0,
            202
        );
        let status = opening(&mut events).await;
        rpc(&mut p, "status.close", request.clone()).await.unwrap();
        release(status, &mut events).await;
        release(reply, &mut events).await;
    }
    rpc(&mut p, "ssh.close", request).await.unwrap();
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn abandoned_jump_open_is_drained_or_aborted_on_disconnect() {
    let (mut p, request, mut events, server) = delayed_connection().await;
    for disconnect in [false, true] {
        let reply = {
            let client = &p.connections[request["handle"].as_str().unwrap()].client;
            tokio::select! {
                _ = transport::dial(Some(client), "localhost", 22, None, tokio_util::sync::CancellationToken::new()) =>
                    panic!("unexpected early tunnel result"),
                reply = opening(&mut events) => reply,
            }
        };
        if disconnect {
            rpc(&mut p, "ssh.close", request.clone()).await.unwrap();
            timeout(Duration::from_secs(3), server)
                .await
                .unwrap()
                .unwrap();
            return;
        }
        release(reply, &mut events).await;
    }
}

#[tokio::test]
async fn late_status_channel_is_closed_without_exec_or_duplicate_opens() {
    let (mut p, request, mut events, server) = delayed_connection().await;
    for expired in [false, true] {
        let (code, _) = rpc(&mut p, "status.poll", request.clone()).await.unwrap();
        assert_eq!(code, 202);
        let reply = opening(&mut events).await;
        if expired {
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(4)).await;
            tokio::time::resume();
        } else {
            rpc(&mut p, "status.close", request.clone()).await.unwrap();
        }
        for _ in 0..3 {
            let result = rpc(&mut p, "status.poll", request.clone()).await;
            if expired {
                assert_eq!(result, Err(Problem(504, "REMOTE_TOOLS_STATUS_UNAVAILABLE")));
            } else {
                assert_eq!(result.unwrap().0, 202);
            }
        }
        release(reply, &mut events).await;
    }
    // A peer which never answers must not prevent the connection from closing.
    rpc(&mut p, "status.poll", request.clone()).await.unwrap();
    let Some(Event::Opening(_pending)) = timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
    else {
        panic!("expected pending channel before disconnect");
    };
    rpc(&mut p, "ssh.close", request).await.unwrap();
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap();
}
