//! Isolated WebAuthn round trips with an in-memory device and test account.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ciborium::Value as Cbor;
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use sha2::{Digest, Sha256};
use std::{
    cell::{Cell, RefCell},
    ffi::CStr,
};
use uuid::Uuid;

const ORIGIN: &str = "https://nexus.example";
const DEVICE: &str = "fcb1bcb4-f370-078c-6993-bc24d0ae3fbe";

#[derive(Default)]
struct Fixture {
    data: RefCell<Value>,
    uninitialized: Cell<bool>,
    fail: Cell<bool>,
    next: Cell<u64>,
}

impl Fixture {
    fn get(&self, key: &str) -> ResultValue {
        assert_eq!(key, "passkeys");
        Ok(self.data.borrow().clone())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        assert_eq!(key, "passkeys");
        if self.fail.get() {
            return Err(nexus_plugin::INTERNAL);
        }
        self.data.replace(value.clone());
        Ok(())
    }
}

impl Host for Fixture {
    fn invoke(&self, method: &CStr, input: Value) -> ResultValue {
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        assert_eq!(method, c"auth.account");
        let name = if self.uninitialized.get() {
            ""
        } else {
            "测试账号"
        };
        Ok(json!({"username":name}))
    }

    fn uuid(&self) -> Result<String, Problem> {
        self.next.set(self.next.get() + 1);
        Ok(format!("12345678-0000-4444-8888-{:012}", self.next.get()))
    }
}

fn request(method: &str, path: &str, body: Value) -> Request {
    Request {
        method: method.to_owned(),
        path: path.to_owned(),
        origin: ORIGIN.to_owned(),
        session: if path.starts_with("/auth/") {
            "login"
        } else {
            "owner"
        }
        .to_owned(),
        body,
        ..Request::default()
    }
}

fn options(pending: &mut Ceremonies, host: &Fixture, path: &str) -> Value {
    pending
        .http(host, request("POST", path, json!({"origin":ORIGIN})))
        .unwrap()["body"]
        .clone()
}

fn ready_at(host: &Fixture, origin: &str) -> bool {
    dispatch(
        host,
        "rpc.handle",
        json!({"method":"auth.status","input":{"origin":origin}}),
    )
    .unwrap()["body"]["ready"]
        .as_bool()
        .unwrap()
}

#[test]
fn management_and_account_checks() {
    let f = Fixture::default();
    let mut pending = Ceremonies::default();
    assert!(!ready_at(&f, ORIGIN));
    assert_eq!(
        pending.http(
            &f,
            request("POST", "/auth/options", json!({"origin":ORIGIN}))
        ),
        Err(DENIED)
    );
    let mut anonymous = request("GET", "/passkeys", Value::Null);
    anonymous.session.clear();
    assert_eq!(
        pending.http(&f, anonymous),
        Err(Problem(401, "AUTH_REQUIRED"))
    );
    assert_eq!(
        pending.http(
            &f,
            request(
                "POST",
                "/passkeys/options",
                json!({"origin":"https://other.example"})
            )
        ),
        Err(INVALID)
    );
    f.uninitialized.set(true);
    assert_eq!(
        pending.http(
            &f,
            request("POST", "/passkeys/options", json!({"origin":ORIGIN}))
        ),
        Err(Problem(409, "AUTH_ACCOUNT_UNINITIALIZED"))
    );
    assert_eq!(
        pending.http(
            &f,
            request("PATCH", "/passkeys/AA", json!({"name":"🔑".repeat(41)}))
        ),
        Err(INVALID)
    );
    assert_eq!(
        pending.http(&f, request("DELETE", "/passkeys/AA", Value::Null)),
        Err(Problem(404, "PASSKEY_NOT_FOUND"))
    );
    f.data.replace(json!([{"handle":"corrupt"}]));
    assert_eq!(
        dispatch(
            &f,
            "rpc.handle",
            json!({"method":"auth.status","input":{"origin":ORIGIN}})
        ),
        Err(FAILED)
    );
}

