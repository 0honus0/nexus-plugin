use crate::https;
use openidconnect::{HttpRequest, HttpResponse, SyncHttpClient};
use std::{
    io,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use ureq::{
    tls::{Certificate, RootCerts, TlsConfig},
    Agent,
};

// ureq runs timed DNS lookups on detached threads. A global timeout can
// originate there and provides no handle to confirm completion afterwards.
static LOOKUP_UNCONFIRMED: AtomicBool = AtomicBool::new(false);

pub(super) fn reusable() -> bool {
    !LOOKUP_UNCONFIRMED.load(Ordering::Acquire)
}

fn request_error(error: ureq::Error) -> io::ErrorKind {
    if matches!(error, ureq::Error::Timeout(_)) {
        LOOKUP_UNCONFIRMED.store(true, Ordering::Release);
    }
    io::ErrorKind::Other
}

pub(super) struct Transport {
    agent: Agent,
    deadline: Instant,
}

impl Transport {
    // Discovery and JWKS retrieval, or exchange and any key refresh,
    // share one deadline for the entire host operation.
    pub(super) fn begin(&mut self) {
        self.deadline = Instant::now() + Duration::from_secs(10);
    }
}

impl Default for Transport {
    fn default() -> Self {
        let roots = rustls_native_certs::load_native_certs();
        let certs = roots
            .certs
            .iter()
            .map(|cert| Certificate::from_der(cert.as_ref()).to_owned());
        // This plugin deliberately selects ring for the minimal native runtime.
        #[allow(deprecated)]
        let tls = TlsConfig::builder()
            .unversioned_rustls_crypto_provider(rustls::crypto::ring::default_provider().into())
            .root_certs(RootCerts::from(certs))
            .build();
        Self {
            deadline: Instant::now(),
            agent: Agent::config_builder()
                .tls_config(tls)
                .https_only(true)
                .max_redirects(0)
                .build()
                .into(),
        }
    }
}

impl SyncHttpClient for Transport {
    type Error = io::Error;
    fn call(&self, req: HttpRequest) -> Result<HttpResponse, io::Error> {
        // This policy applies to discovery, JWKS and token exchange alike.
        if !https(&req.uri().to_string()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let remaining = self
            .deadline
            .checked_duration_since(Instant::now())
            .ok_or(io::ErrorKind::TimedOut)?;
        let req = self
            .agent
            .configure_request(req)
            .timeout_global(Some(remaining))
            .build();
        let response = self.agent.run(req).map_err(request_error)?;
        if response.status() != 200 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let (parts, mut body) = response.into_parts();
        let bytes = body
            .with_config()
            .limit(1 << 20)
            .read_to_vec()
            .map_err(|_| io::ErrorKind::InvalidData)?;
        Ok(HttpResponse::from_parts(parts, bytes))
    }
}

#[test]
fn reset_drops_provider_state_but_rejects_unconfirmed_dns() {
    use super::{reset, Service, SERVICE};

    *SERVICE.lock().unwrap() = Some(Service::new(Transport::default()));
    assert!(reset());
    assert!(SERVICE.lock().unwrap().is_none());
    *SERVICE.lock().unwrap() = Some(Service::new(Transport::default()));
    request_error(ureq::Error::Timeout(ureq::Timeout::Global));
    assert!(!reset());
    assert!(SERVICE.lock().unwrap().is_none());
    LOOKUP_UNCONFIRMED.store(false, Ordering::Release);
}
