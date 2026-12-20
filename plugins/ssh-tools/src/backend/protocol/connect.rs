use super::*;
use crate::protocol::transport::{self, Proxy, FAILED};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use russh::keys::{
    decode_secret_key, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate,
};
use sha2::{Digest, Sha256};
use std::{sync::OnceLock, time::Instant};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};
use zeroize::Zeroize;

const BAD_KEY: Problem = Problem(400, "SSH_PRIVATE_KEY_INVALID");
const AUTH: Problem = Problem(502, "SSH_AUTHENTICATION_FAILED");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    #[serde(default)]
    host: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    private_key: String,
    #[serde(default)]
    passphrase: String,
    #[serde(default)]
    host_key_fingerprint: String,
    #[serde(default)]
    jump_handle: String,
    #[serde(default)]
    proxy: Option<Proxy>,
    terminal: Option<terminal::Pty>,
}

impl Drop for Options {
    fn drop(&mut self) {
        self.private_key.zeroize();
        self.passphrase.zeroize();
        self.password.zeroize();
    }
}

impl Options {
    fn key(&self) -> Result<PrivateKey, Problem> {
        let pem = self.private_key.trim();
        if pem.len() > 65536 || self.passphrase.len() > 4096 {
            return Err(BAD_KEY);
        }
        // russh can also read a key embedded in a larger string. SSH login accepts
        // exactly one PEM block and never silently ignores a second key.
        let label = pem
            .lines()
            .next()
            .and_then(|line| line.strip_prefix("-----BEGIN "))
            .and_then(|s| s.strip_suffix("-----"))
            .ok_or(Problem(400, "SSH_PRIVATE_KEY_REQUIRED"))?;
        if !matches!(
            label,
            "OPENSSH PRIVATE KEY"
                | "PRIVATE KEY"
                | "ENCRYPTED PRIVATE KEY"
                | "RSA PRIVATE KEY"
                | "EC PRIVATE KEY"
        ) || !pem.ends_with(&format!("-----END {label}-----"))
            || pem.matches("-----BEGIN ").count() != 1
            || pem.matches("-----END ").count() != 1
        {
            return Err(BAD_KEY);
        }
        let phrase = (!self.passphrase.is_empty()).then_some(self.passphrase.as_str());
        decode_secret_key(pem, phrase).map_err(|_| BAD_KEY)
    }
}

// No TOFU here. An unknown host only yields its fingerprint to the caller.
// Authentication is possible only on a separately pinned request.
pub(super) struct Verifier {
    pin: String,
    observed: Arc<OnceLock<(String, String)>>,
}

impl client::Handler for Verifier {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        server: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let (fingerprint, public) = match server {
            PublicKeyOrCertificate::PublicKey { key, .. } => (
                key.fingerprint(HashAlg::Sha256).to_string(),
                key.to_openssh()?,
            ),
            PublicKeyOrCertificate::Certificate(cert) => (
                format!(
                    "SHA256:{}",
                    STANDARD_NO_PAD.encode(Sha256::digest(cert.to_bytes()?))
                ),
                cert.to_openssh()?,
            ),
        };
        let accepted = fingerprint == self.pin;
        let _ = self.observed.set((fingerprint, public));
        Ok(accepted)
    }
}

fn failure(error: russh::Error) -> Problem {
    match error {
        russh::Error::NoCommonAlgo { .. } => Problem(502, "SSH_ALGORITHM_MISMATCH"),
        russh::Error::IO(err) => transport::io_error(err),
        russh::Error::NotAuthenticated | russh::Error::UnsupportedAuthMethod => AUTH,
        _ => FAILED,
    }
}

const HANDSHAKE: Duration = Duration::from_secs(20);
const RETENTION: Duration = Duration::from_secs(30);
const EXPIRED: Problem = Problem(404, "SSH_CONNECTION_CLOSED");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ticket {
    job: String,
}

enum Outcome {
    Rejected(String),
    Connected(Box<Connection>, String, Option<String>),
}

struct Job {
    upstream: String,
    worker: AbortOnDropHandle<()>,
    result: Option<Result<Outcome, Problem>>,
}

// Workers hold only a weak reference. Expiry can release even a completed
// client with no further RPC, and dropping the registry aborts every worker.
#[derive(Default)]
pub(super) struct Jobs(Arc<Mutex<HashMap<String, Job>>>);

