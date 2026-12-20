use crate::protocol::Client;
use nexus_plugin::http::AsyncInput;
use nexus_plugin::{Host, Problem, Response};
use russh_sftp::{
    client::{error::Error, fs::ReadDir, Config, SftpSession},
    protocol::{FileAttributes, FileType, OpenFlags, StatusCode},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    io,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    time::interval,
};

mod channel;
mod listing;
mod reads;
mod writes;
pub(in crate::protocol) use channel::open;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(in crate::protocol) use tests::Cancellation;

const INVALID: Problem = Problem(400, "SSH_INVALID_OPTIONS");
const NOT_FOUND: Problem = Problem(404, "SSH_FILE_NOT_FOUND");
const EXISTS: Problem = Problem(409, "SSH_FILE_EXISTS");
const DENIED: Problem = Problem(403, "SSH_PERMISSION_DENIED");
const DISCONNECTED: Problem = Problem(409, "SSH_CONNECTION_CLOSED");
const SIZE_MISMATCH: Problem = Problem(409, "SSH_TRANSFER_SIZE_MISMATCH");
const UNKNOWN: Problem = Problem(409, "OPERATION_OUTCOME_UNKNOWN");
const FAILED: Problem = Problem(502, "SSH_FILE_OPERATION_FAILED");
const CHANNEL: Problem = Problem(502, "SSH_CHANNEL_FAILED");
const CHUNK: usize = 512 << 10;
const IDLE: Duration = Duration::from_secs(15);

type FileResult<T> = Result<T, Problem>;

const COPY_PREFIX: &str = ".nexus-copy-";
const UPLOAD_PREFIX: &str = ".nexus-upload-";

pub(in crate::protocol) fn copy_stage(path: &str) -> bool {
    stage_name(path, COPY_PREFIX)
}

