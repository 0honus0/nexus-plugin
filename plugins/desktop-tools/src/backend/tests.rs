use super::*;
use base64::engine::general_purpose::STANDARD;
use std::{
    cell::{Cell, RefCell},
    ffi::CStr,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Stdio},
    sync::Arc,
    thread,
};
use tokio_rustls::rustls::{ServerConfig, ServerConnection, StreamOwned};
use yasna::Tag;

const ID: &str = "8342b0a6-cc66-4db4-bcb0-321eee9c8ae5";
const ORIGIN: &str = "https://desktop.example.test";
const SESSION: &str = "owner-session";
// Direct test services may run concurrently with the exported lifecycle.
static TEST_WORKERS: AtomicUsize = AtomicUsize::new(0);
static LIFECYCLE: Mutex<()> = Mutex::new(());
const WAIT: Duration = Duration::from_secs(5);

struct Fixture {
    conn: Value,
    login: Value,
    metadata: Value,
    pins: RefCell<HashMap<String, Value>>,
    cancelled: Cell<Option<usize>>,
}

impl Fixture {
    fn new() -> Self {
        Self {
            conn: json!({"id":ID,"type":"vnc","host":"127.0.0.1","port":5900,"domain":"","credentialId":null,"revision":1}),
            login: json!({"type":"password","username":"domain\\owner","password":"fixture","updatedAt":3}),
            metadata: json!({"id":"cred","updatedAt":3}),
            pins: RefCell::new(HashMap::new()),
            cancelled: Cell::new(None),
        }
    }

    fn rdp(port: u16) -> Self {
        let mut f = Self::new();
        f.conn["type"] = json!("rdp");
        f.conn["port"] = json!(port);
        f.conn["credentialId"] = json!("cred");
        f
    }
}

impl Fixture {
    fn get(&self, key: &str) -> Result<Value, Problem> {
        Ok(self.pins.borrow().get(key).cloned().unwrap_or_default())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        self.pins.borrow_mut().insert(key.to_owned(), value.clone());
        Ok(())
    }
}

impl Host for Fixture {
    fn invoke(&self, method: &CStr, input: Value) -> Result<Value, Problem> {
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        if method == c"request.cancelled" {
            let left = self.cancelled.get();
            self.cancelled.set(left.map(|n| n.saturating_sub(1)));
            return Ok(json!({"cancelled":left==Some(0)}));
        }
        assert_eq!(method, c"plugin.call");
        let id = &input["input"]["id"];
        if input["pluginId"] == "@nexus-terminal/connections"
            && input["method"] == "get"
            && id == ID
        {
            Ok(json!({"status":200,"body":self.conn}))
        } else if input["pluginId"] == CREDENTIALS && input["method"] == "get" && id == "cred" {
            Ok(json!({"status":200,"body":self.metadata}))
        } else if input["pluginId"] == CREDENTIALS && input["method"] == "resolve" && id == "cred" {
            Ok(json!({"status":200,"body":self.login}))
        } else {
            Err(NOT_FOUND)
        }
    }
}

fn request(mode: &str) -> Request {
    Request {
        method: "POST".into(),
        path: "/sessions".into(),
        origin: ORIGIN.into(),
        session: SESSION.into(),
        body: json!({"connectionId":ID,"mode":mode,"display":{"width":960,"height":640,"dpi":96}}),
        ..Request::default()
    }
}

fn issue(s: &mut Service, f: &Fixture, req: Request) -> Value {
    let mut res = s.handle(f, req).unwrap();
    let deadline = Instant::now() + WAIT;
    while res["status"] == 202 {
        assert_eq!(res["headers"]["Cache-Control"], "no-store");
        assert!(Instant::now() < deadline);
        thread::yield_now();
        res = s.handle(f, probe_request(&res, "poll")).unwrap();
    }
    assert_eq!(res["status"], 201);
    assert_eq!(res["headers"]["Cache-Control"], "no-store");
    res["body"]["result"].clone()
}

fn event(kind: &str) -> Value {
    json!({"id":"desktop","session":SESSION,"origin":ORIGIN,"event":kind,"path":"/desktop"})
}

fn open(result: &Value) -> Value {
    let mut req = event("open");
    req["query"] = json!({"ticket":result["ticket"]});
    req
}

fn message(bytes: &[u8], binary: bool) -> Value {
    let mut req = event("message");
    req["binary"] = json!(binary);
    req["data"] = json!(STANDARD.encode(bytes));
    req
}

fn receive(s: &mut Service, f: &Fixture) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let v = s.socket(f, event("poll"));
        if v != json!({}) {
            return v;
        }
        assert!(Instant::now() < deadline, "missing WS response");
        thread::yield_now();
    }
}

fn frame(s: &mut Service, f: &Fixture, binary: bool) -> Vec<u8> {
    let v = receive(s, f);
    let frames = v["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["binary"], binary);
    STANDARD
        .decode(frames[0]["data"].as_str().unwrap())
        .unwrap()
}

fn listener() -> (TcpListener, u16) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    l.set_nonblocking(true).unwrap();
    (l, port)
}

