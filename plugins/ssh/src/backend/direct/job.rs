mod progress;

use super::{closed, command, unavailable, Request, DISCONNECTED, UNKNOWN};
use crate::{files, token, Client, Peer, Purpose, Session, CHANNEL_WAIT};
use nexus_plugin::{Problem, Response};
use russh::{ChannelMsg, Sig};
use russh_sftp::{
    client::{error::Error, SftpSession},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::AsyncWriteExt,
    sync::watch,
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

const CHANGED: Problem = Problem(409, "WORKSPACE_TRANSFER_SOURCE_CHANGED");
const MISMATCH: Problem = Problem(409, "WORKSPACE_TRANSFER_SIZE_MISMATCH");
const FAILED: Problem = Problem(502, "WORKSPACE_OPERATION_FAILED");

pub(super) async fn run(
    request: Arc<Request>,
    source: Arc<Client>,
    target: Arc<Client>,
    peer: Peer,
    cancel: CancellationToken,
    report: watch::Sender<Response>,
) {
    let sessions = tokio::select! {
        _ = cancel.cancelled() => {
            let _ = report.send_replace(closed());
            return;
        },
        pair = timeout(CHANNEL_WAIT,async {
            if request.method == "local" {
                files::open(&source).await.map(|from| (from, None))
            } else {
                tokio::try_join!(files::open(&source),files::open(&target)).map(|(from,to)| (from,Some(to)))
            }
        }) => pair,
    };
    let Ok(Ok((from, other))) = sessions else {
        let _ = report.send_replace(unavailable());
        return;
    };
    let to = other.as_ref().unwrap_or(&from);
    let local = format!("/tmp/.nexus-transfer-{}", token());
    let parent = request.destination.rsplit_once('/').map_or("", |(p, _)| p);
    let remote = format!("{parent}/.nexus-direct-{}", token());
    let mut job = Transfer {
        request: &request,
        source: &source,
        target: &target,
        peer: &peer,
        from: &from,
        to,
        cancel: &cancel,
        report: &report,
        pin: format!("{local}/known_hosts"),
        payload: format!("{remote}/payload"),
        local,
        remote,
        created_local: false,
        created_pin: false,
        created_remote: false,
        dispatched: false,
        staged: false,
    };
    let mut result = job.copy().await;
    if !matches!(
        timeout(Duration::from_secs(3), job.cleanup()).await,
        Ok(true)
    ) {
        result = Err(UNKNOWN);
    }
    if job.staged && (cancel.is_cancelled() || result.is_err()) {
        if !matches!(
            timeout(
                Duration::from_secs(1),
                files::remove_tree(to, &request.destination, true)
            )
            .await,
            Ok(Ok(()))
        ) {
            result = Err(UNKNOWN);
        } else if result.is_ok() {
            result = closed();
        }
    }
    let _ = from.close().await;
    if let Some(to) = other {
        let _ = to.close().await;
    }
    let _ = report.send_replace(result);
}

struct Transfer<'a> {
    request: &'a Request,
    source: &'a Client,
    target: &'a Client,
    peer: &'a Peer,
    from: &'a SftpSession,
    to: &'a SftpSession,
    cancel: &'a CancellationToken,
    report: &'a watch::Sender<Response>,
    local: String,
    remote: String,
    pin: String,
    payload: String,
    created_local: bool,
    created_pin: bool,
    created_remote: bool,
    dispatched: bool,
    staged: bool,
}

fn missing(error: &Error) -> bool {
    matches!(error,Error::Status(s) if s.status_code==StatusCode::NoSuchFile)
}

fn removed(result: Result<(), Error>) -> bool {
    result.is_ok() || result.is_err_and(|e| missing(&e))
}

// Only an explicit refusal to create a private directory is safe to retry.
// An inconclusive reply gives us neither ownership nor evidence of absence.
fn created(result: Result<(), Error>) -> Result<bool, Problem> {
    match result {
        Ok(()) => Ok(true),
        Err(e @ Error::Status(_)) => match files::file_error(e) {
            UNKNOWN | DISCONNECTED => Err(UNKNOWN),
            _ => Ok(false),
        },
        Err(_) => Err(UNKNOWN),
    }
}

