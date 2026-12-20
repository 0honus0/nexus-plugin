use super::*;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as B64},
    Engine,
};
use openidconnect::{url::form_urlencoded, HttpRequest, HttpResponse};
use ring::{
    digest::{digest, SHA256},
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::CStr,
    io,
    time::{SystemTime, UNIX_EPOCH},
};

const ISSUER: &str = "https://issuer.invalid";
const SITE: &str = "https://localhost:4431";

#[derive(Default)]
struct Store(RefCell<Value>, RefCell<Value>);

impl Store {
    fn get(&self, key: &str) -> Reply {
        assert_eq!(key, CONFIG);
        Ok(self.0.borrow().clone())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        assert_eq!(key, CONFIG);
        assert!(!value.to_string().contains("fixture-only"));
        self.0.replace(value.clone());
        Ok(())
    }
}

impl Host for Store {
    fn invoke(&self, method: &CStr, input: Value) -> Reply {
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"secret.get" {
            assert_eq!(input["id"], CLIENT_SECRET);
            return Ok(json!({"value":self.1.borrow().clone()}));
        }
        if method == c"storage.commit" {
            assert_eq!(input["secret"]["id"], CLIENT_SECRET);
            self.1.replace(input["secret"]["value"].clone());
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        Err(INTERNAL)
    }

    fn uuid(&self) -> Result<String, Problem> {
        Ok("transaction".into())
    }
}

type Params = HashMap<String, String>;

fn key() -> EcdsaKeyPair {
    let rng = SystemRandom::new();
    let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(alg, &rng).unwrap();
    EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &rng).unwrap()
}

// All provider callbacks in the unit suite are in memory. The host's
// TestNativeOIDC exercises the actual TLS transport and browser separately.
struct Issuer {
    key: EcdsaKeyPair,
    offered: RefCell<Option<Params>>,
    discoveries: Cell<usize>,
    auth: &'static str,
}

impl Issuer {
    fn new(auth: &'static str) -> Self {
        Self {
            key: key(),
            offered: RefCell::default(),
            discoveries: Cell::new(0),
            auth,
        }
    }

    fn authorize(&self, start: &Value, code: &str) -> String {
        let url = Url::parse(start["body"]["authorizationUrl"].as_str().unwrap()).unwrap();
        assert_eq!(url.path(), "/authorize");
        let params: Params = url.query_pairs().into_owned().collect();
        assert_eq!(params["response_type"], "code");
        assert_eq!(params["response_mode"], "query");
        assert_eq!(params["scope"], "openid");
        assert_eq!(params["client_id"], "fixture");
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["redirect_uri"], format!("{SITE}{CALLBACK}"));
        for field in ["state", "nonce", "code_challenge"] {
            assert_eq!(B64.decode(&params[field]).unwrap().len(), 32);
        }
        let result = format!("?state={}&code={code}", params["state"]);
        self.offered.replace(Some(params));
        result
    }

    fn exchange(&self, req: HttpRequest) -> Value {
        assert_eq!(req.method(), "POST");
        let query = self.offered.take().unwrap();
        let data: Params = form_urlencoded::parse(req.body()).into_owned().collect();
        assert_eq!(data["redirect_uri"], query["redirect_uri"]);
        assert_eq!(data["grant_type"], "authorization_code");
        assert_eq!(
            B64.encode(digest(&SHA256, data["code_verifier"].as_bytes())),
            query["code_challenge"]
        );
        match self.auth {
            "client_secret_basic" => assert_eq!(
                req.headers()["authorization"],
                format!("Basic {}", STANDARD.encode("fixture:fixture-only"))
            ),
            "client_secret_post" => assert_eq!(data["client_secret"], "fixture-only"),
            "none" => {
                assert!(!req.headers().contains_key("authorization"));
                assert!(!data.contains_key("client_secret"));
                assert_eq!(data["client_id"], "fixture");
            }
            _ => unreachable!(),
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let hash = digest(&SHA256, b"fixture-token");
        let mut claims = json!({
            "iss":ISSUER,"aud":"fixture","sub":"fixture-owner","nonce":query["nonce"],
            "iat":now,"exp":now+120,"at_hash":B64.encode(&hash.as_ref()[..16])
        });
        match data["code"].as_str() {
            "nonce" => claims["nonce"] = json!("other"),
            "subject" => claims["sub"] = json!("other"),
            "issuer" => claims["iss"] = json!("https://other.invalid"),
            "audience" => claims["aud"] = json!("other"),
            "expired" => claims["exp"] = json!(now - 60),
            "future" => claims["iat"] = json!(now + 180),
            "early" => claims["nbf"] = json!(now + 300),
            "party" => claims["azp"] = json!("other"),
            "multiple" => claims["aud"] = json!(["fixture", "other"]),
            "authorized" => {
                claims["aud"] = json!(["fixture", "other"]);
                claims["azp"] = json!("fixture");
            }
            "hash" => claims["at_hash"] = json!("wrong"),
            _ => {}
        }
        let content = format!(
            "{}.{}",
            B64.encode(r#"{"alg":"ES256"}"#),
            B64.encode(claims.to_string())
        );
        let signature = self
            .key
            .sign(&SystemRandom::new(), content.as_bytes())
            .unwrap();
        let sig = if data["code"] == "signature" {
            B64.encode([0u8; 64])
        } else {
            B64.encode(signature)
        };
        json!({"token_type":"Bearer","access_token":"fixture-token","id_token":format!("{content}.{sig}")})
    }
}

impl SyncHttpClient for Issuer {
    type Error = io::Error;
    fn call(&self, req: HttpRequest) -> Result<HttpResponse, io::Error> {
        assert_eq!(req.uri().host(), Some("issuer.invalid"));
        let data = match req.uri().path() {
            DISCOVERY => {
                self.discoveries.set(self.discoveries.get() + 1);
                json!({"issuer":ISSUER,"authorization_endpoint":format!("{ISSUER}/authorize"),
                    "token_endpoint":format!("{ISSUER}/token"),"jwks_uri":format!("{ISSUER}/keys"),
                    "response_types_supported":["code"],"subject_types_supported":["public"],
                    "id_token_signing_alg_values_supported":["ES256"]})
            }
            "/keys" => {
                let public = self.key.public_key().as_ref();
                json!({"keys":[{"kty":"EC","crv":"P-256","x":B64.encode(&public[1..33]),"y":B64.encode(&public[33..])}]})
            }
            "/token" => self.exchange(req),
            _ => panic!("unexpected endpoint"),
        };
        Ok(openidconnect::http::Response::builder()
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&data).unwrap())
            .unwrap())
    }
}

