use super::{
    listing::Listing, Arc, Duration, Ordering, Progress, Request, Result, BAD_PASSWORD, FAILED,
    MISSING, PASSWORD_REQUIRED, UNKNOWN,
};
use crate::protocol::{quote, token, Client, Purpose, Session};
use russh::{ChannelMsg, Pty};
use std::collections::VecDeque;
use tokio::time::timeout;
use zeroize::Zeroizing;

pub(super) enum Endpoint {
    Ssh(Arc<Client>),
    #[cfg(test)]
    Local(std::path::PathBuf),
}

enum Transport {
    Ssh(Session),
    #[cfg(test)]
    Local(Box<super::tests::Local>),
}

impl Endpoint {
    async fn open(&self, command: String, pty: bool) -> Result<Transport> {
        match self {
            Self::Ssh(client) => {
                let session = client.session(Purpose::Command).await.map_err(|e| {
                    if e == crate::protocol::CHANNEL {
                        MISSING
                    } else {
                        FAILED
                    }
                })?;
                if pty {
                    session
                        .request_pty(
                            true,
                            "xterm",
                            80,
                            24,
                            0,
                            0,
                            &[(Pty::ECHO, 0), (Pty::ECHONL, 0)],
                        )
                        .await
                        .map_err(|_| MISSING)?;
                }
                session.exec(true, command).await.map_err(|_| MISSING)?;
                Ok(Transport::Ssh(session))
            }
            #[cfg(test)]
            Self::Local(root) => Ok(Transport::Local(Box::new(super::tests::Local::open(
                root, command, pty,
            )))),
        }
    }
}

impl Transport {
    async fn wait(&mut self) -> Option<ChannelMsg> {
        match self {
            Self::Ssh(session) => session.wait().await,
            #[cfg(test)]
            Self::Local(child) => child.wait().await,
        }
    }

    async fn send(&mut self, data: &[u8]) -> Result<()> {
        match self {
            Self::Ssh(session) => session.data(data).await.map_err(|_| FAILED),
            #[cfg(test)]
            Self::Local(child) => child.write(data).await,
        }
    }

    async fn eof(&mut self) {
        match self {
            Self::Ssh(session) => {
                let _ = session.eof().await;
            }
            #[cfg(test)]
            Self::Local(child) => child.eof(),
        }
    }

    async fn close(&mut self) {
        match self {
            Self::Ssh(session) => {
                let _ = timeout(Duration::from_secs(1), session.close()).await;
            }
            #[cfg(test)]
            Self::Local(_) => {}
        }
    }
}

// Only one SSH packet and a partial line need buffering. Stderr is consumed
// separately so diagnostic messages can never be interpreted as member data.
struct Process<'a> {
    io: Transport,
    progress: &'a Progress,
    lines: VecDeque<Vec<u8>>,
    partial: Vec<u8>,
    diagnostic: Vec<u8>,
    status: Option<u32>,
}

impl<'a> Process<'a> {
    fn new(io: Transport, progress: &'a Progress) -> Self {
        Self {
            io,
            progress,
            lines: VecDeque::new(),
            partial: Vec::new(),
            diagnostic: Vec::new(),
            status: None,
        }
    }

    async fn send(&mut self, data: &[u8]) -> Result<()> {
        tokio::select! {
            biased;
            _ = self.progress.release.cancelled() => Err(UNKNOWN),
            result = self.io.send(data) => result,
        }
    }

    fn checkpoint(&mut self, data: &[u8]) {
        for b in data {
            if *b == b'\n' {
                if let Some(n) = std::str::from_utf8(&self.diagnostic)
                    .ok()
                    .and_then(|s| s.strip_prefix("tar: NEXUS_RECORD:"))
                    .and_then(|s| s.parse::<u64>().ok())
                    .and_then(|r| r.checked_sub(1))
                    .and_then(|n| n.checked_mul(10240))
                {
                    self.progress.bytes.store(n, Ordering::Relaxed);
                }
                self.diagnostic.clear();
            } else if self.diagnostic.len() < 64 {
                self.diagnostic.push(*b)
            }
        }
    }

