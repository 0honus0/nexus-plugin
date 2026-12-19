use crate::{valid_fingerprint, Approval, Grant, Profile};
use nexus_plugin::{Host, Problem};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fmt::Write,
    io::{self, ErrorKind::InvalidData},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{
    client::TlsStream,
    rustls::{
        client::{
            danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
            WebPkiServerVerifier,
        },
        crypto::{
            ring, verify_tls12_signature, verify_tls13_signature, CryptoProvider,
            WebPkiSupportedAlgorithms,
        },
        pki_types::{pem::PemObject, CertificateDer, ServerName, UnixTime},
        CertificateError, ClientConfig, DigitallySignedStruct, Error, RootCertStore,
        SignatureScheme,
    },
    TlsConnector,
};
use x509_cert::{der::Decode, Certificate};
use yasna::Tag;

pub const NEGOTIATE: [u8; 19] = [
    3, 0, 0, 19, 14, 0xe0, 0, 0, 0, 0, 0, 1, 0, 8, 0, 11, 0, 0, 0,
];
const MAX_HANDSHAKE: usize = 128 << 10;
const VERSION: u32 = 0xd3e;

pub struct Leaf {
    pub fingerprint: String,
    subject: String,
    issuer: String,
    trusted: bool,
}

pub fn fingerprint(cert: &[u8]) -> String {
    let mut fp = String::with_capacity(95);
    for b in Sha256::digest(cert) {
        if !fp.is_empty() {
            fp.push(':');
        }
        let _ = write!(fp, "{b:02X}");
    }
    fp
}

pub fn confirm(
    host: &dyn Host,
    p: &Profile,
    cert: &Leaf,
    trust: Option<Approval>,
) -> Result<Option<Value>, Problem> {
    let address = if p.host.contains(':') {
        format!("[{}]:{}", p.host, p.port)
    } else {
        format!("{}:{}", p.host, p.port)
    };
    let key = format!("rdp.{:x}", Sha256::digest(address));
    const FAILED: Problem = Problem(500, "DESKTOP_FAILED");
    let previous = host.storage().get(&key).map_err(|_| FAILED)?;
    let saved = previous.as_str();
    if !previous.is_null() && !saved.is_some_and(valid_fingerprint) {
        return Err(FAILED);
    }
    if let Some(t) = trust {
        if t.host == p.host && t.port == p.port && t.fingerprint == cert.fingerprint {
            if !t.permanent {
                return Ok(None);
            }
            // A stale confirmation cannot overwrite a newer permanent approval.
            if saved == t.previous_fingerprint.as_deref() {
                host.storage()
                    .set(&key, &json!(cert.fingerprint))
                    .map_err(|_| FAILED)?;
                return Ok(None);
            }
        }
    } else if saved == Some(cert.fingerprint.as_str()) || (saved.is_none() && cert.trusted) {
        return Ok(None);
    }
    Ok(Some(
        json!({"kind":"certificate","host":p.host,"port":p.port,
        "fingerprint":cert.fingerprint,"previousFingerprint":previous,
        "subject":cert.subject,"issuer":cert.issuer}),
    ))
}