fn accept(l: &TcpListener) -> TcpStream {
    let deadline = Instant::now() + WAIT;
    loop {
        match l.accept() {
            Ok((c, _)) => {
                c.set_nonblocking(false).unwrap();
                c.set_read_timeout(Some(WAIT)).unwrap();
                c.set_write_timeout(Some(WAIT)).unwrap();
                return c;
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "missing TCP connection");
                thread::yield_now();
            }
            Err(e) => panic!("{e}"),
        }
    }
}

fn expect(c: &mut impl Read, bytes: &[u8]) {
    let mut got = vec![0; bytes.len()];
    c.read_exact(&mut got).unwrap();
    assert_eq!(got, bytes);
}

#[test]
fn connection_requires_explicit_domain_and_nullable_credential() {
    let f = Fixture::new();
    assert!(connection(&f, ID, None).is_ok());
    for field in [
        "id",
        "type",
        "host",
        "port",
        "domain",
        "credentialId",
        "revision",
    ] {
        let mut f = Fixture::new();
        f.conn.as_object_mut().unwrap().remove(field);
        assert!(connection(&f, ID, None).is_err(), "{field}");
    }
}

#[test]
fn cancelled_open_does_not_publish_a_grant_or_start_a_bridge() {
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let f = Fixture::new();
    f.cancelled.set(Some(0));
    assert_eq!(s.handle(&f, request("native")), Err(UNAVAILABLE));
    assert!(s.grants.is_empty());

    f.cancelled.set(None);
    let result = issue(&mut s, &f, request("native"));
    f.cancelled.set(Some(0));
    assert_eq!(s.socket(&f, open(&result))["close"], 1008);
    assert!(s.grants.is_empty() && s.peers.is_empty());
}

#[test]
fn stale_profile_never_starts_a_probe_or_grants_a_desktop() {
    for mode in ["native", "guacamole"] {
        let mut s = Service::new(Some(("127.0.0.1".into(), 4822)), &TEST_WORKERS).unwrap();
        for mut f in [Fixture::new(), Fixture::rdp(3389)] {
            f.conn["revision"] = json!(2);
            let mut req = request(mode);
            req.body["expectedUpdatedAt"] = json!(1);
            assert_eq!(
                s.handle(&f, req),
                Err(Problem(409, "DESKTOP_CONNECTION_CHANGED"))
            );
            assert!(s.probes.is_empty() && s.grants.is_empty());
        }
        let mut current = request(mode);
        current.body["expectedUpdatedAt"] = json!(1);
        assert_eq!(issue(&mut s, &Fixture::new(), current)["kind"], mode);
    }
}

#[test]
fn admission_and_limits() {
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let mut f = Fixture::new();
    assert_eq!(s.handle(&f, request("guacamole")).unwrap_err().0, 503);
    let mut req = request("native");
    req.session.clear();
    assert_eq!(s.handle(&f, req).unwrap_err().0, 401);
    for (key, value) in [
        ("trust", Value::Null),
        ("expectedUpdatedAt", Value::Null),
        ("expectedUpdatedAt", json!(-1)),
        ("expectedUpdatedAt", json!("1")),
        ("extra", json!(1)),
        ("display", json!({"width":319,"height":640,"dpi":96})),
        ("connectionId", json!("not-an-id")),
    ] {
        let mut req = request("native");
        req.body[key] = value;
        assert_eq!(s.handle(&f, req), Err(INVALID));
    }
    f.conn["type"] = json!("ssh");
    assert_eq!(s.handle(&f, request("native")).unwrap_err().0, 422);
    f.conn["type"] = json!("rdp");
    assert_eq!(s.handle(&f, request("native")).unwrap_err().0, 422);
    f.conn["credentialId"] = json!("cred");
    f.login["type"] = json!("privateKey");
    assert_eq!(s.handle(&f, request("native")).unwrap_err().0, 422);
    let mut f = Fixture::new();
    let result = issue(&mut s, &f, request("native"));
    assert_eq!(result["ticket"].as_str().unwrap().len(), 43);
    assert_eq!(result["password"], "");
    for key in ["session", "origin"] {
        let mut req = open(&result);
        req[key] = json!("mismatch");
        assert_eq!(s.socket(&f, req)["close"], 1008);
    }
    f.conn["revision"] = json!(2);
    assert_eq!(s.socket(&f, open(&result))["close"], 1011);
    let mut last = Value::Null;
    for _ in 0..MAX_GRANTS {
        last = issue(&mut s, &f, request("native"));
    }
    assert_eq!(s.handle(&f, request("native")).unwrap_err().0, 429);
    s.grants
        .get_mut(last["ticket"].as_str().unwrap())
        .unwrap()
        .expires = Instant::now();
    assert_eq!(s.socket(&f, open(&last))["close"], 1008);
    issue(&mut s, &f, request("native"));
}