    async fn line(&mut self) -> Result<Option<String>> {
        loop {
            if let Some(line) = self.lines.pop_front() {
                return String::from_utf8(line).map(Some).map_err(|_| FAILED);
            }
            if self.status.is_some() {
                return Ok(None);
            }
            let event = tokio::select! {
                biased;
                _ = self.progress.release.cancelled() => return Err(UNKNOWN),
                event = self.io.wait() => event,
            };
            match event {
                Some(ChannelMsg::Data { data }) => {
                    for part in data.split_inclusive(|b| *b == b'\n') {
                        self.partial.extend_from_slice(part);
                        if self.partial.last() == Some(&b'\n') {
                            self.partial.pop();
                            if self.partial.last() == Some(&b'\r') {
                                self.partial.pop();
                            }
                            self.lines.push_back(std::mem::take(&mut self.partial));
                        }
                    }
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => self.checkpoint(&data),
                Some(ChannelMsg::ExitStatus { exit_status }) => self.status = Some(exit_status),
                Some(ChannelMsg::Failure) => return Err(MISSING),
                Some(ChannelMsg::ExitSignal { .. } | ChannelMsg::Close) | None => {
                    return Err(UNKNOWN)
                }
                _ => {}
            }
        }
    }

    async fn expect(&mut self, value: &str) -> Result<()> {
        if self.line().await?.as_deref() == Some(value) {
            Ok(())
        } else {
            Err(FAILED)
        }
    }

    async fn handshake(&mut self, request: &Request) -> Result<()> {
        self.expect("HELLO").await?;
        let action = if !request.archive.is_empty() {
            "extract"
        } else if request.password.is_empty() {
            "create"
        } else {
            "protected"
        };
        self.send(format!("{action}\n{}\n", request.format).as_bytes())
            .await?;
        self.expect("READY").await
    }

    async fn exchange(&mut self, endpoint: &Endpoint, request: Request) -> Result<()> {
        let create = request.archive.is_empty();
        let mut batch = format!("{}\n{}\n", self.progress.stage, request.source);
        if create {
            for name in request.paths {
                batch.push_str(&name);
                batch.push('\n');
                if batch.len() >= 32768 {
                    self.send(batch.as_bytes()).await?;
                    batch.clear();
                }
            }
            batch.push('\n');
        }
        self.send(batch.as_bytes()).await?;
        if create && !request.password.is_empty() {
            self.protected(endpoint, &request.password, true).await?;
        }
        self.expect("LIST").await?;
        let mut listing = Listing::default();
        if request.format == "zip" {
            let header = self.line().await?.ok_or(FAILED)?;
            let count = self.line().await?.ok_or(FAILED)?;
            listing.zip_header(&header, &count)?;
        }
        loop {
            let line = self.line().await?.ok_or(FAILED)?;
            if line == "END" {
                break;
            }
            listing.push(&line, &request.archive)?;
        }
        let encrypted = listing.finish()?;
        if !create && encrypted {
            if request.password.is_empty() {
                return Err(PASSWORD_REQUIRED);
            }
            self.send(b"protected\n").await?;
            self.protected(endpoint, &request.password, false).await?;
        } else {
            self.send(b"ok\n").await?;
        }
        self.expect("DONE").await
    }

    async fn protected(&mut self, endpoint: &Endpoint, password: &str, create: bool) -> Result<()> {
        self.expect("PASSWORD").await?;
        let marker = token();
        let command = password_command(&self.progress.stage, &marker, create);
        let transport = endpoint.open(command, true).await?;
        let mut tty = Process::new(transport, self.progress);
        let result = tty.respond(&marker, password, create).await;
        tty.io.close().await;
        result?;
        self.send(b"ok\n").await
    }

    async fn respond(&mut self, marker: &str, password: &str, create: bool) -> Result<()> {
        let ready = format!("{marker}:ready");
        let invalid = format!("{marker}:invalid");
        let reply = Zeroizing::new(format!("{password}\n"));
        let mut prompts = 0;
        // Mixed archives can perform substantial work between password prompts.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            let line = if prompts == 0 || (create && prompts == 1) {
                tokio::time::timeout_at(deadline, self.line())
                    .await
                    .map_err(|_| FAILED)??
            } else {
                self.line().await?
            };
            let Some(event) = line else { break };
            if event == invalid {
                return Err(BAD_PASSWORD);
            }
            if event == ready {
                if prompts >= 2 {
                    return Err(FAILED);
                }
                self.send(reply.as_bytes()).await?;
                prompts += 1;
            }
        }
        match self.status {
            Some(0) if prompts == 2 => Ok(()),
            Some(82) => Err(BAD_PASSWORD),
            Some(127) => Err(MISSING),
            _ => Err(FAILED),
        }
    }

    async fn finish(&mut self) -> Result<()> {
        // Only bound the final acknowledgement. Compression and extraction
        // can take arbitrarily long before the stage is ready.
        let wait = if self.progress.release.is_cancelled()
            && !self.progress.ready.load(Ordering::Acquire)
        {
            Duration::from_secs(2)
        } else {
            crate::protocol::CHANNEL_WAIT
        };
        timeout(wait, self.wait_for_exit())
            .await
            .unwrap_or(Err(UNKNOWN))
    }

    async fn wait_for_exit(&mut self) -> Result<()> {
        self.io.eof().await;
        while self.status.is_none() {
            match self.io.wait().await {
                Some(ChannelMsg::ExitStatus { exit_status }) => self.status = Some(exit_status),
                Some(ChannelMsg::ExitSignal { .. } | ChannelMsg::Failure | ChannelMsg::Close)
                | None => return Err(UNKNOWN),
                _ => {}
            }
        }
        if self.status == Some(0) {
            Ok(())
        } else {
            Err(UNKNOWN)
        }
    }
}

