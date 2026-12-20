use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use openidconnect::{
    core::{
        CoreAuthenticationFlow, CoreClient, CoreIdTokenVerifier, CoreJsonWebKeySet,
        CoreProviderMetadata, CoreTokenResponse,
    },
    AccessTokenHash, AuthType, AuthorizationCode, ClaimsVerificationError, ClientId, ClientSecret,
    CsrfToken, IssuerUrl, Nonce, OAuth2TokenResponse, PkceCodeChallenge, PkceCodeVerifier,
    RedirectUrl, TokenResponse,
};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const DISCOVERY_FAILED: Problem = Problem(502, "OIDC_DISCOVERY_FAILED");
type Provider = Arc<CoreProviderMetadata>;

struct Flow {
    provider: Provider,
    config: Configuration,
    previous: Snapshot,
    session: String,
    transaction: Option<String>,
    nonce: Nonce,
    verifier: PkceCodeVerifier,
    expires: Instant,
}

pub(super) struct Service<C> {
    pub(super) http: C,
    cache: Option<(Provider, Instant)>,
    pending: HashMap<String, Flow>,
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    iss: Option<String>,
    error: Option<String>,
}

impl<C: SyncHttpClient> Service<C> {
    pub(super) fn new(http: C) -> Self {
        Self {
            http,
            cache: None,
            pending: HashMap::new(),
        }
    }

    pub(super) fn clear(&mut self) {
        self.pending.clear();
        self.cache = None;
    }

    fn discover(&mut self, issuer: &str) -> Result<Provider, Problem> {
        if let Some((provider, until)) = &self.cache {
            if provider.issuer().as_str() == issuer && Instant::now() < *until {
                return Ok(provider.clone());
            }
        }
        let url = IssuerUrl::new(issuer.to_owned()).map_err(|_| DISCOVERY_FAILED)?;
        let provider =
            CoreProviderMetadata::discover(&url, &self.http).map_err(|_| DISCOVERY_FAILED)?;
        if !https(provider.authorization_endpoint().as_str())
            || !https(provider.jwks_uri().as_str())
            || !provider
                .token_endpoint()
                .is_some_and(|url| https(url.as_str()))
            || provider.jwks().keys().is_empty()
        {
            return Err(DISCOVERY_FAILED);
        }
        let provider = Arc::new(provider);
        self.cache = Some((provider.clone(), Instant::now() + Duration::from_secs(900)));
        Ok(provider)
    }

    pub(super) fn start(
        &mut self,
        session: String,
        previous: Snapshot,
        config: Configuration,
        transaction: Option<String>,
    ) -> Reply {
        let now = Instant::now();
        self.pending.retain(|_, flow| flow.expires > now);
        if self.pending.len() >= 256 {
            return Err(Problem(429, "OIDC_BUSY"));
        }
        let provider = self.discover(&config.issuer)?;
        let client = CoreClient::from_provider_metadata(
            (*provider).clone(),
            ClientId::new(config.client_id.clone()),
            None,
        )
        .set_redirect_uri(redirect(&config)?);
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let (target, state, nonce) = client
            .authorize_url(
                CoreAuthenticationFlow::AuthorizationCode,
                || CsrfToken::new_random_len(32),
                || Nonce::new_random_len(32),
            )
            .set_pkce_challenge(challenge)
            .add_extra_param("response_mode", "query")
            .url();
        if !https(target.as_str()) {
            return Err(DISCOVERY_FAILED);
        }
        let mut body = json!({"authorizationUrl":target.as_str()});
        if let Some(id) = &transaction {
            body["transaction"] = json!(id)
        }
        let login = transaction.is_none();
        self.pending.insert(
            state.secret().to_owned(),
            Flow {
                provider,
                config,
                previous,
                session,
                transaction,
                nonce,
                verifier,
                expires: Instant::now() + Duration::from_secs(300),
            },
        );
        let mut response = reply(body);
        if login {
            response["challengeId"] = json!(state.secret());
        }
        Ok(response)
    }