impl Jobs {
    pub(super) fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    pub(super) fn cancel_upstream(&self, handle: &str) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, job| job.upstream != handle);
    }

    #[cfg(test)]
    pub(super) fn connected(&self, id: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|job| matches!(job.result, Some(Ok(Outcome::Connected(..)))))
    }

    fn start(&self, o: Options, jump: Option<Arc<Client>>) -> Response {
        let upstream = o.jump_handle.clone();
        let id = token();
        let ticket = json!({"job":id});
        let key = id.clone();
        let registry = Arc::downgrade(&self.0);
        // Insert under the same lock used by a fast failure to post its result.
        let mut jobs = self.0.lock().map_err(|_| INTERNAL)?;
        let worker = tokio::spawn(async move {
            let result = timeout(HANDSHAKE, establish(o, jump))
                .await
                .unwrap_or(Err(Problem(504, "SSH_HANDSHAKE_TIMEOUT")));
            {
                let Some(registry) = registry.upgrade() else {
                    return;
                };
                let mut jobs = registry.lock().unwrap_or_else(|e| e.into_inner());
                let Some(job) = jobs.get_mut(&key) else {
                    return;
                };
                job.result = Some(result);
            }
            tokio::time::sleep(RETENTION).await;
            if let Some(registry) = registry.upgrade() {
                registry
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&key);
            }
        });
        jobs.insert(
            id,
            Job {
                upstream,
                worker: AbortOnDropHandle::new(worker),
                result: None,
            },
        );
        Ok((202, ticket))
    }

    fn poll(&self, id: &str) -> Result<Option<Outcome>, Problem> {
        let mut jobs = self.0.lock().map_err(|_| INTERNAL)?;
        let job = jobs.get(id).ok_or(EXPIRED)?;
        if job.result.is_none() && !job.worker.is_finished() {
            return Ok(None);
        }
        jobs.remove(id)
            .and_then(|j| j.result)
            .ok_or(INTERNAL)?
            .map(Some)
    }
}

impl Provider {
    pub(super) fn connect(&mut self, host: &dyn Host, method: &str, input: Value) -> Response {
        if method == "ssh.connect" {
            if host.request().cancelled() {
                return Err(CANCELLED);
            }
            return self.start_connect(input);
        }
        let Ticket { job } = serde_json::from_value(input).map_err(|_| INVALID)?;
        if job.is_empty() {
            return Err(INVALID);
        }
        let close = method == "ssh.connect.close";
        if close || host.request().cancelled() {
            self.connecting.0.lock().map_err(|_| INTERNAL)?.remove(&job);
            return if close {
                Ok((200, json!({})))
            } else {
                Err(CANCELLED)
            };
        }
        match self.connecting.poll(&job)? {
            None => Ok((202, json!({"job":job}))),
            Some(Outcome::Rejected(fp)) => Ok((
                409,
                json!({"code":"SSH_HOST_KEY_REJECTED","fingerprint":fp}),
            )),
            Some(Outcome::Connected(connection, fp, shell)) => {
                if connection.client.is_closed() {
                    return Err(FAILED);
                }
                let handle = token();
                let mut reply = json!({"handle":handle,"username":connection.peer.user,"fingerprint":fp,"latencyMs":connection.latency_ms});
                if let Some(shell) = shell {
                    reply["shell"] = json!(shell);
                }
                // Only the successful poll transfers ownership of the jump.
                self.connections.insert(handle, *connection);
                Ok((200, reply))
            }
        }
    }

    fn start_connect(&mut self, input: Value) -> Response {
        if input.get("terminal").is_some_and(|v| !v.is_object()) {
            return Err(INVALID);
        }
        let mut o: Options = serde_json::from_value(input).map_err(|_| INVALID)?;
        if let Some(pty) = &o.terminal {
            pty.validate()?;
        }
        if o.username.is_empty()
            || o.username.len() > 512
            || o.password.len() > 65536
            || o.private_key.is_empty() == o.password.is_empty()
            || !o.jump_handle.is_empty() && o.proxy.is_some()
        {
            return Err(INVALID);
        }

        o.host = transport::hostname(&o.host, o.port)?.to_owned();
        let jump = if o.jump_handle.is_empty() {
            None
        } else {
            Some(
                self.connections
                    .get(&o.jump_handle)
                    .ok_or(FAILED)?
                    .client
                    .clone(),
            )
        };
        self.connecting.start(o, jump)
    }
}

fn hardware_gcm() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::is_x86_feature_detected!("aes") && std::is_x86_feature_detected!("pclmulqdq")
    }
    #[cfg(target_arch = "aarch64")]
    {
        std::arch::is_aarch64_feature_detected!("aes")
            && std::arch::is_aarch64_feature_detected!("pmull")
    }
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    {
        false
    }
}