fn binding_body(auth: &str) -> Value {
    json!({"issuer":format!("{ISSUER}{DISCOVERY}"),"clientId":"fixture","clientSecret":"fixture-only","origin":SITE,"authMethod":auth})
}

fn post(
    service: &mut Service<Issuer>,
    host: &Store,
    path: &str,
    session: &str,
    body: Value,
) -> Reply {
    service.handle(
        host,
        Request {
            path: path.into(),
            query: if matches!(path, "/binding/start" | "/binding/finish") {
                [("expectedRevision".into(), read(host)?.revision.to_string())].into()
            } else {
                Default::default()
            },
            method: "POST".into(),
            session: session.into(),
            origin: SITE.into(),
            body,
            ..Request::default()
        },
    )
}

fn ready_at(host: &Store, origin: &str) -> bool {
    dispatch(host, LOGIN_STATUS, json!({"origin":origin})).unwrap()["body"]["ready"] == true
}

#[test]
fn verified_binding_and_login() {
    let host = Store::default();
    let mut service = Service::new(Issuer::new("client_secret_basic"));
    let start = binding_body("client_secret_basic");
    assert!(!ready_at(&host, SITE));
    assert_eq!(
        post(&mut service, &host, "/binding/start", "", start.clone()),
        Err(Problem(401, "AUTH_REQUIRED"))
    );
    let response = post(&mut service, &host, "/binding/start", "owner", start).unwrap();
    let query = service.http.authorize(&response, "bind");
    let finish = json!({"transaction":response["body"]["transaction"],"query":query});
    assert!(post(
        &mut service,
        &host,
        "/binding/finish",
        "other",
        finish.clone()
    )
    .is_err());
    assert!(!ready_at(&host, SITE));
    let bound = post(
        &mut service,
        &host,
        "/binding/finish",
        "owner",
        finish.clone(),
    )
    .unwrap();
    assert!(bound.get("authenticated").is_none());
    assert!(ready_at(&host, SITE));
    assert!(ready_at(&host, ""));
    assert!(!ready_at(&host, "https://moved.example"));
    assert!(!ready_at(&host, "https://localhost:8443"));
    assert!(!bound.to_string().contains("fixture-only"));
    assert!(!bound.to_string().contains("Secret"));
    assert!(host.0.borrow().get("clientSecret").is_none());
    assert_eq!(*host.1.borrow(), "fixture-only");
    assert!(post(&mut service, &host, "/binding/finish", "owner", finish).is_err());
    let denied = Err(Problem(401, "OIDC_LOGIN_FAILED"));
    for code in [
        "nonce",
        "subject",
        "issuer",
        "audience",
        "signature",
        "expired",
        "future",
        "early",
        "party",
        "multiple",
        "hash",
        "authorized",
        "rotated",
        "ok",
    ] {
        let started = post(
            &mut service,
            &host,
            "/auth/start",
            "browser",
            json!({"origin":SITE}),
        )
        .unwrap();
        let body = json!({"query":service.http.authorize(&started,code)});
        if code == "rotated" {
            service.http.key = key();
        }
        assert_eq!(
            post(&mut service, &host, "/auth/finish", "other", body.clone()),
            denied
        );
        let result = post(&mut service, &host, "/auth/finish", "browser", body.clone());
        if matches!(code, "ok" | "rotated" | "authorized") {
            assert_eq!(result.unwrap()["authenticated"], true);
        } else {
            assert_eq!(result, denied, "{code}");
        }
        assert!(service.http.offered.borrow().is_none());
        assert_eq!(
            post(&mut service, &host, "/auth/finish", "browser", body),
            denied
        );
    }
    assert_eq!(service.http.discoveries.get(), 1);
    let cleared = service
        .handle(
            &host,
            Request {
                path: "/configuration".into(),
                method: "DELETE".into(),
                query: [("expectedRevision".into(), "1".into())].into(),
                session: "owner".into(),
                ..Request::default()
            },
        )
        .unwrap();
    assert!(cleared["body"]["config"].is_null());
    assert!(host.1.borrow().is_null());
    assert!(!ready_at(&host, SITE));
}