#[test]
fn admission_uses_only_required_public_fields() {
    let mut f = Fixture::new();
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let grant = issue(&mut s, &f, request("native"));
    let ticket = grant["ticket"].as_str().unwrap();
    f.conn["unrelated"] = json!({"display":"ignored","items":[3,2,1]});
    f.conn["updatedAt"] = json!("unused extension");
    assert!(s.grants[ticket].revalidate(&f, false).is_ok());
    for (field, bad) in [
        ("revision", json!("1")),
        ("revision", json!(-1)),
        ("revision", Value::Null),
        ("host", json!("")),
        ("credentialId", json!("")),
        ("domain", Value::Null),
        ("port", json!(0)),
    ] {
        let mut invalid = Fixture::new();
        invalid.conn[field] = bad;
        assert!(s.handle(&invalid, request("native")).is_err(), "{field}");
    }
    assert_eq!(s.grants.len(), 1);
    assert!(s.peers.is_empty() && s.probes.is_empty());
}

#[test]
fn native_attachment_requires_only_matching_credential_metadata() {
    let mut f = Fixture::new();
    f.conn["credentialId"] = json!("cred");
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let result = issue(&mut s, &f, request("native"));
    let grant = &s.grants[result["ticket"].as_str().unwrap()];
    f.login = Value::Null;
    f.metadata["extension"] = json!({"display":"ignored"});
    assert!(grant.revalidate(&f, false).is_ok());
    for id in [Value::Null, json!("other")] {
        f.metadata["id"] = id;
        assert!(matches!(grant.revalidate(&f, false), Err(CHANGED)));
    }
}

#[test]
fn endpoint_and_credential_changes_invalidate_native_and_gateway_grants() {
    for mode in ["native", "guacamole"] {
        let mut s = Service::new(Some(("127.0.0.1".into(), 4822)), &TEST_WORKERS).unwrap();
        for (field, value) in [
            ("host", json!("other.test")),
            ("port", json!(5901)),
            ("type", json!("rdp")),
            ("domain", json!("changed")),
            ("credentialId", Value::Null),
            ("revision", json!(2)),
        ] {
            let mut f = Fixture::new();
            f.conn["credentialId"] = json!("cred");
            let result = issue(&mut s, &f, request(mode));
            f.conn[field] = value;
            assert_eq!(s.socket(&f, open(&result))["close"], 1011, "{field}");
            assert!(s.grants.is_empty() && s.peers.is_empty());
        }
        for stamp in [json!(4), Value::Null, json!("3")] {
            let mut f = Fixture::new();
            f.conn["credentialId"] = json!("cred");
            let result = issue(&mut s, &f, request(mode));
            f.metadata["updatedAt"] = stamp.clone();
            f.login["updatedAt"] = stamp;
            assert_eq!(s.socket(&f, open(&result))["close"], 1011);
            assert!(s.grants.is_empty() && s.peers.is_empty());
        }
    }
}

#[test]
fn vnc_and_expiry() {
    let (l, port) = listener();
    let mut f = Fixture::new();
    f.conn["port"] = json!(port);
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    for expire in [false, true] {
        let result = issue(&mut s, &f, request("native"));
        f.conn["auxiliary"] = json!({"label":expire});
        assert_eq!(s.socket(&f, open(&result)), json!({}));
        let mut retry = open(&result);
        retry["id"] = json!("other");
        assert_eq!(s.socket(&f, retry)["close"], 1008);
        let mut c = accept(&l);
        let greeting = b"RFB 003.008\n";
        c.write_all(greeting).unwrap();
        assert_eq!(frame(&mut s, &f, true), greeting);
        assert_eq!(s.socket(&f, message(greeting, true)), json!({}));
        expect(&mut c, greeting);
        if expire {
            issue(&mut s, &f, request("native"));
            s.expire(Instant::now() + Duration::from_secs(120));
        } else {
            s.socket(&f, event("close"));
        }
        assert_eq!(c.read(&mut [0]).unwrap(), 0);
        assert!(s.peers.is_empty() && s.grants.is_empty());
    }
}

fn gateway_session() -> (Service, Fixture, TcpStream) {
    let (l, port) = listener();
    let mut f = Fixture::new();
    f.conn["credentialId"] = json!("cred");
    f.login["password"] = json!("本地,;模拟");
    let mut s = Service::new(Some(("127.0.0.1".into(), port)), &TEST_WORKERS).unwrap();
    let result = issue(&mut s, &f, request("guacamole"));
    assert_eq!(result.as_object().unwrap().len(), 2);
    assert_eq!(s.socket(&f, open(&result)), json!({}));
    let mut c = accept(&l);
    expect(&mut c, b"6.select,3.vnc;");
    c.write_all(b"4.args,13.VERSION_1_1_0,8.hostname,4.port,8.password;")
        .unwrap();
    expect(
        &mut c,
        concat!(
            "4.size,3.960,3.640,2.96;5.audio,9.audio/L16,8.audio/L8;5.video;",
            "5.image,10.image/webp,9.image/png,10.image/jpeg;8.timezone;",
            "7.connect,13.VERSION_1_1_0,9.127.0.0.1,4.5900,6.本地,;模拟;"
        )
        .as_bytes(),
    );
    c.write_all(b"5.ready,7.fixture;").unwrap();
    assert_eq!(frame(&mut s, &f, false), b"0.,7.fixture;");
    (s, f, c)
}