// During a credential-free probe, validate proof of possession first and then
// evaluate system trust to decide whether to display a confirmation. A real
// session always requires the precise leaf fingerprint granted by that probe.
#[derive(Debug)]
struct Verifier {
    pin: Option<String>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if chain.len() >= 8 || self.pin.as_ref().is_some_and(|p| *p != fingerprint(leaf)) {
            return Err(Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(msg, cert, sig, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(msg, cert, sig, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

// The compact ring provider supports the TLS 1.2/1.3 suites used by RDP.
// rustls deprecates it because it lacks post-quantum groups.
#[allow(deprecated)]
pub fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

fn trusted(chain: &[CertificateDer<'_>], name: &ServerName<'_>) -> bool {
    let Ok(certs) = CertificateDer::pem_file_iter("/etc/ssl/certs/ca-certificates.crt") else {
        return false;
    };
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(certs.flatten());
    WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider())
        .build()
        .is_ok_and(|verifier| {
            verifier
                .verify_server_cert(&chain[0], &chain[1..], name, &[], UnixTime::now())
                .is_ok()
        })
}

async fn negotiate(
    mut raw: TcpStream,
    name: ServerName<'static>,
    request: &[u8],
    pin: Option<String>,
) -> io::Result<(TlsStream<TcpStream>, Vec<u8>)> {
    raw.write_all(request).await?;
    let mut header = [0; 4];
    raw.read_exact(&mut header).await?;
    let size = u16::from_be_bytes([header[2], header[3]]) as usize;
    if header[..2] != [3, 0] || size < 19 {
        return Err(InvalidData.into());
    }
    let mut reply = vec![0; size];
    reply[..4].copy_from_slice(&header);
    raw.read_exact(&mut reply[4..]).await?;
    let tail = &reply[size - 8..];
    if reply[5] != 0xd0
        || tail[0] != 2
        || tail[2..4] != [8, 0]
        || !matches!(tail[4..], [1 | 2 | 8, 0, 0, 0])
    {
        return Err(InvalidData.into());
    }
    let builder = ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(io::Error::other)?;
    let verifier = Verifier {
        pin,
        algorithms: builder.crypto_provider().signature_verification_algorithms,
    };
    let config = builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    let stream = TlsConnector::from(Arc::new(config))
        .connect(name, raw)
        .await?;
    Ok((stream, reply))
}

pub async fn probe(host: String, port: u16) -> io::Result<Leaf> {
    let check = async {
        let raw = crate::socket::connect(&host, port).await?;
        let name = ServerName::try_from(host).map_err(|_| InvalidData)?;
        let (mut stream, _) = negotiate(raw, name.clone(), &NEGOTIATE, None).await?;
        let chain = stream
            .get_ref()
            .1
            .peer_certificates()
            .filter(|v| !v.is_empty())
            .ok_or(InvalidData)?;
        let leaf = Certificate::from_der(chain[0].as_ref())
            .map_err(|_| InvalidData)?
            .tbs_certificate;
        let result = Leaf {
            fingerprint: fingerprint(&chain[0]),
            subject: leaf.subject.to_string(),
            issuer: leaf.issuer.to_string(),
            trusted: trusted(chain, &name),
        };
        let _ = stream.shutdown().await;
        Ok::<_, io::Error>(result)
    };
    timeout(Duration::from_secs(10), check).await?
}

// The browser's destination is syntax-checked but never selects the TCP peer.
pub fn clean_path(bytes: &[u8]) -> io::Result<Vec<u8>> {
    if bytes.len() > MAX_HANDSHAKE {
        return Err(InvalidData.into());
    }
    let (version, destination, token, req) = yasna::parse_der(bytes, |r| {
        r.read_sequence(|s| {
            let version = s.next().read_tagged(Tag::context(0), |v| v.read_u32())?;
            let destination = s
                .next()
                .read_tagged(Tag::context(2), |v| v.read_utf8string())?;
            let token =
                s.read_optional(|r| r.read_tagged(Tag::context(3), |v| v.read_utf8string()))?;
            let req = s.next().read_tagged(Tag::context(6), |v| v.read_bytes())?;
            Ok((version, destination, token, req))
        })
    })
    .map_err(|_| InvalidData)?;
    if version != VERSION
        || destination.is_empty()
        || destination.len() > 1024
        || token.is_some_and(|t| t.len() > 1024)
        || req.len() < 11
        || req[..2] != [3, 0]
        || u16::from_be_bytes([req[2], req[3]]) as usize != req.len()
        || req[5] != 0xe0
    {
        return Err(InvalidData.into());
    }
    Ok(req)
}

pub async fn open(
    raw: TcpStream,
    g: &Grant,
    data: &[u8],
) -> io::Result<(TlsStream<TcpStream>, Vec<u8>, bool)> {
    let request = clean_path(data)?;
    let pin = g.fingerprint.clone().ok_or(InvalidData)?;
    let address = raw.peer_addr()?.ip().to_string();
    let name = ServerName::try_from(g.profile.host.clone()).map_err(|_| InvalidData)?;
    let (stream, reply) = negotiate(raw, name, &request, Some(pin)).await?;
    let chain = stream
        .get_ref()
        .1
        .peer_certificates()
        .filter(|v| !v.is_empty())
        .ok_or(InvalidData)?;
    let answer = yasna::construct_der(|w| {
        w.write_sequence(|s| {
            s.next()
                .write_tagged(Tag::context(0), |v| v.write_u32(VERSION));
            s.next()
                .write_tagged(Tag::context(6), |v| v.write_bytes(&reply));
            s.next().write_tagged(Tag::context(7), |v| {
                v.write_sequence(|certs| {
                    for cert in chain {
                        certs.next().write_bytes(cert);
                    }
                })
            });
            s.next()
                .write_tagged(Tag::context(9), |v| v.write_utf8_string(&address));
        })
    });
    if answer.len() > MAX_HANDSHAKE {
        return Err(InvalidData.into());
    }
    Ok((stream, answer, reply[reply.len() - 4] == 8))
}

// IronRDP consumes exactly one PDU per WS message. HYBRID_EX also sends a
// four-byte authorization result immediately after CredSSP.
pub async fn frame(
    reader: &mut (impl AsyncRead + Unpin),
    early: &mut bool,
) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0; 5];
    if reader.read(&mut header[..1]).await? == 0 {
        return Ok(None);
    }
    header[1] = reader.read_u8().await?;
    let mut used = 2;
    let size = match header[0] {
        b if *early && b != 0x30 => {
            *early = false;
            4
        }
        3 => {
            used = 4;
            reader.read_exact(&mut header[2..4]).await?;
            let n = u16::from_be_bytes([header[2], header[3]]) as usize;
            if header[1] != 0 || n < 7 {
                return Err(InvalidData.into());
            }
            n
        }
        0x30 if header[1] < 128 => 2 + header[1] as usize,
        0x30 => {
            let count = (header[1] & 127) as usize;
            if !(1..=3).contains(&count) {
                return Err(InvalidData.into());
            }
            used += count;
            reader.read_exact(&mut header[2..used]).await?;
            used + header[2..used]
                .iter()
                .fold(0usize, |n, b| n * 256 + *b as usize)
        }
        b if b & 0x3f == 0 => {
            if header[1] < 128 {
                header[1] as usize
            } else {
                used = 3;
                header[2] = reader.read_u8().await?;
                (u16::from_be_bytes([header[1], header[2]]) & 0x7fff) as usize
            }
        }
        _ => return Err(InvalidData.into()),
    };
    if !(used..=crate::socket::MAX_FRAME).contains(&size) {
        return Err(InvalidData.into());
    }
    let mut data = vec![0; size];
    data[..used].copy_from_slice(&header[..used]);
    reader.read_exact(&mut data[used..]).await?;
    Ok(Some(data))
}