#[test]
fn transaction_is_bound_to_session_and_origin_and_consumed_once() {
    let f = Fixture::default();
    let mut pending = Ceremonies::default();
    let first = options(&mut pending, &f, "/passkeys/options");
    let o = &first["options"];
    assert_eq!(o["rp"]["id"], "nexus.example");
    assert_eq!(o["user"]["name"], "测试账号");
    assert_eq!(o["user"]["displayName"], "测试账号");
    assert_eq!(o["timeout"], 180000);
    assert_eq!(
        o["pubKeyCredParams"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value["alg"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [-7, -35, -36, -257, -258, -259, -37, -38, -39, -8]
    );
    assert_eq!(o["authenticatorSelection"]["userVerification"], "required");
    assert_eq!(o["authenticatorSelection"]["residentKey"], "required");
    assert!(o["authenticatorSelection"]
        .get("authenticatorAttachment")
        .is_none());
    assert_eq!(
        B64.decode(o["user"]["id"].as_str().unwrap()).unwrap().len(),
        32
    );
    let second = options(&mut pending, &f, "/passkeys/options");
    assert_eq!(second["options"]["user"]["id"], o["user"]["id"]);
    assert_ne!(second["options"]["challenge"], o["challenge"]);
    let verify = || {
        request(
            "POST",
            "/passkeys/verify",
            json!({"transaction":first["transaction"],"credential":{}}),
        )
    };
    let mut wrong = verify();
    wrong.session = "another".into();
    assert_eq!(pending.http(&f, wrong), Err(EXPIRED));
    let mut wrong = verify();
    wrong.origin = "https://other.example".into();
    assert_eq!(pending.http(&f, wrong), Err(EXPIRED));
    assert_eq!(pending.http(&f, verify()), Err(INVALID));
    assert_eq!(pending.http(&f, verify()), Err(EXPIRED));
}

fn encode(value: Cbor) -> Vec<u8> {
    let mut buf = Vec::new();
    ciborium::into_writer(&value, &mut buf).unwrap();
    buf
}

struct Device {
    key: SigningKey,
    id: Vec<u8>,
    handle: Value,
}

impl Device {
    fn new(options: &Value) -> Self {
        Self {
            key: SigningKey::from_slice(&[7; 32]).unwrap(),
            id: vec![33; 32],
            handle: options["user"]["id"].clone(),
        }
    }

    fn credential(&self, response: Value) -> Value {
        let id = B64.encode(&self.id);
        json!({"id":id,"rawId":id,"type":"public-key","authenticatorAttachment":"platform","clientExtensionResults":{},"response":response})
    }

    fn register(&self, start: &Value) -> Request {
        let pt = self.key.verifying_key().to_sec1_point(false);
        let cose = Cbor::Map(vec![
            (1.into(), 2.into()),
            (3.into(), (-7).into()),
            ((-1).into(), 1.into()),
            ((-2).into(), Cbor::Bytes(pt.x().unwrap().to_vec())),
            ((-3).into(), Cbor::Bytes(pt.y().unwrap().to_vec())),
        ]);
        let mut auth = Sha256::digest(b"nexus.example").to_vec();
        auth.push(0x45);
        auth.extend(0u32.to_be_bytes());
        auth.extend(Uuid::parse_str(DEVICE).unwrap().as_bytes());
        auth.extend((self.id.len() as u16).to_be_bytes());
        auth.extend(&self.id);
        auth.extend(encode(cose));
        let attestation = encode(Cbor::Map(vec![
            ("fmt".into(), "none".into()),
            ("attStmt".into(), Cbor::Map(vec![])),
            ("authData".into(), Cbor::Bytes(auth)),
        ]));
        let client = json!({"type":"webauthn.create","origin":ORIGIN,"challenge":start["options"]["challenge"]});
        let mut credential=self.credential(json!({"clientDataJSON":B64.encode(client.to_string()),"attestationObject":B64.encode(attestation),"transports":["internal"],"publicKeyAlgorithm":-7}));
        credential["clientExtensionResults"] = json!({"credProps":{"rk":true}});
        request(
            "POST",
            "/passkeys/verify",
            json!({"transaction":start["transaction"],"credential":credential}),
        )
    }

    fn login(&self, pending: &mut Ceremonies, f: &Fixture, count: u32) -> Request {
        let start = options(pending, f, "/auth/options");
        assert_eq!(start["options"]["userVerification"], "required");
        assert_eq!(start["options"]["timeout"], 180000);
        assert!(start["options"].get("allowCredentials").is_none());
        let client=json!({"type":"webauthn.get","origin":ORIGIN,"challenge":start["options"]["challenge"]}).to_string();
        let mut auth = Sha256::digest(b"nexus.example").to_vec();
        auth.push(5);
        auth.extend(count.to_be_bytes());
        let mut message = auth.clone();
        message.extend(Sha256::digest(client.as_bytes()));
        let signature: Signature = self.key.sign(&message);
        let credential=self.credential(json!({"clientDataJSON":B64.encode(client),"authenticatorData":B64.encode(auth),"signature":B64.encode(signature.to_der().as_bytes()),"userHandle":self.handle}));
        request("POST", "/auth/verify", json!({"credential":credential}))
    }
}

#[test]
fn registration_persistence_login_and_removal() {
    let f = Fixture::default();
    let mut pending = Ceremonies::default();
    let start = options(&mut pending, &f, "/passkeys/options");
    let device = Device::new(&start["options"]);
    let registered = pending.http(&f, device.register(&start)).unwrap();
    assert_eq!(registered["status"], 201);
    assert_eq!(
        registered["body"]["name"],
        "Ledger Nano X FIDO2 Authenticator Passkey"
    );
    assert_eq!(registered["body"]["origin"], ORIGIN);
    assert_eq!(registered["body"].as_object().unwrap().len(), 4);
    assert!(ready_at(&f, ORIGIN));
    assert!(ready_at(&f, ""));
    assert!(!ready_at(&f, "https://moved.example"));
    assert!(!ready_at(&f, &format!("{ORIGIN}:8443")));
    let id = registered["body"]["id"].as_str().unwrap();
    let path = format!("/passkeys/{id}");
    let mut pending = Ceremonies::default();
    pending
        .http(&f, request("PATCH", &path, json!({"name":"  Test  "})))
        .unwrap();
    let list = pending
        .http(&f, request("GET", "/passkeys", Value::Null))
        .unwrap();
    assert_eq!(list["body"]["items"][0]["name"], "Test");
    let next = options(&mut pending, &f, "/passkeys/options");
    assert_eq!(next["options"]["user"]["id"], device.handle);
    assert_eq!(next["options"]["excludeCredentials"][0]["id"], id);
    assert_eq!(
        pending.http(&f, device.register(&next)),
        Err(Problem(409, "PASSKEY_ALREADY_REGISTERED"))
    );
    let login = device.login(&mut pending, &f, 1);
    assert_eq!(
        pending.http(&f, login).unwrap(),
        json!({"authenticated":true,"status":200,"body":{}})
    );
    assert_eq!(
        f.data.borrow()[0]["credential"]["authenticator"]["signCount"],
        1
    );
    let login = device.login(&mut pending, &f, 1);
    assert_eq!(pending.http(&f, login), Err(DENIED));
    let login = device.login(&mut pending, &f, 2);
    f.fail.set(true);
    assert_eq!(pending.http(&f, login), Err(FAILED));
    assert_eq!(
        f.data.borrow()[0]["credential"]["authenticator"]["signCount"],
        1
    );
    f.fail.set(false);
    assert_eq!(
        pending
            .http(&f, request("DELETE", &path, Value::Null))
            .unwrap()["status"],
        204
    );
    assert!(!ready_at(&f, ORIGIN));
}

#[test]
fn only_discoverable_verified_credentials_are_accepted() {
    let f = Fixture::default();
    let mut pending = Ceremonies::default();
    let start = options(&mut pending, &f, "/passkeys/options");
    let device = Device::new(&start["options"]);
    let mut req = device.register(&start);
    req.body["credential"]["clientExtensionResults"]["credProps"]["rk"] = json!(false);
    assert_eq!(pending.http(&f, req), Err(REJECTED));
    assert!(!ready_at(&f, ORIGIN));
    let next = options(&mut pending, &f, "/passkeys/options");
    pending.http(&f, device.register(&next)).unwrap();
    for field in ["userHandle", "signature", "clientDataJSON"] {
        let mut req = device.login(&mut pending, &f, 1);
        req.body["credential"]["response"][field] = json!("AA");
        assert_eq!(pending.http(&f, req), Err(DENIED));
    }
    let mut req = device.login(&mut pending, &f, 1);
    req.body["credential"]["response"]
        .as_object_mut()
        .unwrap()
        .remove("userHandle");
    assert_eq!(pending.http(&f, req), Err(DENIED));
    let mut req = device.login(&mut pending, &f, 1);
    req.session.clear();
    assert_eq!(pending.http(&f, req), Err(EXPIRED));
    assert_eq!(
        f.data.borrow()[0]["credential"]["authenticator"]["signCount"],
        0
    );
}

#[test]
fn stopping_plugin_clears_pending_ceremonies() {
    let f = Fixture::default();
    for stop in [true, false] {
        let start = dispatch(
            &f,
            "http.handle",
            json!({
                "method":"POST","path":"/passkeys/options","session":"owner",
                "origin":ORIGIN,"body":{"origin":ORIGIN}
            }),
        )
        .unwrap();
        if stop {
            dispatch(&f, "plugin.stop", json!({})).unwrap();
        }
        assert!(reset());
        let verify = dispatch(
            &f,
            "http.handle",
            json!({
                "method":"POST","path":"/passkeys/verify","session":"owner",
                "origin":ORIGIN,"body":{"transaction":start["body"]["transaction"],"credential":{}}
            }),
        );
        assert_eq!(verify, Err(EXPIRED));
    }
    assert!(!ready_at(&f, ORIGIN));
}

#[test]
fn restore_credential_with_zero_counter_and_keep_attestation() {
    let f = Fixture::default();
    let mut pending = Ceremonies::default();
    let start = options(&mut pending, &f, "/passkeys/options");
    let device = Device::new(&start["options"]);
    pending.http(&f, device.register(&start)).unwrap();
    let saved = f.data.borrow().clone();
    let credential = &saved[0]["credential"];
    assert_eq!(credential["authenticator"]["signCount"], 0);
    assert_eq!(credential["authenticator"]["cloneWarning"], false);
    assert!(credential["attestation"]["object"].is_string());
    assert_eq!(credential["extensions"]["rk"], true);
    let restored = Fixture::default();
    for field in ["signCount", "cloneWarning"] {
        let mut damaged = saved.clone();
        damaged[0]["credential"]["authenticator"]
            .as_object_mut()
            .unwrap()
            .remove(field);
        restored.data.replace(damaged);
        assert!(matches!(records::load(&restored), Err(FAILED)));
    }
    restored.data.replace(saved.clone());
    let mut restarted = Ceremonies::default();
    for _ in 0..2 {
        let login = device.login(&mut restarted, &restored, 0);
        assert_eq!(
            restarted.http(&restored, login).unwrap()["authenticated"],
            true
        );
    }
    assert_eq!(&restored.data.borrow()[0]["credential"], credential);
    let mut changed = request(
        "POST",
        "/auth/options",
        json!({"origin":"https://other.example"}),
    );
    changed.origin = "https://other.example".into();
    assert_eq!(restarted.http(&restored, changed), Err(DENIED));
}