impl Transfer<'_> {
    async fn install_pin(&mut self) -> Result<bool, Problem> {
        if !created(self.from.create_dir(&self.local).await)? {
            return Ok(false);
        }
        self.created_local = true;
        if files::chmod(self.from, &self.local, 0o700).await.is_err() {
            return Ok(false);
        }
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let attrs = FileAttributes {
            permissions: Some(0o600),
            ..FileAttributes::empty()
        };
        let Ok(mut file) = self
            .from
            .open_with_flags_and_attributes(&self.pin, flags, attrs)
            .await
        else {
            return Ok(false);
        };
        self.created_pin = true;
        let written = file
            .write_all(command::known_host(self.peer).as_bytes())
            .await;
        Ok(file.shutdown().await.is_ok() && written.is_ok() && !self.cancel.is_cancelled())
    }

    async fn prepare(&mut self) -> Result<bool, Problem> {
        if self.request.method != "local" && !self.install_pin().await? {
            return Ok(false);
        }
        if self.cancel.is_cancelled() || !created(self.to.create_dir(&self.remote).await)? {
            return Ok(false);
        }
        self.created_remote = true;
        Ok(files::chmod(self.to, &self.remote, 0o700).await.is_ok())
    }

    async fn cleanup(&self) -> bool {
        // Both peers must get a cleanup attempt even if one becomes unreachable.
        let (local, remote) = tokio::join!(
            async {
                let pin = !self.created_pin || removed(self.from.remove_file(&self.pin).await);
                let dir = !self.created_local || removed(self.from.remove_dir(&self.local).await);
                pin && dir
            },
            async {
                if !self.created_remote {
                    return true;
                }
                if self.dispatched && !self.staged {
                    files::remove_tree(self.to, &self.remote, true)
                        .await
                        .is_ok()
                } else {
                    removed(self.to.remove_dir(&self.remote).await)
                }
            }
        );
        local && remote
    }

    async fn copy(&mut self) -> Response {
        let r = self.request;
        let before = self
            .from
            .symlink_metadata(&r.path)
            .await
            .map_err(files::file_error)?;
        let tree = before.is_dir();
        let size = if tree {
            0
        } else if before.is_regular() {
            before.size.ok_or(CHANGED)?
        } else {
            return unavailable();
        };
        let methods = command::methods(&r.method, tree);
        if methods.is_empty() {
            return unavailable();
        }
        if tree && r.method == "local" {
            // Resolve both paths before creating a staging directory. A
            // symlink in the destination parent may point into the source.
            let source = self
                .from
                .canonicalize(&r.path)
                .await
                .map_err(files::file_error)?;
            let parent = r.destination.rsplit_once('/').map_or("", |(dir, _)| dir);
            let target = self
                .to
                .canonicalize(if parent.is_empty() { "/" } else { parent })
                .await
                .map_err(files::file_error)?;
            if inside_source(&source, &target) {
                return Err(Problem(409, "WORKSPACE_TRANSFER_SAME_PATH"));
            }
        }
        match self.to.symlink_metadata(&r.destination).await {
            Ok(_) => return Err(Problem(409, "WORKSPACE_FILE_EXISTS")),
            Err(e) if missing(&e) => (),
            Err(e) => return Err(files::file_error(e)),
        }
        if self.cancel.is_cancelled() || !self.prepare().await? {
            return unavailable();
        }
        for &method in methods {
            if self.cancel.is_cancelled() {
                return unavailable();
            }
            let (check, copy) =
                command::commands(self.peer, method, &self.pin, &r.path, &self.remote, tree);
            if !probe(self.source, check, self.cancel).await {
                continue;
            }
            let mut ch = tokio::select! {
                _ = self.cancel.cancelled() => return unavailable(),
                opened = self.source.session(Purpose::Command) => match opened {
                    Ok(c) => c,
                    Err(_) => return unavailable(),
                },
            };
            if self.cancel.is_cancelled() {
                let _ = ch.close().await;
                return unavailable();
            }
            // Dispatch commits the method. Never retry via another transport
            // when a remote writer may still exist.
            self.dispatched = true;
            self.progress(method, 0);
            let mut progress = progress::Rsync::default();
            let stdout = |data: &[u8]| {
                if tree && method == "rsync" {
                    if let Some(bytes) = progress.feed(data) {
                        self.progress(method, bytes);
                    }
                }
            };
            let result = tokio::select! {
                _ = self.cancel.cancelled() => Err(UNKNOWN),
                status = exit_status(&mut ch, copy, stdout) => outcome(status),
                _ = self.monitor(method,(!tree).then_some(size)) => Err(UNKNOWN),
            };
            if result == Err(UNKNOWN) {
                let _ = timeout(Duration::from_millis(500), ch.signal(Sig::TERM)).await;
            }
            let _ = timeout(Duration::from_millis(500), ch.close()).await;
            result?;
            let after = self
                .from
                .symlink_metadata(&r.path)
                .await
                .map_err(|_| CHANGED)?;
            if !same_payload(&before, &after) || after.mtime != before.mtime {
                return Err(CHANGED);
            }
            let copied = self
                .to
                .symlink_metadata(&self.payload)
                .await
                .map_err(|_| MISMATCH)?;
            if !same_payload(&before, &copied) {
                return Err(MISMATCH);
            }
            if self.cancel.is_cancelled() {
                return Err(UNKNOWN);
            }
            self.to
                .rename(&self.payload, &r.destination)
                .await
                .map_err(|_| UNKNOWN)?;
            self.staged = true;
            let bytes = if tree { progress.bytes } else { size };
            return Ok((200, json!({"state":"copied","method":method,"bytes":bytes})));
        }
        unavailable()
    }

    fn progress(&self, method: &str, bytes: u64) {
        let _ = self.report.send_replace(Ok((
            200,
            json!({"state":"running","method":method,"bytes":bytes}),
        )));
    }

    // Progress is advisory. A slow metadata request must not block channel
    // output, delay cancellation, or obscure a confirmed command exit.
    async fn monitor(&self, method: &str, size: Option<u64>) {
        while !self.source.is_closed() && !self.target.is_closed() {
            sleep(Duration::from_millis(500)).await;
            let Some(size) = size else { continue };
            if let Ok(info) = self.to.symlink_metadata(&self.payload).await {
                if let Some(bytes) = info.size.filter(|_| info.is_regular()) {
                    self.progress(method, size.min(bytes));
                }
            }
        }
    }
}