fn stage_name(path: &str, prefix: &str) -> bool {
    let Some(uuid) = path.rsplit('/').next().and_then(|s| s.strip_prefix(prefix)) else {
        return false;
    };
    uuid.len() == 36
        && uuid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

// A candidate name grants no ownership. Only an exclusive create or a
// completed direct transfer can register the path on this connection.
fn stage_path(input: &Value, uuid: &str) -> FileResult<String> {
    let dir = input["path"].as_str().ok_or(INVALID)?;
    if input.as_object().is_none_or(|v| v.len() != 3)
        || input["handle"].as_str().is_none_or(str::is_empty)
        || !(dir == "/" || mutable_path(dir))
    {
        return Err(INVALID);
    }
    let prefix = match input["kind"].as_str() {
        Some("copy") => COPY_PREFIX,
        Some("upload") => UPLOAD_PREFIX,
        _ => return Err(INVALID),
    };
    let path = join(dir, &format!("{prefix}{uuid}"))?;
    stage_name(&path, prefix).then_some(path).ok_or(INVALID)
}

#[derive(Default)]
pub(in crate::protocol) struct Files {
    // Per SSH connection. Only exclusive creates and completed direct transfers
    // can confer ownership. The value permits a recursive directory cleanup.
    stages: RefCell<HashMap<String, bool>>,
    listings: HashMap<String, listing::Listing>,
    session: Option<std::sync::Arc<channel::Session>>,
    writes: writes::Writes,
    reads: reads::Reads,
}

impl Files {
    pub(in crate::protocol) fn adopt_copy(&self, path: &str) {
        self.stages.borrow_mut().insert(path.into(), true);
    }

    pub(in crate::protocol) async fn call(
        &mut self,
        client: &Client,
        method: &str,
        input: Value,
        host: &dyn Host,
    ) -> Response {
        if method == "sftp.close" {
            self.close().await;
            return Ok((200, json!({})));
        }
        if matches!(method, "sftp.list.close" | "sftp.read.close") {
            if input.as_object().is_none_or(|args| args.len() != 2) {
                return Err(INVALID);
            }
            let id = input["cursor"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or(INVALID)?;
            if method == "sftp.read.close" {
                self.reads.close(id).await;
            } else {
                self.listings.remove(id);
            }
            return Ok((200, json!({})));
        }
        if host.request().cancelled() {
            return Err(Problem(409, "SSH_OPERATION_CANCELLED"));
        }

        if method == "sftp.stage.path" {
            let path = stage_path(&input, &host.uuid()?)?;
            return Ok((200, json!({"path":path})));
        }
        if matches!(
            method,
            "sftp.stage.write" | "sftp.stage.poll" | "sftp.stage.cancel"
        ) {
            let expected = if method == "sftp.stage.write" { 5 } else { 3 };
            if input.as_object().is_none_or(|m| m.len() != expected)
                || input["offset"].as_u64().is_none()
            {
                return Err(INVALID);
            }
        }
        let mut input = input;
        // Upload size is independent from the maximum size of an inline RPC block.
        let (length, sha256) = if method == "sftp.stage.write" {
            let args = input.as_object_mut().ok_or(INVALID)?;
            let length = args
                .remove("length")
                .and_then(|v| v.as_u64())
                .ok_or(INVALID)?;
            let sha256 = args
                .remove("sha256")
                .and_then(|v| v.as_bool())
                .ok_or(INVALID)?;
            (length, sha256)
        } else {
            (0, false)
        };
        let mut request = Request::parse_operation(method, input)?;
        if method == "sftp.write" {
            use std::io::Read;
            host.input()
                .take(CHUNK as u64 + 1)
                .read_to_end(&mut request.data)
                .map_err(|_| INVALID)?;
        }
        let path = &request.path;
        match method {
            "sftp.stage.cancel" | "sftp.stage.poll" | "sftp.stage.write" => {
                if !stage_name(path, UPLOAD_PREFIX)
                    || self.stages.borrow().get(path) != Some(&false)
                {
                    return Err(INVALID);
                }
                if method == "sftp.stage.poll" {
                    return self.writes.poll(path, request.offset).await;
                }
                if method == "sftp.stage.cancel" {
                    self.writes.cancel(path, request.offset).await;
                    return Ok((200, json!({"state":"closed"})));
                }
                if length == 0 || length > ((1 << 53) - 1) - request.offset {
                    return Err(INVALID);
                }
            }
            "sftp.stage.close" => self.writes.close(path).await,
            "sftp.rename" | "sftp.write" | "sftp.remove"
                if self.writes.busy(path) || self.writes.busy(&request.destination) =>
            {
                return Err(INVALID)
            }
            _ => {}
        }
        // A canceled call must never leave a partially consumed reply in the
        // cached file channel. The other channels on this SSH client stay live.
        let fs = match self.session.take() {
            Some(session) => session,
            None => tokio::select! {
                result = open(client) => std::sync::Arc::new(result?),
                _ = cancelled(host) => return Err(Problem(409,"SSH_OPERATION_CANCELLED")),
            },
        };
        if method == "sftp.stage.write" {
            self.session = Some(fs.clone());
            return self
                .writes
                .start(fs, request, length, sha256, AsyncInput::open(host, "")?);
        }
        let result = dispatch(&fs, method, request, host, self).await;
        if matches!(result, Err(UNKNOWN | DISCONNECTED)) {
            self.reads.clear();
            let _ = fs.close().await;
        } else {
            self.session = Some(fs);
        }
        result.map(|value| (200, value))
    }

    pub(in crate::protocol) async fn close(&mut self) {
        self.writes.stop().await;
        self.listings.clear();
        self.reads.clear();
        if let Some(fs) = self.session.take() {
            let _ = fs.close().await;
        }
    }
}

async fn cancelled(host: &dyn Host) {
    let mut timer = interval(Duration::from_millis(40));
    loop {
        timer.tick().await;
        if host.request().cancelled() {
            break;
        }
    }
}

async fn dispatch(
    fs: &SftpSession,
    method: &str,
    request: Request,
    host: &dyn Host,
    files: &mut Files,
) -> FileResult<Value> {
    let call = async {
        if method == "sftp.list" {
            return listing::page(fs, request, &mut files.listings).await;
        }
        if method == "sftp.read" {
            let bytes = files.reads.block(fs, &request).await?;
            if !bytes.is_empty() {
                host.output(&bytes)?;
            }
            return Ok(json!({"length":bytes.len(),"eof":bytes.len()<request.block_size()}));
        }
        request.execute(fs, method, files.stages.get_mut()).await
    };
    tokio::select! {
        result = call => result,
        _ = cancelled(host) => Err(UNKNOWN),
    }
}

pub(in crate::protocol) fn file_error(error: Error) -> Problem {
    match error {
        Error::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => NOT_FOUND,
            StatusCode::PermissionDenied => DENIED,
            StatusCode::NoConnection | StatusCode::ConnectionLost | StatusCode::Eof => DISCONNECTED,
            _ => FAILED,
        },
        Error::Timeout => UNKNOWN,
        Error::IO(_) | Error::UnexpectedBehavior(_) => DISCONNECTED,
        _ => FAILED,
    }
}

fn read_error(error: io::Error) -> Problem {
    match error.kind() {
        io::ErrorKind::TimedOut => UNKNOWN,
        io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe => DISCONNECTED,
        _ => FAILED,
    }
}

pub(in crate::protocol) fn valid_path(path: &str) -> bool {
    !path.is_empty() && path.len() <= 4096 && !path.contains('\0')
}

pub(in crate::protocol) fn mutable_path(path: &str) -> bool {
    valid_path(path) && path.starts_with('/') && path[1..].split('/').all(child_name)
}

fn child_name(name: &str) -> bool {
    valid_path(name) && !name.contains('/') && !matches!(name, "." | "..")
}

fn join(dir: &str, name: &str) -> FileResult<String> {
    if !child_name(name) {
        return Err(INVALID);
    }
    let path = format!("{}/{name}", dir.trim_end_matches('/'));
    valid_path(&path).then_some(path).ok_or(INVALID)
}

fn basename(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
}

async fn real_path(fs: &SftpSession, path: &str) -> FileResult<String> {
    let resolved = fs.canonicalize(path).await.map_err(file_error)?;
    if resolved != "/" && !mutable_path(&resolved) {
        return Err(INVALID);
    }
    Ok(resolved)
}

async fn link_target(fs: &SftpSession, path: &str) -> FileResult<String> {
    let target = fs.read_link(path).await.map_err(file_error)?;
    valid_path(&target).then_some(target).ok_or(INVALID)
}

fn metadata(path: &str, attrs: &FileAttributes, ownership: bool) -> Value {
    let kind = match attrs.file_type() {
        FileType::Dir => "directory",
        FileType::File => "file",
        FileType::Symlink => "link",
        FileType::Other => "other",
    };
    let mut result = json!({
        "name":basename(path),"path":path,"kind":kind,"size":attrs.len(),
        "modifiedAt":u64::from(attrs.mtime.unwrap_or_default())*1000,
        "mode":attrs.permissions.unwrap_or_default()
    });
    if ownership {
        if let (Some(uid), Some(gid)) = (attrs.uid, attrs.gid) {
            result["uid"] = json!(uid);
            result["gid"] = json!(gid);
        }
    }
    result
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Request {
    #[serde(rename = "handle")]
    _handle: String,
    path: String,
    destination: String,
    target: String,
    query: String,
    cursor: Option<String>,
    offset: u64,
    length: usize,
    mode: Option<u32>,
    uid: Option<u32>,
    gid: Option<u32>,
    #[serde(skip)]
    data: Vec<u8>,
    follow: bool,
    parents: bool,
    overwrite: bool,
    exclusive: bool,
    stage: bool,
    recursive: bool,
    truncate: bool,
}

impl Request {
    fn parse_operation(method: &str, input: Value) -> FileResult<Self> {
        if method == "sftp.stage.close"
            && (input.as_object().is_none_or(|v| v.len() != 2)
                || input["handle"].as_str().is_none_or(str::is_empty))
        {
            return Err(INVALID);
        }
        let request = Self::parse(input)?;
        if method != "sftp.read" && request.cursor.is_some() != (method == "sftp.list") {
            return Err(INVALID);
        }
        if request.stage || method == "sftp.stage.close" {
            let path = &request.path;
            let copy = copy_stage(path);
            let upload = stage_name(path, UPLOAD_PREFIX);
            if !mutable_path(path)
                || !(copy || upload)
                || !match method {
                    "sftp.stage.close" => true,
                    "sftp.write" => request.offset == 0 && request.exclusive,
                    "sftp.symlink" => copy,
                    "sftp.mkdir" => upload && !request.parents,
                    _ => false,
                }
            {
                return Err(INVALID);
            }
        }
        Ok(request)
    }

    fn parse(input: Value) -> FileResult<Self> {
        let request: Self = serde_json::from_value(input).map_err(|_| INVALID)?;
        if !valid_path(&request.path) || request.offset > (1 << 53) - 1 || request.length > CHUNK {
            return Err(INVALID);
        }
        Ok(request)
    }

    async fn execute(
        self,
        fs: &SftpSession,
        method: &str,
        stages: &mut HashMap<String, bool>,
    ) -> FileResult<Value> {
        let path = self.path.as_str();
        match method {
            "sftp.stage.close" => {
                let recursive = *stages.get(path).ok_or(NOT_FOUND)?;
                let result = if recursive {
                    remove_tree(fs, path, true).await
                } else {
                    fs.remove_file(path).await.map_err(file_error)
                };
                match result {
                    Ok(()) | Err(NOT_FOUND) => {
                        stages.remove(path);
                    }
                    Err(error) => return Err(error),
                }
            }
            "sftp.readlink" => return Ok(json!({"target":link_target(fs,path).await?})),
            "sftp.symlink" => {
                if !valid_path(&self.target) || !mutable_path(path) {
                    return Err(INVALID);
                }
                fs.symlink(self.target, path).await.map_err(file_error)?;
                if self.stage {
                    stages.insert(path.into(), false);
                }
            }
            "sftp.realpath" => return Ok(json!({"path":real_path(fs,path).await?})),
            "sftp.stat" => {
                let attrs = if self.follow {
                    fs.metadata(path).await
                } else {
                    fs.symlink_metadata(path).await
                }
                .map_err(file_error)?;
                return Ok(metadata(path, &attrs, true));
            }
            "sftp.search" => {
                if self.query.trim().is_empty() || self.query.len() > 1024 {
                    return Err(INVALID);
                }
                return listing::search(fs, path, &self.query, self.offset).await;
            }
            "sftp.mkdir" if self.parents => mkdir_all(fs, path).await?,
            "sftp.mkdir" => {
                if let Err(error) = fs.create_dir(path).await {
                    return Err(create_error(fs, path, error).await);
                }
                if self.stage {
                    stages.insert(path.into(), true);
                }
            }
            "sftp.write" => return self.write(fs, stages).await,
            "sftp.chmod" => chmod(fs, path, self.mode.ok_or(INVALID)?).await?,
            "sftp.chown" => {
                let attrs = FileAttributes {
                    uid: Some(self.uid.ok_or(INVALID)?),
                    gid: Some(self.gid.ok_or(INVALID)?),
                    ..FileAttributes::empty()
                };
                fs.set_metadata(path, attrs).await.map_err(file_error)?;
            }
            "sftp.remove" => {
                if !mutable_path(path) {
                    return Err(INVALID);
                }
                if self.recursive {
                    remove_tree(fs, path, false).await?;
                } else if fs
                    .symlink_metadata(path)
                    .await
                    .map_err(file_error)?
                    .is_dir()
                {
                    fs.remove_dir(path).await.map_err(file_error)?;
                } else {
                    fs.remove_file(path).await.map_err(file_error)?;
                }
                stages.remove(path);
            }
            "sftp.rename" => {
                let to = self.destination.as_str();
                if !mutable_path(path) || !mutable_path(to) || path == to {
                    return Err(INVALID);
                }
                rename(fs, path, to, self.overwrite).await?;
                stages.remove(path);
                stages.remove(to);
            }
            _ => return Err(INVALID),
        }
        Ok(json!({}))
    }

    fn block_size(&self) -> usize {
        if self.length == 0 {
            CHUNK
        } else {
            self.length
        }
    }

    async fn write(
        &self,
        fs: &SftpSession,
        stages: &mut HashMap<String, bool>,
    ) -> FileResult<Value> {
        let data = &self.data;
        let first = self.offset == 0;
        if data.len() > CHUNK || !first && (self.exclusive || self.truncate) {
            return Err(INVALID);
        }
        let mut flags = OpenFlags::WRITE;
        flags.set(OpenFlags::CREATE, first);
        flags.set(OpenFlags::EXCLUDE, self.exclusive);
        flags.set(OpenFlags::TRUNCATE, self.truncate);
        let mut file = match fs.open_with_flags(self.path.as_str(), flags).await {
            Ok(file) => file,
            Err(error) if self.exclusive => return Err(create_error(fs, &self.path, error).await),
            Err(error) => return Err(file_error(error)),
        };
        if self.stage {
            stages.insert(self.path.clone(), false);
        }
        let result = async {
            // russh-sftp resolves SeekFrom::End via FSTAT on this handle.
            // Never fill a gap or overwrite bytes if the staged length changed.
            if !first && file.seek(io::SeekFrom::End(0)).await.map_err(read_error)? != self.offset {
                return Err(SIZE_MISMATCH);
            }
            file.write_all(data).await.map_err(|_| UNKNOWN)
        }
        .await;
        file.close().await.map_err(|_| UNKNOWN)?;
        result?;
        Ok(json!({"written":data.len()}))
    }
}

// SFTP v3 has no "already exists" status. Only report a collision after
// confirming that the target is present, including dangling links.
async fn create_error(fs: &SftpSession, path: &str, error: Error) -> Problem {
    let problem = file_error(error);
    if problem == FAILED && fs.symlink_metadata(path).await.is_ok() {
        EXISTS
    } else {
        problem
    }
}

pub(in crate::protocol) async fn chmod(fs: &SftpSession, path: &str, mode: u32) -> FileResult<()> {
    if mode > 0o7777 {
        return Err(INVALID);
    }
    let attrs = FileAttributes {
        permissions: Some(mode),
        ..FileAttributes::empty()
    };
    fs.set_metadata(path, attrs).await.map_err(file_error)
}

async fn rename(fs: &SftpSession, from: &str, to: &str, overwrite: bool) -> FileResult<()> {
    if overwrite {
        if !fs.posix_rename(from, to).await.map_err(file_error)? {
            return Err(Problem(501, "SSH_ATOMIC_SAVE_UNAVAILABLE"));
        }
    } else if let Err(error) = fs.rename(from, to).await {
        // SFTP v3 reports EXDEV as a generic server failure. Only a definite
        // rejection with an absent destination may lead to a staged copy.
        if matches!(&error, Error::Status(status) if matches!(status.status_code, StatusCode::Failure | StatusCode::OpUnsupported))
        {
            return match fs.symlink_metadata(to).await {
                Ok(_) => Err(EXISTS),
                Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
                    Err(Problem(501, "SSH_ATOMIC_SAVE_UNAVAILABLE"))
                }
                Err(_) => Err(UNKNOWN),
            };
        }
        return Err(file_error(error));
    }
    Ok(())
}

async fn mkdir_all(fs: &SftpSession, path: &str) -> FileResult<()> {
    let mut prefix = String::new();
    for part in path
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
    {
        if !prefix.is_empty() || path.starts_with('/') {
            prefix.push('/');
        }
        prefix.push_str(part);
        match fs.metadata(prefix.as_str()).await.map_err(file_error) {
            Ok(attrs) if attrs.is_dir() => continue,
            Ok(_) => return Err(EXISTS),
            Err(NOT_FOUND) => (),
            Err(error) => return Err(error),
        }
        if let Err(error) = fs.create_dir(prefix.as_str()).await {
            if !fs.metadata(prefix.as_str()).await.is_ok_and(|a| a.is_dir()) {
                return Err(file_error(error));
            }
        }
    }
    Ok(())
}

pub(in crate::protocol) async fn remove_tree(
    fs: &SftpSession,
    root: &str,
    owned_stage: bool,
) -> FileResult<()> {
    if !mutable_path(root) {
        return Err(INVALID);
    }
    let mut parents: Vec<(String, ReadDir)> = Vec::new();
    let mut next = Some(root.to_owned());
    while let Some(path) = next.take() {
        match fs.symlink_metadata(path.as_str()).await.map_err(file_error) {
            Ok(attrs) if attrs.is_dir() => {
                // A staged directory may already have inherited read-only modes.
                // Never change permissions during a user-requested removal.
                if owned_stage && attrs.permissions.is_some_and(|m| m & 0o700 != 0o700) {
                    chmod(fs, &path, 0o700).await?;
                }
                let children = fs.read_dir(path.as_str()).await.map_err(file_error)?;
                parents.push((path, children));
            }
            Ok(_) => fs.remove_file(path.as_str()).await.map_err(file_error)?,
            Err(NOT_FOUND) => (),
            Err(error) => return Err(error),
        }
        while let Some((dir, children)) = parents.last_mut() {
            if let Some(child) = children.next() {
                next = Some(join(dir, &child.file_name())?);
                break;
            }
            fs.remove_dir(dir.as_str()).await.map_err(file_error)?;
            parents.pop();
        }
    }
    Ok(())
}