#[test]
fn gateway_forwarding_and_limits() {
    let (mut s, f, mut c) = gateway_session();
    let ping = b"0.,4.ping,1.1;";
    c.write_all(b"4.name,5.A;").unwrap();
    assert_eq!(s.socket(&f, message(ping, false)), json!({}));
    assert_eq!(frame(&mut s, &f, false), ping);
    c.write_all(",连🎨;".as_bytes()).unwrap();
    assert_eq!(frame(&mut s, &f, false), "4.name,5.A;,连🎨;".as_bytes());
    let sync = b"4.sync,1.1;";
    assert_eq!(s.socket(&f, message(sync, false)), json!({}));
    expect(&mut c, sync);
    let text = "4.name,2.连🎨;";
    for byte in text.as_bytes() {
        c.write_all(&[*byte]).unwrap();
    }
    let mut got = String::new();
    while got.len() < text.len() {
        for v in receive(&mut s, &f)["frames"].as_array().unwrap() {
            assert_eq!(v["binary"], false);
            got.push_str(
                &String::from_utf8(STANDARD.decode(v["data"].as_str().unwrap()).unwrap()).unwrap(),
            );
        }
    }
    assert_eq!(got, text);
    assert_eq!(
        s.socket(&f, message(&vec![0; (1 << 20) + 1], false))["close"],
        1013
    );
    assert_eq!(c.read(&mut [0]).unwrap(), 0);
}

