//! SSH cannot withdraw an OPEN already sent. A normal request runs inline.
//! On cancellation only the pending OPEN moves to a connection-owned task.
use super::{
    client, timeout, Problem, Session, Verifier, CHANNEL, CHANNEL_WAIT, INTERNAL, TIMEOUT,
};
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
};
use tokio::task::JoinSet;

pub(super) struct Client {
    pub(super) handle: Arc<client::Handle<Verifier>>,
    files: Late,
    terminals: Late,
    commands: Late,
    tunnels: Late,
}

pub(super) enum Purpose {
    Files,
    Terminal,
    Command,
}

impl Client {
    pub(super) fn new(handle: client::Handle<Verifier>) -> Self {
        Self {
            handle: Arc::new(handle),
            files: Late::default(),
            terminals: Late::default(),
            commands: Late::default(),
            tunnels: Late::default(),
        }
    }

    pub(super) fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    pub(super) async fn session(&self, purpose: Purpose) -> Result<Session, Problem> {
        let late = match purpose {
            Purpose::Files => &self.files,
            Purpose::Terminal => &self.terminals,
            Purpose::Command => &self.commands,
        };
        let handle = self.handle.clone();
        let open = late.run(async move { handle.channel_open_session().await });
        timeout(CHANNEL_WAIT, open).await.map_err(|_| TIMEOUT)?
    }

    pub(super) async fn tunnel(&self, host: String, port: u16) -> Result<Session, Problem> {
        let handle = self.handle.clone();
        self.tunnels
            .run(async move {
                handle
                    .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
                    .await
            })
            .await
    }
}

#[derive(Default)]
struct Late(Mutex<JoinSet<()>>);

type Opening = Pin<Box<dyn Future<Output = Result<Session, russh::Error>> + Send>>;

struct Pending<'a> {
    late: &'a Late,
    opening: Option<Opening>,
}

impl Late {
    async fn run(
        &self,
        open: impl Future<Output = Result<Session, russh::Error>> + Send + 'static,
    ) -> Result<Session, Problem> {
        {
            let mut jobs = self.0.lock().map_err(|_| INTERNAL)?;
            while jobs.try_join_next().is_some() {}
            // A silent peer cannot accumulate abandoned retries. Other uses
            // of this connection (e.g. a terminal alongside SFTP) stay live.
            if !jobs.is_empty() {
                return Err(TIMEOUT);
            }
        }
        let mut pending = Pending {
            late: self,
            opening: Some(Box::pin(open)),
        };
        let result = pending.opening.as_mut().ok_or(INTERNAL)?.await;
        pending.opening = None;
        result.map_err(|_| CHANNEL)
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Some(opening) = self.opening.take() {
            // Capture the russh handle only. Dropping Client aborts any
            // unanswered opens without waiting for the peer.
            let mut jobs = self.late.0.lock().unwrap_or_else(|e| e.into_inner());
            jobs.spawn(async move {
                if let Ok(channel) = opening.await {
                    let _ = channel.close().await;
                }
            });
        }
    }
}