#[test]
fn public_client_and_secret_post() {
    for method in ["none", "client_secret_post"] {
        let host = Store::default();
        let mut service = Service::new(Issuer::new(method));
        let response = post(
            &mut service,
            &host,
            "/binding/start",
            "owner",
            binding_body(method),
        )
        .unwrap();
        let query = service.http.authorize(&response, "bind");
        let finish = json!({"transaction":response["body"]["transaction"],"query":query});
        post(&mut service, &host, "/binding/finish", "owner", finish).unwrap();
        assert_eq!(host.1.borrow().is_null(), method == "none");
        assert!(ready_at(&host, SITE));
    }
}

#[test]
fn verified_configuration_only() {
    let host = Store::default();
    let mut service = Service::new(Issuer::new("none"));
    for (field, value) in [
        ("subject", "manual"),
        ("issuer", "http://issuer.invalid"),
        ("origin", "https://different.invalid"),
        ("origin", "http://example.invalid"),
        ("issuer", "https://user@issuer.invalid"),
        ("issuer", "https://issuer.invalid?query"),
    ] {
        let mut body = binding_body("none");
        body[field] = json!(value);
        assert_eq!(
            post(&mut service, &host, "/binding/start", "owner", body)
                .unwrap_err()
                .0,
            400
        );
    }
    assert_eq!(service.http.discoveries.get(), 0);
    let mut request = binding_body("client_secret_basic");
    let previous = binding(request.clone(), SITE, None).unwrap();
    request["clientSecret"] = json!("");
    assert!(binding(request.clone(), SITE, Some(&previous)).is_ok());
    request["clientId"] = json!("other");
    assert!(matches!(
        binding(request, SITE, Some(&previous)),
        Err(Problem(400, "OIDC_SECRET_REQUIRED"))
    ));
    host.0.replace(json!({"issuer":ISSUER}));
    assert!(!ready_at(&host, SITE));
}

#[test]
fn challenge_lifetime_and_ownership() {
    let host = Store::default();
    let mut service = Service::new(Issuer::new("none"));
    for case in ["expired", "changed", "issuer", "error", "deleted"] {
        host.0.replace(Value::Null);
        let result = post(
            &mut service,
            &host,
            "/binding/start",
            "owner",
            binding_body("none"),
        )
        .unwrap();
        let mut query = service.http.authorize(&result, "bind");
        let state = service.http.offered.borrow().as_ref().unwrap()["state"].clone();
        match case {
            "expired" => service.pending.get_mut(&state).unwrap().expires = Instant::now(),
            "changed" => {
                let mut replacement = binding(binding_body("none"), SITE, None).unwrap();
                replacement.subject = "different owner".into();
                Snapshot::default()
                    .store(&host, Some(replacement), None)
                    .unwrap();
            }
            "issuer" => query.push_str("&iss=https%3A%2F%2Fother.invalid"),
            "error" => query.push_str("&error=access_denied"),
            "deleted" => {
                service
                    .handle(
                        &host,
                        Request {
                            method: "DELETE".into(),
                            query: [("expectedRevision".into(), "0".into())].into(),
                            path: "/configuration".into(),
                            session: "owner".into(),
                            ..Request::default()
                        },
                    )
                    .unwrap();
            }
            _ => unreachable!(),
        }
        let previous = host.get(CONFIG).unwrap();
        let body = json!({"query":query,"transaction":result["body"]["transaction"]});
        assert_eq!(
            post(&mut service, &host, "/binding/finish", "owner", body),
            Err(Problem(400, "OIDC_BINDING_FAILED"))
        );
        assert!(service.http.offered.borrow().is_some());
        assert_eq!(host.get(CONFIG).unwrap(), previous);
        assert!(service.pending.is_empty());
    }
}