fn same_payload(before: &FileAttributes, actual: &FileAttributes) -> bool {
    before.file_type() == actual.file_type() && (before.is_dir() || before.size == actual.size)
}

fn inside_source(source: &str, parent: &str) -> bool {
    source == "/"
        || parent == source
        || parent
            .strip_prefix(source)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn outcome(status: Option<u32>) -> Result<(), Problem> {
    match status {
        Some(0) => Ok(()),
        Some(255) | None => Err(UNKNOWN),
        _ => Err(FAILED),
    }
}

async fn exit_status(
    ch: &mut Session,
    command: String,
    mut stdout: impl FnMut(&[u8]),
) -> Option<u32> {
    ch.exec(true, command).await.ok()?;
    ch.eof().await.ok()?;
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } => stdout(&data),
            ChannelMsg::ExitStatus { exit_status } => return Some(exit_status),
            ChannelMsg::Close | ChannelMsg::Failure | ChannelMsg::ExitSignal { .. } => return None,
            _ => (),
        }
    }
    None
}

async fn probe(source: &Client, command: String, cancel: &CancellationToken) -> bool {
    let mut ch = tokio::select! {
        _ = cancel.cancelled() => return false,
        opened = source.session(Purpose::Command) => match opened {
            Ok(ch) => ch,
            Err(_) => return false,
        },
    };
    let ok = tokio::select! {
        _ = cancel.cancelled() => false,
        result = timeout(CHANNEL_WAIT,exit_status(&mut ch,command, |_| {})) => matches!(result,Ok(Some(0))),
    };
    let _ = timeout(Duration::from_millis(500), ch.close()).await;
    ok
}

#[test]
fn only_explicit_success_confirms_dispatch() {
    assert_eq!(outcome(Some(0)), Ok(()));
    assert_eq!(outcome(Some(1)), Err(FAILED));
    assert_eq!(outcome(Some(255)), Err(UNKNOWN));
    assert_eq!(outcome(None), Err(UNKNOWN));
}

#[test]
fn uncertain_directory_creation_never_allows_fallback() {
    assert_eq!(created(Ok(())), Ok(true));
    assert_eq!(created(Err(Error::Timeout)), Err(UNKNOWN));
}

#[test]
fn local_staging_must_be_outside_the_source() {
    for parent in ["/tree", "/tree/child"] {
        assert!(inside_source("/tree", parent));
    }
    for parent in ["/", "/other", "/tree2"] {
        assert!(!inside_source("/tree", parent));
    }
    assert!(inside_source("/", "/other"));
}

#[test]
fn directories_may_have_different_sizes_but_never_change_type() {
    let attrs = |mode, bytes| FileAttributes {
        permissions: Some(mode),
        size: Some(bytes),
        ..FileAttributes::empty()
    };
    let tree = attrs(0o040755, 4096);
    let file = attrs(0o100644, 4096);
    let link = attrs(0o120777, 4096);
    assert!(same_payload(&tree, &attrs(0o040755, 512)));
    assert!(!same_payload(&tree, &file));
    assert!(!same_payload(&tree, &link));
    assert!(!same_payload(&file, &link));
    assert!(!same_payload(&file, &attrs(0o100644, 512)));
}