fn client_config(accelerated: bool) -> client::Config {
    // Allow a large SFTP response to overlap the next window update.
    let mut config = client::Config {
        window_size: 4 << 20,
        ..client::Config::default()
    };
    let ciphers = &mut config.preferred.cipher;
    // Only reorder the library's leading AEAD pair. Preserve its allowed set
    // and defer to any future change in its default policy.
    if accelerated
        && ciphers.starts_with(&[russh::cipher::CHACHA20_POLY1305, russh::cipher::AES_256_GCM])
    {
        ciphers.to_mut().swap(0, 1);
    }
    config
}

async fn establish(o: Options, jump: Option<Arc<Client>>) -> Result<Outcome, Problem> {
    let (o, key) = if o.private_key.is_empty() {
        (o, None)
    } else {
        // Passphrase derivation must not stall other sessions on this runtime.
        let decode = tokio::task::spawn_blocking(move || o.key().map(|key| (o, Some(key))));
        AbortOnDropHandle::new(decode)
            .await
            .map_err(|_| BAD_KEY)??
    };
    let name = o.host.as_str();
    let pin = &o.host_key_fingerprint;
    let observed = Arc::new(OnceLock::new());
    let verifier = Verifier {
        pin: pin.clone(),
        observed: observed.clone(),
    };
    let abort = CancellationToken::new();
    let transport = abort.clone().drop_guard();
    let handshake = async {
        let start = Instant::now();
        let wire = transport::dial(jump.as_deref(), name, o.port, o.proxy.as_ref(), abort).await?;
        let latency_ms = start.elapsed().as_millis() as u64;
        let mut client =
            client::connect_stream(Arc::new(client_config(hardware_gcm())), wire, verifier)
                .await
                .map_err(failure)?;
        let auth = if let Some(key) = key {
            let hash = if key.algorithm().is_rsa() {
                client
                    .best_supported_rsa_hash()
                    .await
                    .map_err(failure)?
                    .flatten()
            } else {
                None
            };
            client
                .authenticate_publickey(
                    &o.username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await
        } else {
            client.authenticate_password(&o.username, &o.password).await
        }
        .map_err(failure)?;
        if !auth.success() {
            return Err(AUTH);
        }
        Ok((client, latency_ms))
    };

    let result = handshake.await;
    if let Some((fp, _)) = observed.get() {
        if fp != pin {
            return Ok(Outcome::Rejected(fp.clone()));
        }
    }
    let (client, latency_ms) = result?;
    let (fp, public) = observed.get().ok_or(FAILED)?;
    let peer = Peer {
        host: name.to_owned(),
        user: o.username.clone(),
        port: o.port,
        key: public.clone(),
        indirect: !o.jump_handle.is_empty() || o.proxy.is_some(),
    };

    let mut connection = Connection {
        client: Arc::new(Client::new(client)),
        peer,
        transport,
        latency_ms,
        jump: (!o.jump_handle.is_empty()).then(|| o.jump_handle.clone()),
        files: Default::default(),
        terminals: Default::default(),
        archives: Default::default(),
    };
    let shell = if let Some(pty) = &o.terminal {
        Some(connection.terminals.open(&connection.client, pty).await?)
    } else {
        None
    };
    Ok(Outcome::Connected(Box::new(connection), fp.clone(), shell))
}

#[test]
fn encrypted_pem_verification_and_single_block() {
    use russh::keys::{self, ssh_key::LineEnding, Algorithm};
    let parse = |value| serde_json::from_value::<Options>(value).unwrap().key();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let mut encrypted = Vec::new();
    keys::encode_pkcs8_pem_encrypted(&key, b"fixture", 1000, &mut encrypted).unwrap();
    let encrypted = String::from_utf8(encrypted).unwrap();
    let locked = key
        .encrypt(&mut rand::rng(), b"fixture")
        .unwrap()
        .to_openssh(LineEnding::LF)
        .unwrap();
    for pem in [encrypted.as_str(), locked.as_str()] {
        assert!(parse(json!({"privateKey":pem})).is_err());
        assert!(parse(json!({"privateKey":pem,"passphrase":"wrong"})).is_err());
        let decoded = parse(json!({"privateKey":pem,"passphrase":"fixture"})).unwrap();
        assert_eq!(decoded.public_key(), key.public_key());
        assert!(
            parse(json!({"privateKey":format!("{pem}\n{pem}"),"passphrase":"fixture"})).is_err()
        );
    }
}

#[test]
fn accelerated_ssh_keeps_the_default_cipher_set() {
    let defaults = client::Config::default().preferred.cipher;
    assert_eq!(client_config(false).preferred.cipher, defaults);
    let mut accelerated = client_config(true).preferred.cipher;
    assert_eq!(accelerated[0], russh::cipher::AES_256_GCM);
    accelerated.to_mut().swap(0, 1);
    assert_eq!(accelerated, defaults);
}