    pub(super) fn finish(&mut self, host: &dyn Host, req: Request, current: Snapshot) -> Reply {
        let bind = req.path == "/binding/finish";
        let fail = || {
            if bind {
                Problem(400, "OIDC_BINDING_FAILED")
            } else {
                Problem(401, "OIDC_LOGIN_FAILED")
            }
        };
        let body = req.body.as_object().ok_or_else(fail)?;
        if body.len() != if bind { 2 } else { 1 } {
            return Err(fail());
        }
        let transaction = if bind {
            Some(
                req.body["transaction"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(fail)?,
            )
        } else {
            None
        };
        let query = req.body["query"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 8192 && !s.contains(';'))
            .ok_or_else(fail)?;
        let callback: Callback =
            serde_urlencoded::from_str(query.strip_prefix('?').unwrap_or(query))
                .map_err(|_| fail())?;
        let flow = self.pending.get(&callback.state).ok_or_else(fail)?;
        if flow.session != req.session
            || flow.config.origin != req.origin
            || flow.transaction.as_deref() != transaction
        {
            return Err(fail());
        }
        // Consume only after checking ownership. A failed exchange is never retried.
        let flow = self.pending.remove(&callback.state).ok_or_else(fail)?;
        let mut config = flow.config;
        if Instant::now() >= flow.expires
            || current != flow.previous
            || callback.error.is_some()
            || callback.iss.is_some_and(|iss| iss != config.issuer)
        {
            return Err(fail());
        }
        let code = callback.code.filter(|s| !s.is_empty()).ok_or_else(fail)?;
        let secret = if config.auth_method == AuthMethod::None {
            None
        } else {
            let value = match config.pending_secret.take() {
                Some(value) => value,
                None => host
                    .secret()
                    .get(CLIENT_SECRET)
                    .map_err(|_| SECRET)?
                    .ok_or(SECRET)?,
            };
            if value.is_empty() || value.len() > 4096 {
                return Err(SECRET);
            }
            Some(value)
        };
        let client_secret = secret.clone().map(ClientSecret::new);
        let auth = match config.auth_method {
            AuthMethod::ClientSecretBasic => AuthType::BasicAuth,
            _ => AuthType::RequestBody,
        };
        let client = CoreClient::from_provider_metadata(
            (*flow.provider).clone(),
            ClientId::new(config.client_id.clone()),
            client_secret,
        )
        .set_redirect_uri(redirect(&config)?)
        .set_auth_type(auth);
        let token = client
            .exchange_code(AuthorizationCode::new(code))
            .map_err(|_| fail())?
            .set_pkce_verifier(flow.verifier)
            .request(&self.http)
            .map_err(|_| fail())?;
        let subject = self
            .verify(&flow.provider, &config, &token, &flow.nonce)
            .ok_or_else(fail)?;
        // The owner may have changed while the provider was responding.
        if read(host).map_err(|_| fail())? != current || Instant::now() >= flow.expires {
            return Err(fail());
        }
        if !bind {
            if config.subject != subject {
                return Err(fail());
            }
            return Ok(json!({"status":200,"body":{},"authenticated":true}));
        }
        config.subject = subject;
        let saved = current.store(host, Some(config), secret)?;
        self.pending.clear();
        Ok(saved.status())
    }

    fn verify(
        &mut self,
        provider: &Provider,
        config: &Configuration,
        token: &CoreTokenResponse,
        nonce: &Nonce,
    ) -> Option<String> {
        let id = token.id_token()?;
        // Use the issuer's public signing keys exclusively, regardless of how
        // the client authenticated to the token endpoint.
        let verifier = |keys| {
            CoreIdTokenVerifier::new_public_client(
                ClientId::new(config.client_id.clone()),
                provider.issuer().clone(),
                keys,
            )
            .set_allowed_algs(provider.id_token_signing_alg_values_supported().clone())
            .set_other_audience_verifier_fn(|_| true)
        };
        let mut check = verifier(provider.jwks().clone());
        let claims = match id.claims(&check, nonce) {
            Ok(claims) => claims,
            Err(ClaimsVerificationError::SignatureVerification(_)) => {
                // Allow issuer key rotation without replaying the authorization code.
                let keys = CoreJsonWebKeySet::fetch(provider.jwks_uri(), &self.http).ok()?;
                check = verifier(keys.clone());
                let claims = id.claims(&check, nonce).ok()?;
                if let Some((cached, _)) = &mut self.cache {
                    if Arc::ptr_eq(provider, cached) {
                        *cached = Arc::new((**provider).clone().set_jwks(keys))
                    }
                }
                claims
            }
            Err(_) => return None,
        };
        // Additional audiences are accepted only with an explicit matching azp.
        match claims.authorized_party() {
            Some(party) if party.as_str() != config.client_id => return None,
            None if claims.audiences().len() > 1 => return None,
            _ => {}
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
        if claims.issue_time().timestamp() > now + 60 || !valid_subject(claims.subject().as_str()) {
            return None;
        }
        // nbf is an optional JWT claim outside the Core ID Token schema.
        #[derive(Deserialize)]
        struct Timing {
            nbf: Option<i64>,
        }
        let payload = URL_SAFE_NO_PAD
            .decode(id.to_string().split('.').nth(1)?)
            .ok()?;
        let timing: Timing = serde_json::from_slice(&payload).ok()?;
        if timing.nbf.is_some_and(|t| t > now + 60) {
            return None;
        }
        if let Some(expected) = claims.access_token_hash() {
            let actual = AccessTokenHash::from_token(
                token.access_token(),
                id.signing_alg().ok()?,
                id.signing_key(&check).ok()?,
            )
            .ok()?;
            if &actual != expected {
                return None;
            }
        }
        Some(claims.subject().as_str().to_owned())
    }
}

fn redirect(config: &Configuration) -> Result<RedirectUrl, Problem> {
    RedirectUrl::new(format!("{}{CALLBACK}", config.origin)).map_err(|_| INVALID)
}

#[cfg(test)]
mod tests;