#[test]
fn heartbeat_with_full_gateway_output_and_late_input() {
    let (mut s, f, mut c) = gateway_session();
    let len = socket::MAX_FRAME - 16;
    let data = format!("4.name,{len}.{};", "a".repeat(len));
    assert_eq!(data.len(), socket::MAX_FRAME);
    for _ in 0..2 {
        c.write_all(data.as_bytes()).unwrap();
    }
    // Hold both 2 MiB instructions in the output queue before the browser pings.
    let deadline = Instant::now() + WAIT;
    while s.peers["desktop"].queued() < 2 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    let ping = b"0.,4.ping,1.2;";
    for beat in [b"0.,4.ping,1.1;", ping] {
        assert_eq!(s.socket(&f, message(beat, false)), json!({}));
    }
    // A truncated third instruction ends the worker with a protocol error.
    c.write_all(b"4.name,").unwrap();
    drop(c);
    while !s.peers["desktop"].finished() {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    assert_eq!(s.socket(&f, message(ping, false)), json!({}));
    let batch = receive(&mut s, &f);
    let frames = batch["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["data"], STANDARD.encode(&data));
    assert_eq!(
        frames[1],
        json!({"data":STANDARD.encode(ping),"binary":false})
    );
    assert_eq!(frame(&mut s, &f, false), data.as_bytes());
    assert_eq!(receive(&mut s, &f), json!({"close":1011}));
}

#[test]
fn shutdown_pending_handshakes_and_frame_errors() {
    let (l, port) = listener();
    let f = Fixture::new();
    let mut s = Service::new(Some(("127.0.0.1".into(), port)), &TEST_WORKERS).unwrap();
    let mut pending = Vec::new();
    for n in 0..MAX_PEERS + 3 {
        let mut req = open(&issue(&mut s, &f, request("guacamole")));
        req["id"] = json!(n.to_string());
        let result = s.socket(&f, req);
        if n == MAX_PEERS + 2 {
            assert_eq!(result["close"], 1013);
            break;
        }
        assert_eq!(result, json!({}));
        let mut c = accept(&l);
        expect(&mut c, b"6.select,3.vnc;");
        if n < 2 {
            let mut bad = if n == 0 {
                message(&[], true)
            } else {
                message(&vec![0; socket::MAX_FRAME + 1], false)
            };
            bad["id"] = json!(n.to_string());
            assert_eq!(s.socket(&f, bad)["close"], if n == 0 { 1003 } else { 1009 });
        }
        pending.push(c);
    }
    drop(s);
    for mut c in pending {
        assert_eq!(c.read(&mut [0]).unwrap(), 0);
    }
}

#[tokio::test]
async fn gateway_instructions_and_pinning() {
    for mut bad in [b"x.a;".as_slice(), b"0.1", b"2.a", b"99999.a;", b"1.\xff;"] {
        assert!(gateway::read(&mut bad).await.is_err());
    }
    let f = Fixture::rdp(3389);
    let g = Grant {
        profile: connection(&f, ID, None).unwrap(),
        credential_revision: Some(3),
        display: Display {
            width: 960,
            height: 640,
            dpi: 96,
        },
        fingerprint: Some("DD:12:34".into()),
        gateway: None,
        expires: Instant::now(),
        owner: Owner::Browser {
            session: SESSION.into(),
            origin: ORIGIN.into(),
        },
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for pinned in [false, true] {
        let (mut c, mut server) = tokio::io::duplex(4096);
        let mut reply =
            "4.args,13.VERSION_1_5_0,8.hostname,4.port,8.username,6.domain,8.password".to_owned();
        if pinned {
            reply += ",8.security,11.ignore-cert,17.cert-fingerprints,13.resize-method";
        }
        reply += ";5.ready,7.fixture;";
        server.write_all(reply.as_bytes()).await.unwrap();
        let result = gateway::handshake(&mut c, &g, resolve(&f, &g.profile).unwrap()).await;
        drop(c);
        let mut sent = String::new();
        server.read_to_string(&mut sent).await.unwrap();
        if pinned {
            assert_eq!(result.unwrap(), b"0.,7.fixture;");
            assert!(sent.ends_with("7.connect,13.VERSION_1_1_0,9.127.0.0.1,4.3389,5.owner,6.domain,7.fixture,3.any,5.false,15.sha256:dd:12:34,14.display-update;"),"{sent}");
        } else {
            assert!(result.is_err());
            assert_eq!(sent, "6.select,3.rdp;");
        }
    }
}

struct EndpointCert {
    tls: Arc<ServerConfig>,
    der: Vec<u8>,
}

impl EndpointCert {
    fn new() -> Self {
        let issued = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        let cert = issued.cert.der().clone();
        let key = tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer::from(
            issued.signing_key.serialize_der(),
        );
        let config = ServerConfig::builder_with_provider(rdp::provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert.clone()], key.into())
            .unwrap();
        Self {
            tls: Arc::new(config),
            der: cert.to_vec(),
        }
    }

    fn accept(&self, l: &TcpListener) -> StreamOwned<ServerConnection, TcpStream> {
        let mut raw = accept(l);
        expect(&mut raw, &rdp::NEGOTIATE);
        raw.write_all(&[3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 8, 0, 0, 0])
            .unwrap();
        StreamOwned::new(ServerConnection::new(self.tls.clone()).unwrap(), raw)
    }

    fn probe(&self, l: &TcpListener, s: &mut Service, f: &Fixture, req: Request) -> Value {
        thread::scope(|scope| {
            let server = scope.spawn(|| {
                let mut c = self.accept(l);
                assert_eq!(c.read(&mut [0]).unwrap(), 0);
            });
            let result = issue(s, f, req);
            server.join().unwrap();
            result
        })
    }

    fn approval(&self, port: u16, permanent: bool) -> Request {
        let mut req = request("native");
        req.body["trust"] = json!({"host":"127.0.0.1","port":port,"permanent":permanent,
            "fingerprint":rdp::fingerprint(&self.der),"previousFingerprint":null});
        req
    }
}

fn clean_path() -> Vec<u8> {
    yasna::construct_der(|w| {
        w.write_sequence(|s| {
            s.next()
                .write_tagged(Tag::context(0), |v| v.write_u32(0xd3e));
            s.next()
                .write_tagged(Tag::context(2), |v| v.write_utf8_string("ignored.invalid"));
            s.next()
                .write_tagged(Tag::context(3), |v| v.write_utf8_string(""));
            s.next()
                .write_tagged(Tag::context(6), |v| v.write_bytes(&rdp::NEGOTIATE));
        })
    })
}

#[test]
fn rdp_certificate_approval_and_bridge() {
    let (l, port) = listener();
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let f = Fixture::rdp(port);
    let cert = EndpointCert::new();
    let fp = rdp::fingerprint(&cert.der);
    let prompt = cert.probe(&l, &mut s, &f, request("native"));
    assert_eq!(prompt["kind"], "certificate");
    assert_eq!(prompt["fingerprint"], fp);
    assert!(prompt["subject"].as_str().unwrap().starts_with("CN="));
    assert!(prompt["previousFingerprint"].is_null());
    let result = cert.probe(&l, &mut s, &f, cert.approval(port, true));
    assert_eq!(result["kind"], "native");
    assert_eq!(result["domain"], "domain");
    assert_eq!(result["username"], "owner");
    assert_eq!(result["password"], "fixture");
    assert_eq!(f.pins.borrow().len(), 1);
    assert_eq!(s.socket(&f, open(&result)), json!({}));
    assert_eq!(s.socket(&f, message(&clean_path(), true)), json!({}));
    let mut c = cert.accept(&l);
    c.conn.complete_io(&mut c.sock).unwrap();
    let response = frame(&mut s, &f, true);
    yasna::parse_der(&response, |r| {
        r.read_sequence(|s| {
            assert_eq!(
                s.next().read_tagged(Tag::context(0), |v| v.read_u32())?,
                0xd3e
            );
            assert_eq!(
                s.next().read_tagged(Tag::context(6), |v| v.read_bytes())?[5],
                0xd0
            );
            assert_eq!(
                s.next().read_tagged(Tag::context(7), |v| v
                    .read_sequence(|seq| seq.next().read_bytes()))?,
                cert.der
            );
            assert_eq!(
                s.next()
                    .read_tagged(Tag::context(9), |v| v.read_utf8string())?,
                "127.0.0.1"
            );
            Ok(())
        })
    })
    .unwrap();
    let data = [
        &[0x30, 3, 2, 1, 1][..],
        &[0, 0, 0, 0],
        &[3, 0, 0, 7, 2, 0xf0, 0x80],
        &[0, 3, 1],
    ];
    c.write_all(&data.concat()).unwrap();
    c.conn.send_close_notify();
    c.flush().unwrap();
    let mut got = Vec::new();
    loop {
        let v = receive(&mut s, &f);
        if let Some(code) = v.get("close") {
            assert_eq!(code, 1000);
            break;
        }
        for msg in v["frames"].as_array().unwrap() {
            assert_eq!(msg["binary"], true);
            got.push(STANDARD.decode(msg["data"].as_str().unwrap()).unwrap());
        }
    }
    assert_eq!(got, data);

    let other = EndpointCert::new();
    let changed = other.probe(&l, &mut s, &f, request("native"));
    assert_eq!(changed["previousFingerprint"], fp);
    assert_eq!(
        other.probe(&l, &mut s, &f, other.approval(port, true))["kind"],
        "certificate"
    );
    let trusted = cert.probe(&l, &mut s, &f, request("native"));
    assert_eq!(s.socket(&f, open(&trusted)), json!({}));
    assert_eq!(s.socket(&f, message(&clean_path(), true)), json!({}));
    assert_eq!(s.socket(&f, message(b"client fixture", true)), json!({}));
    // Different certificate on the real connection: no client data may pass.
    let mut mismatch = other.accept(&l);
    assert!(mismatch.read(&mut [0]).is_err());
    assert_eq!(receive(&mut s, &f), json!({"close":1011}));
}

fn probe_request(res: &Value, operation: &str) -> Request {
    assert_eq!(res["status"], 202);
    assert_eq!(res["body"]["result"]["kind"], "pending");
    Request {
        path: format!("/sessions/{operation}"),
        body: json!({"probeId":res["body"]["result"]["probeId"]}),
        ..request("native")
    }
}

#[test]
fn probe_does_not_block_active_desktop_and_is_owned() {
    let (vnc, port) = listener();
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let mut f = Fixture::new();
    f.conn["port"] = json!(port);
    let result = issue(&mut s, &f, request("native"));
    assert_eq!(s.socket(&f, open(&result)), json!({}));
    let mut desktop = accept(&vnc);
    let (rdp, port) = listener();
    let target = Fixture::rdp(port);
    let res = s.handle(&target, request("native")).unwrap();
    let mut c = accept(&rdp);
    expect(&mut c, &rdp::NEGOTIATE);
    // The fixture deliberately withholds negotiation until cancellation.
    for operation in ["poll", "cancel"] {
        let mut req = probe_request(&res, operation);
        req.session = "another".into();
        assert_eq!(s.handle(&target, req), Err(NOT_FOUND));
        let mut req = probe_request(&res, operation);
        req.origin = "https://other.test".into();
        assert_eq!(s.handle(&target, req), Err(NOT_FOUND));
    }
    assert_eq!(s.handle(&target, probe_request(&res, "poll")).unwrap(), res);
    assert_eq!(s.socket(&f, message(b"keyboard", true)), json!({}));
    expect(&mut desktop, b"keyboard");
    desktop.write_all(b"frame").unwrap();
    assert_eq!(frame(&mut s, &f, true), b"frame");
    assert_eq!(
        s.handle(&target, probe_request(&res, "cancel")).unwrap()["status"],
        204
    );
    assert_eq!(c.read(&mut [0]).unwrap(), 0);
    assert_eq!(
        s.handle(&target, probe_request(&res, "poll")),
        Err(NOT_FOUND)
    );
    assert!(s.probes.is_empty() && s.grants.is_empty());
}

#[test]
fn abort_expire_and_shutdown_probes() {
    for mode in ["abort", "expire", "stop"] {
        let (l, port) = listener();
        let mut s = Service::new(None, &TEST_WORKERS).unwrap();
        let f = Fixture::rdp(port);
        let res = s.handle(&f, request("native")).unwrap();
        let mut c = accept(&l);
        expect(&mut c, &rdp::NEGOTIATE);
        match mode {
            "abort" => {
                f.cancelled.set(Some(0));
                assert_eq!(s.handle(&f, probe_request(&res, "poll")), Err(UNAVAILABLE));
            }
            "expire" => s.expire(Instant::now() + Duration::from_secs(30)),
            _ => drop(s),
        }
        assert_eq!(c.read(&mut [0]).unwrap(), 0);
    }
}

#[test]
fn revalidate_snapshot_before_confirming() {
    for credential_changed in [false, true] {
        let (l, port) = listener();
        let mut s = Service::new(None, &TEST_WORKERS).unwrap();
        let mut f = Fixture::rdp(port);
        let cert = EndpointCert::new();
        let res = s.handle(&f, cert.approval(port, true)).unwrap();
        let mut c = cert.accept(&l);
        assert_eq!(c.read(&mut [0]).unwrap(), 0);
        let expected = if credential_changed {
            f.login["updatedAt"] = json!(4);
            CHANGED
        } else {
            f.conn["revision"] = json!(2);
            MISSING
        };
        let deadline = Instant::now() + WAIT;
        while !s.probes.values().next().unwrap().task.is_finished() {
            assert!(Instant::now() < deadline);
            thread::yield_now();
        }
        assert_eq!(s.handle(&f, probe_request(&res, "poll")), Err(expected));
        assert!(f.pins.borrow().is_empty() && s.grants.is_empty() && s.probes.is_empty());
    }
}

#[test]
fn late_input_preserves_final_output_and_normal_close() {
    let (l, port) = listener();
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let mut f = Fixture::new();
    f.conn["port"] = json!(port);
    let result = issue(&mut s, &f, request("native"));
    assert_eq!(s.socket(&f, open(&result)), json!({}));
    let mut c = accept(&l);
    c.write_all(b"final").unwrap();
    drop(c);
    let deadline = Instant::now() + WAIT;
    while !s.peers["desktop"].finished() {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    assert_eq!(s.socket(&f, message(b"late", true)), json!({}));
    assert_eq!(frame(&mut s, &f, true), b"final");
    assert_eq!(receive(&mut s, &f), json!({"close":1000}));
}

#[test]
fn fragmented_gateway_instructions() {
    let mut parser = gateway::Instructions::default();
    let text = "4.name,5.A;,连🎨;";
    for byte in &text.as_bytes()[..text.len() - 1] {
        assert!(parser.push(&[*byte]).unwrap().is_none());
    }
    assert_eq!(
        parser.push(b";4.sync,1.2;0.,").unwrap().unwrap(),
        format!("{text}4.sync,1.2;").as_bytes()
    );
    assert!(parser.finish().is_err());
    for bad in [
        b"4.name,1.\xFF;".as_slice(),
        b"1.x!",
        b"12345678.",
        b"0..",
        b"2097153.",
    ] {
        assert!(gateway::Instructions::default().push(bad).is_err());
    }
    assert!(!gateway::is_ping(b"0.,4.ping,2.x;"));
    assert!(!gateway::is_ping(b"0.,4.ping,1.1;4.sync,1.2;"));
}

#[tokio::test]
async fn malformed_desktop_handshakes() {
    for bad in [
        vec![0x30],
        vec![0x30, 0],
        [clean_path(), vec![0]].concat(),
        vec![0; (128 << 10) + 1],
    ] {
        assert!(rdp::clean_path(&bad).is_err());
    }
    for mut bad in [
        &[3, 1, 0, 7][..],
        &[0x30, 0x80],
        &[0x30, 0x83, 0x40, 0, 0],
        &[0, 1],
        &[0, 128, 0],
        &[9, 20],
    ] {
        assert!(rdp::frame(&mut bad, &mut false).await.is_err());
    }
}

#[test]
fn temporary_approval_and_browser_contracts() {
    let mut s = Service::new(Some(("127.0.0.1".into(), 4822)), &TEST_WORKERS).unwrap();
    let f = Fixture::new();
    let mut cases = Vec::new();
    for mode in ["guacamole", "native"] {
        let mut req = request(mode);
        if mode == "native" {
            req.body["expectedUpdatedAt"] = json!(1);
        }
        let input = req.body.clone();
        cases.push(json!({"input":input,"output":{"result":issue(&mut s,&f,req)}}));
    }
    let (l, port) = listener();
    let f = Fixture::rdp(port);
    let cert = EndpointCert::new();
    for req in [request("native"), cert.approval(port, false)] {
        let input = req.body.clone();
        let result = cert.probe(&l, &mut s, &f, req);
        assert_eq!(
            result["kind"],
            if input.get("trust").is_some() {
                "native"
            } else {
                "certificate"
            }
        );
        cases.push(json!({"input":input,"output":{"result":result}}));
    }
    assert!(f.pins.borrow().is_empty());
    if std::env::var("NEXUS_TEST_DESKTOP_CONTRACT").as_deref() != Ok("1") {
        return;
    }
    let mut node=Command::new("node").args(["--input-type=module","-e",r#"
        import { readFileSync } from "node:fs"
        import { DesktopSessionInputSchema, DesktopSessionResponseSchema } from "./src/shared/desktop-session.ts"
        for (const { input, output } of JSON.parse(readFileSync(0, "utf8"))) {
            DesktopSessionInputSchema.parse(input)
            DesktopSessionResponseSchema.parse(output)
        }
    "#]).stdin(Stdio::piped()).spawn().unwrap();
    serde_json::to_writer(node.stdin.take().unwrap(), &cases).unwrap();
    assert!(node.wait().unwrap().success());
}

#[test]
fn cancelled_lookup_does_not_block_runtime_shutdown() {
    use std::net::{SocketAddr, ToSocketAddrs};
    use std::sync::mpsc::{channel, Receiver, Sender};

    struct DelayedLookup {
        started: Sender<()>,
        release: Receiver<()>,
        done: Sender<()>,
    }
    impl ToSocketAddrs for DelayedLookup {
        type Iter = std::iter::Empty<SocketAddr>;

        fn to_socket_addrs(&self) -> std::io::Result<Self::Iter> {
            self.started.send(()).unwrap();
            self.release.recv_timeout(WAIT).unwrap();
            self.done.send(()).unwrap();
            Ok(std::iter::empty())
        }
    }
    let (started, start) = channel();
    let (resume, release) = channel();
    let (done, finish) = channel();
    let _guard = LIFECYCLE.lock().unwrap();
    let s = Service::new(None, &WORKERS).unwrap();
    let lookup = s.runtime.spawn(socket::addresses(DelayedLookup {
        started,
        release,
        done,
    }));
    start.recv_timeout(WAIT).unwrap();
    lookup.abort();
    assert!(s.runtime.block_on(lookup).unwrap_err().is_cancelled());
    let before = Instant::now();
    drop(s);
    assert!(before.elapsed() < Duration::from_secs(1));
    assert!(finish.try_recv().is_err());
    assert!(!reset(), "retired runtime still resolving a name");
    resume.send(()).unwrap();
    finish.recv_timeout(WAIT).unwrap();
    let until = Instant::now() + WAIT;
    while WORKERS.load(Ordering::Acquire) != 0 {
        assert!(Instant::now() < until);
        thread::yield_now();
    }
}

#[test]
fn lifecycle_releases_idle_runtime_and_stops_live_peers() {
    let _guard = LIFECYCLE.lock().unwrap();
    let (l, port) = listener();
    let mut f = Fixture::new();
    f.conn["port"] = json!(port);
    let req = json!({"method":"POST","path":"/sessions","session":SESSION,"origin":ORIGIN,"body":request("native").body});
    let res = dispatch(&f, "http.handle", req).unwrap();
    assert_eq!(
        dispatch(&f, "ws.handle", open(&res["body"]["result"])).unwrap(),
        json!({})
    );
    let mut c = accept(&l);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    assert!(DESKTOPS.lock().unwrap().is_some());
    dispatch(&f, "plugin.stop", json!({})).unwrap();
    assert_eq!(c.read(&mut [0]).unwrap(), 0);
    assert!(reset());
    assert!(DESKTOPS.lock().unwrap().is_none());
    assert_eq!(
        dispatch(&f, "ws.handle", open(&res["body"]["result"])).unwrap(),
        json!({"close":1008})
    );
    let modes = json!({"method":"GET","path":"/modes","session":SESSION,"origin":ORIGIN});
    assert_eq!(dispatch(&f, "http.handle", modes).unwrap()["status"], 200);
    dispatch(&f, "plugin.tick", json!({})).unwrap();
    assert!(DESKTOPS.lock().unwrap().is_none());
    assert!(reset());
}

#[test]
fn rpc_admission_is_private_and_cannot_attach_or_revoke_browser_grants() {
    let mut s = Service::new(None, &TEST_WORKERS).unwrap();
    let mut f = Fixture::new();
    f.conn["credentialId"] = json!("cred");
    let mut args = request("native").body;
    args["expectedUpdatedAt"] = json!(1);
    let result = s
        .rpc(&f, json!({"method":"session.open","input":args}))
        .unwrap();
    let body = &result["body"];
    assert_eq!(body["kind"], "clientRequired");
    for key in ["password", "username", "ticket", "host"] {
        assert!(body.get(key).is_none());
    }
    let id = &body["sessionId"];
    assert_eq!(s.socket(&f, open(&json!({"ticket":id})))["close"], 1008);
    let browser = issue(&mut s, &f, request("native"));
    let wrong = json!({"sessionId":browser["ticket"]});
    assert_eq!(
        s.rpc(&f, json!({"method":"session.state","input":wrong})),
        Err(NOT_FOUND)
    );
    s.rpc(&f, json!({"method":"session.close","input":wrong}))
        .unwrap();
    assert!(s.grants.contains_key(browser["ticket"].as_str().unwrap()));
    for _ in 0..2 {
        s.rpc(
            &f,
            json!({"method":"session.close","input":{"sessionId":id}}),
        )
        .unwrap();
    }
    assert_eq!(s.grants.len(), 1);
}

#[test]
fn rpc_rdp_reprobes_before_remembering_and_consumes_confirmation_once() {
    let (listener, port) = listener();
    let cert = EndpointCert::new();
    let f = Fixture::rdp(port);
    let mut service = Service::new(None, &TEST_WORKERS).unwrap();
    let mut args = request("native").body;
    args["expectedUpdatedAt"] = json!(1);
    let probe = |s: &mut Service, method: &str, input: Value| {
        thread::scope(|scope| {
            let server = scope.spawn(|| {
                let mut stream = cert.accept(&listener);
                assert_eq!(stream.read(&mut [0]).unwrap(), 0);
            });
            let admission = s.rpc(&f, json!({"method":method,"input":input})).unwrap();
            assert_eq!(admission["status"], 202);
            let id = &admission["body"]["operationId"];
            assert!(id.is_string());
            let mut req = request("native");
            req.path = "/sessions/cancel".into();
            req.body = json!({"probeId":id});
            assert_eq!(s.handle(&f, req), Err(NOT_FOUND));
            let deadline = Instant::now() + WAIT;
            loop {
                let result = s
                    .rpc(
                        &f,
                        json!({"method":"operation.poll","input":{"operationId":id}}),
                    )
                    .unwrap();
                if result["status"] == 200 {
                    server.join().unwrap();
                    break result["body"].clone();
                }
                assert!(Instant::now() < deadline);
                thread::yield_now();
            }
        })
    };
    let prompt = probe(&mut service, "session.open", args);
    assert_eq!(prompt["kind"], "confirmation");
    assert_eq!(prompt["fingerprint"], rdp::fingerprint(&cert.der));
    let input = json!({"challengeId":prompt["challengeId"],"decision":"remember"});
    let result = probe(&mut service, "session.confirm", input.clone());
    assert_eq!(result["kind"], "clientRequired");
    assert_eq!(
        service.rpc(&f, json!({"method":"session.confirm","input":input})),
        Err(NOT_FOUND)
    );
    assert_eq!(f.pins.borrow().len(), 1);
    assert!(result.get("password").is_none());
}