// Two settings windows, same signed-in owner. Normal provider responses only.
#[test]
fn configuration_revision_tracks_edits_clears_and_restarts() {
    let host = Store::default();
    let mut service = Service::new(Issuer::new("none"));
    let request = |method: &str, path: &str, rev: &str, body: Value| Request {
        method: method.into(),
        path: path.into(),
        session: "owner".into(),
        origin: SITE.into(),
        body,
        query: if method == "GET" {
            Default::default()
        } else {
            [("expectedRevision".into(), rev.into())].into()
        },
        ..Request::default()
    };
    let read = || request("GET", "/configuration", "", Value::Null);
    let remove = |rev: &str| request("DELETE", "/configuration", rev, Value::Null);
    let start = |rev: &str| request("POST", "/binding/start", rev, binding_body("none"));
    let verify = |s: &mut Service<Issuer>, rev: &str| {
        let response = s.handle(&host, start(rev)).unwrap();
        let query = s.http.authorize(&response, "bind");
        request(
            "POST",
            "/binding/finish",
            rev,
            json!({"transaction":response["body"]["transaction"],"query":query}),
        )
    };
    let changed = Err(Problem(409, "OIDC_CONFIGURATION_CHANGED"));
    assert_eq!(
        service.handle(&host, read()).unwrap()["body"]["revision"],
        "0"
    );
    let first = verify(&mut service, "0");
    let saved = service.handle(&host, first).unwrap();
    assert_eq!(saved["body"]["revision"], "1");
    assert_eq!(service.handle(&host, start("0")), changed);
    let awaiting = verify(&mut service, "1");
    let second = verify(&mut service, "1");
    let rebound = service.handle(&host, second).unwrap();
    assert_eq!(rebound["body"]["revision"], "2");
    assert_eq!(service.handle(&host, awaiting), changed);
    assert_eq!(service.handle(&host, remove("1")), changed);
    assert_eq!(service.handle(&host, start("1")), changed);
    service = Service::new(Issuer::new("none"));
    assert_eq!(service.handle(&host, read()).unwrap(), rebound);
    let cleared = service.handle(&host, remove("2")).unwrap();
    assert_eq!(cleared["body"]["revision"], "3");
    assert!(cleared["body"]["config"].is_null());
    assert!(host.1.borrow().is_null());
    assert!(!ready_at(&host, SITE));
    service = Service::new(Issuer::new("none"));
    assert_eq!(service.handle(&host, read()).unwrap(), cleared);
    let third = verify(&mut service, "3");
    let latest = service.handle(&host, third).unwrap();
    assert_eq!(latest["body"]["revision"], "4");
    assert_eq!(service.handle(&host, remove("2")), changed);
    assert_eq!(service.handle(&host, read()).unwrap(), latest);
    assert!(ready_at(&host, SITE));
}

#[test]
fn configuration_requires_a_revision_before_mutation() {
    let host = Store::default();
    let mut service = Service::new(Issuer::new("none"));
    let mut bound = binding(binding_body("none"), SITE, None).unwrap();
    bound.subject = "fixture-owner".into();
    host.set(CONFIG, &json!(bound)).unwrap();
    let request = |method: &str, path: &str| Request {
        method: method.into(),
        path: path.into(),
        session: "owner".into(),
        origin: SITE.into(),
        ..Request::default()
    };
    assert!(!ready_at(&host, SITE));
    assert_eq!(
        service.handle(&host, request("GET", "/configuration")),
        Err(FAILED)
    );
    assert_eq!(host.get(CONFIG).unwrap(), json!(bound));
    Snapshot::default().store(&host, Some(bound), None).unwrap();
    let original = host.get(CONFIG).unwrap();
    let first = service
        .handle(&host, request("GET", "/configuration"))
        .unwrap();
    assert_eq!(first["body"]["revision"], "1");
    assert_eq!(first["body"]["config"]["subject"], "fixture-owner");
    for (method, path) in [
        ("DELETE", "/configuration"),
        ("POST", "/binding/start"),
        ("POST", "/binding/finish"),
    ] {
        assert_eq!(service.handle(&host, request(method, path)), Err(INVALID));
    }
    assert_eq!(host.get(CONFIG).unwrap(), original);
    assert_eq!(service.http.discoveries.get(), 0);
    assert!(service.pending.is_empty());
}