// Info-ZIP flushes pending input after printing its prompt. The remote
// dialogue confirms the TTY has disabled echo before asking for each reply.
fn password_command(stage: &str, marker: &str, create: bool) -> String {
    let command = if create {
        r#"IFS= read -r source <source && cd -P "$source" || exit 1; run zip -q -y -r -nw -MM -e "$stage/packed.zip" -@ <"$stage/inputs""#
    } else {
        "run unzip -tqq snapshot.zip || { case $? in 2|82) exit 82;; *) exit 1;; esac; }; run unzip -qq -o snapshot.zip -d output"
    };
    format!(
        "{}stage={}; marker={}; cd -P \"$stage\" || exit 1; {command}",
        include_str!("password.sh"),
        quote(stage),
        quote(marker)
    )
}

pub(super) async fn run(
    endpoint: Endpoint,
    request: Request,
    progress: Arc<Progress>,
) -> Result<()> {
    if progress.release.is_cancelled() {
        return Ok(());
    }
    let command = format!("sh -c {}", quote(include_str!("command.sh")));
    let mut process = Process::new(endpoint.open(command, false).await?, &progress);
    // Only the fixed preflight is timed. Neither compression nor extraction
    // has a byte, item or run-time limit.
    if !matches!(
        timeout(Duration::from_secs(15), process.handshake(&request)).await,
        Ok(Ok(()))
    ) {
        process.io.close().await;
        return if progress.release.is_cancelled() {
            Ok(())
        } else {
            Err(MISSING)
        };
    }
    let result = process.exchange(&endpoint, request).await;
    if result.is_ok() {
        progress.ready.store(true, Ordering::Release);
        progress.release.cancelled().await;
    }
    // Closing stdin releases the private stage. A lost channel alone never
    // confirms cleanup or authorizes another extraction.
    let cleanup = process.finish().await;
    process.io.close().await;
    cleanup?;
    if progress.release.is_cancelled() {
        Ok(())
    } else {
        result
    }
}

#[cfg(test)]
#[tokio::test]
async fn cancellation_between_password_prompts() {
    let temp = tempfile::tempdir().unwrap();
    let progress = Progress {
        stage: String::new(),
        artifact: String::new(),
        bytes: Default::default(),
        ready: Default::default(),
        release: Default::default(),
    };
    let script = r#"
        printf 'Enter password: \nmarker:ready\n'
        IFS= read -r first || exit 1
        printf 'received' >ack
        if IFS= read -r second; then exit 1; fi
    "#;
    let transport = Endpoint::Local(temp.path().to_owned())
        .open(script.to_owned(), false)
        .await
        .unwrap();
    let mut process = Process::new(transport, &progress);
    let cancel = async {
        while !temp.path().join("ack").exists() {
            tokio::task::yield_now().await;
        }
        progress.release.cancel();
    };
    let password = token();
    let (result, ()) = timeout(Duration::from_secs(5), async {
        tokio::join!(process.respond("marker", &password, true), cancel)
    })
    .await
    .unwrap();
    assert_eq!(result, Err(UNKNOWN));
    process.finish().await.unwrap();
}

#[cfg(test)]
#[tokio::test(start_paused = true)]
async fn released_archive_cannot_wait_forever_for_exit_confirmation() {
    let temp = tempfile::tempdir().unwrap();
    let progress = Progress {
        stage: String::new(),
        artifact: String::new(),
        bytes: Default::default(),
        ready: true.into(),
        release: Default::default(),
    };
    progress.release.cancel();
    let transport = Endpoint::Local(temp.path().to_owned())
        .open("exec sleep 60".to_owned(), false)
        .await
        .unwrap();
    let mut process = Process::new(transport, &progress);
    assert_eq!(
        timeout(crate::protocol::CHANNEL_WAIT * 2, process.finish()).await,
        Ok(Err(UNKNOWN))
    );
}
