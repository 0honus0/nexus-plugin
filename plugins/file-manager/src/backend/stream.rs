use super::*;
use crate::text_file::{Save, TextStream};
use crate::{remote::Session, runtime::State, transfer::Task, tree::Archive};

use nexus_plugin::http::{BodyEvent, Part};
use std::{
    cell::{Cell, OnceCell, RefCell},
    fmt::Write as _,
    io::{self, Read, Write},
    sync::atomic::{AtomicBool, Ordering},
    sync::mpsc::{sync_channel, Receiver, SyncSender},
    thread::{self, JoinHandle},
};

const MAX_UPLOAD_PART: u64 = 32 << 20;
pub const CHUNK: u64 = 256 * 1024;

// A panicked producer permanently disqualifies this image for reuse.
static WORKER_FAILED: AtomicBool = AtomicBool::new(false);

pub fn worker_failed() -> bool {
    WORKER_FAILED.load(Ordering::Relaxed)
}

// A serializer may emit many ABI chunks in a single call (notably ZIP's
// central directory). Only owned data crosses the thread boundary. SFTP and
// all host callbacks stay on the thread handling the current request.
type Output = Result<(Vec<u8>, bool), Problem>;
pub struct ChunkStream {
    pub expires: u64,
    reader: Option<Receiver<Output>>,
    worker: Option<JoinHandle<()>>,
}

impl ChunkStream {
    pub fn spawn(
        produce: impl FnOnce(SyncSender<Output>) -> Result<Vec<u8>, Problem> + Send + 'static,
    ) -> Result<Self, Problem> {
        let (sender, reader) = sync_channel(1);
        let worker = thread::Builder::new()
            .spawn(move || {
                let result = produce(sender.clone());
                let _ = sender.send(result.map(|bytes| (bytes, true)));
            })
            .map_err(|_| FAILED)?;
        Ok(Self {
            expires: now() + 120000,
            reader: Some(reader),
            worker: Some(worker),
        })
    }

    pub fn next(&self) -> Output {
        self.reader
            .as_ref()
            .ok_or(FAILED)?
            .recv()
            .map_err(|_| FAILED)?
    }
}

impl Drop for ChunkStream {
    fn drop(&mut self) {
        // Wake a producer blocked on a full channel before waiting for it.
        drop(self.reader.take());
        if let Some(worker) = self.worker.take() {
            if worker.join().is_err() {
                WORKER_FAILED.store(true, Ordering::Relaxed);
            }
        }
    }
}

#[derive(Default)]
pub struct Chunks {
    bytes: RefCell<Vec<u8>>,
    sender: OnceCell<SyncSender<Output>>,
    discard: Cell<bool>,
}

impl Chunks {
    pub fn pipe(&self, sender: SyncSender<Output>) -> Result<(), Problem> {
        self.sender.set(sender).map_err(|_| FAILED)?;
        self.discard.set(false);
        Ok(())
    }
    pub fn discard(&self) {
        self.discard.set(true);
    }
    pub fn pop(&self, flush: bool) -> Option<Vec<u8>> {
        let mut bytes = self.bytes.borrow_mut();
        if bytes.len() < CHUNK as usize {
            return (flush && !bytes.is_empty()).then(|| std::mem::take(&mut *bytes));
        }
        let rest = bytes.split_off(CHUNK as usize);
        Some(std::mem::replace(&mut *bytes, rest))
    }
    pub fn finish(self) -> Vec<u8> {
        self.bytes.into_inner()
    }
}

impl Write for Chunks {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        if self.discard.get() {
            return Ok(input.len());
        }
        let bytes = self.bytes.get_mut();
        let Some(sender) = self.sender.get() else {
            bytes.extend_from_slice(input);
            return Ok(input.len());
        };
        let n = input.len().min(CHUNK as usize - bytes.len());
        bytes.extend_from_slice(&input[..n]);
        if bytes.len() == CHUNK as usize && sender.send(Ok((std::mem::take(bytes), false))).is_err()
        {
            // ZipWriter can retry finalization on drop. Discard that output.
            self.discard.set(true);
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn json_input(host: &dyn Host, req: &mut Request) -> Result<(), Problem> {
    if !req.body.is_null() {
        return Err(INVALID_FILE);
    }
    req.body = req.json(host).map_err(|_| INVALID_FILE)?;
    if !req.body.is_object() {
        return Err(INVALID_FILE);
    }
    Ok(())
}

// Switch transport before reaching the host ABI envelope size. Count encoded
// bytes (including escapes) without constructing a second copy of the JSON.
pub(super) struct InlineBudget(pub(super) usize);
impl Write for InlineBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or(io::ErrorKind::WriteZero)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl State {
    pub fn json_response(&mut self, host: &dyn Host, mut response: Value) -> ResultValue {
        if response["body"].is_null()
            || !response["status"]
                .as_u64()
                .is_some_and(|s| (200..300).contains(&s))
            || serde_json::to_writer(InlineBudget(1 << 20), &response["body"]).is_ok()
        {
            return Ok(response);
        }
        let body = response
            .as_object_mut()
            .and_then(|obj| obj.remove("body"))
            .ok_or(FAILED)?;
        let pending = self.bodies.reserve(host)?;
        let stream = ChunkStream::spawn(move |sender| {
            let mut output = Chunks::default();
            output.pipe(sender)?;
            serde_json::to_writer(&mut output, &body).map_err(|_| FAILED)?;
            Ok(output.finish())
        })?;

        response["headers"]["content-type"] = json!("application/json");
        response["headers"]["cache-control"] = json!("no-store");
        self.bodies.respond(pending, response, Body::Json(stream))
    }
}

pub enum Body {
    Json(ChunkStream),
    Download(Box<Download>),
}

pub struct Download {
    pub session: Session,
    pub task: Option<String>,
    pub source: Source,
    pub bytes: u64,
    pub expires: u64,
}
impl Download {
    pub fn close_sources(&self, host: &dyn Host) {
        if let Source::File { cursor, .. } = &self.source {
            let _ = self
                .session
                .call(host, "file.read.close", json!({"cursor":cursor}));
        }
        if let Source::Archive(archive) = &self.source {
            archive.close_listings(host, &self.session);
        }
    }
}

pub enum Source {
    File {
        cursor: String,
        path: String,
        start: u64,
        length: u64,
    },
    Archive(Box<Archive>),
    Text(Box<TextStream>),
}

fn range(header: &str, size: u64) -> Option<(u64, u64)> {
    let (left, right) = header.trim().strip_prefix("bytes=")?.split_once('-')?;
    if size == 0
        || !left
            .bytes()
            .chain(right.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start = if left.is_empty() {
        size.saturating_sub(right.parse().ok()?)
    } else {
        left.parse().ok()?
    };
    let end = if left.is_empty() || right.is_empty() {
        size - 1
    } else {
        right.parse::<u64>().ok()?.min(size - 1)
    };
    (start <= end).then_some((start, end))
}

pub fn disposition(name: &str) -> String {
    let mut result = String::from("attachment; filename*=UTF-8''");
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            result.push(char::from(b));
        } else {
            write!(result, "%{b:02X}").expect("writing to String is infallible");
        }
    }
    result
}

impl State {
    pub fn download(&mut self, host: &dyn Host, session: &Session, req: &Request) -> ResultValue {
        let p = path(req.query.get("path").ok_or(INVALID_FILE)?)?;
        let entry = session.file_attrs(host, p)?;
        let size = entry["size"].as_u64().ok_or(FAILED)?;
        let mut headers = json!({"accept-ranges":"bytes","content-disposition":disposition(filename(p)),"content-type":"application/octet-stream"});
        let (status, start, length) = if let Some(header) = req
            .headers
            .get("range")
            .filter(|_| !req.headers.contains_key("if-range"))
        {
            let Some((a, b)) = range(header, size) else {
                return Ok(
                    json!({"status":416,"headers":{"accept-ranges":"bytes","content-range":format!("bytes */{size}")},"body":{"code":"WORKSPACE_DOWNLOAD_RANGE_INVALID"}}),
                );
            };
            headers["content-range"] = json!(format!("bytes {a}-{b}/{size}"));
            (206, a, b - a + 1)
        } else {
            (200, 0, size)
        };
        headers["content-length"] = json!(length.to_string());
        if req.method == "HEAD" {
            return Ok(json!({"status":status,"headers":headers}));
        }
        let pending = self.bodies.reserve(host)?;
        let task = if req.query.get("download").is_some_and(|v| v == "true") {
            let mut task = Task::new(host, session, "download", &[p.to_owned()], "")?;
            task.view["totalBytes"] = json!(length);
            task.progress(0, filename(p));
            let id = task.id().to_string();
            self.enqueue(task)?;
            Some(id)
        } else {
            None
        };
        self.bodies.respond(
            pending,
            json!({"status":status,"headers":headers}),
            Body::Download(Box::new(Download {
                session: session.clone(),
                task,
                bytes: 0,
                expires: now() + 120000,
                source: Source::File {
                    cursor: host.uuid()?,
                    path: p.into(),
                    start,
                    length,
                },
            })),
        )
    }

    pub fn stream(&mut self, host: &dyn Host, req: Value) -> ResultValue {
        let mut bodies = std::mem::take(&mut self.bodies);
        let result = bodies.handle(host, req, |body, event| match body {
            Body::Json(stream) => {
                if event == BodyEvent::Close {
                    return Ok(Part::new(&[], true));
                }
                let (data, done) = stream.next()?;
                stream.expires = now() + 120000;
                Ok(Part::owned(data, done))
            }
            Body::Download(d) => self.download_part(host, d, event),
        });
        self.bodies = bodies;
        result
    }

    fn download_part(
        &mut self,
        host: &dyn Host,
        d: &mut Download,
        event: BodyEvent,
    ) -> Result<Part, Problem> {
        if event == BodyEvent::Close {
            d.close_sources(host);
            if let Some(task) = &d.task {
                self.finish(task, "canceled", None);
            }
            return Ok(Part::new(&[], true));
        }
        let local =
            |(data, done): (Vec<u8>, bool)| (data.len() as u64, done, Part::owned(data, done));
        let result = match &mut d.source {
            Source::File {
                path,
                start,
                length,
                cursor,
            } => {
                let remaining = *length - d.bytes;
                let n = remaining.min(CHUNK);
                if n == 0 {
                    Ok((0, true, Part::new(&[], true)))
                } else {
                    d.session
                        .stream(
                            host,
                            "file.read",
                            json!({"path":path,"offset":*start+d.bytes,"length":n,"cursor":cursor}),
                            nexus_plugin::Input::Bytes(&[]),
                            true,
                        )
                        .and_then(|(reply, _)| {
                            if reply["length"] != n {
                                return Err(SIZE_MISMATCH);
                            }
                            Ok((n, n == remaining, Part::forwarded(n == remaining)))
                        })
                }
            }
            Source::Archive(archive) => archive.next(host, &d.session).map(local),
            Source::Text(stream) => stream.next(host, &d.session).map(local),
        };
        match result.and_then(|(n, done, part)| {
            d.bytes = d.bytes.checked_add(n).ok_or(SIZE_MISMATCH)?;
            Ok((part, done))
        }) {
            Err(err) => {
                d.close_sources(host);
                if let Some(task) = &d.task {
                    self.finish(task, "failed", Some(&err));
                }
                Err(err)
            }
            Ok((part, done)) => {
                if done {
                    d.close_sources(host);
                }
                d.expires = now() + 120000;
                if let Some(id) = &d.task {
                    if let Some(t) = self.tasks.iter_mut().find(|t| t.id() == id) {
                        t.progress(d.bytes, "");
                    }
                    if done {
                        self.finish(id, "completed", None);
                    } else {
                        self.notify(id);
                    }
                }
                Ok(part)
            }
        }
    }

    pub fn upload(
        &mut self,
        host: &dyn Host,
        s: &Session,
        req: &Request,
        edit: Option<Save>,
    ) -> ResultValue {
        let q = &req.query;
        let p = path(q.get("path").ok_or(INVALID_FILE)?)?;
        let size = |v: &String| {
            v.parse::<u64>()
                .ok()
                .filter(|n| *n <= MAX_SAFE_INTEGER)
                .ok_or(INVALID_FILE)
        };
        let declared = req.headers.get("content-length").map(size).transpose()?;
        let requested = q.get("size").map(size).transpose()?;
        let parallel = req.method == "POST";
        let parts = if parallel {
            let total = requested.ok_or(INVALID_FILE)?;
            let part = match q.get("partSize").map(size).transpose()? {
                None => total.max(1),
                Some(n @ 65_536..=MAX_UPLOAD_PART) => n,
                _ => return Err(INVALID_FILE),
            };
            if q.get("conflict").is_none_or(|v| v != "prompt")
                || declared.is_some_and(|n| n != if total <= part { total } else { 0 })
            {
                return Err(INVALID_FILE);
            }
            Some((total, part))
        } else if edit.is_none() {
            let total = requested.or(declared).ok_or(INVALID_FILE)?;
            Some((total, total.max(1)))
        } else {
            None
        };
        if !parallel && declared.is_some() && requested.is_some() && declared != requested {
            return Err(SIZE_MISMATCH);
        }
        let total = requested.or(declared);
        if edit.is_none()
            && q.keys().any(|k| {
                if parallel && k == "partSize" {
                    return false;
                }
                !matches!(
                    k.as_str(),
                    "path" | "size" | "overwrite" | "conflict" | "taskId" | "batchId"
                )
            })
        {
            return Err(INVALID_FILE);
        }
        let overwrite = edit.is_some()
            || match q.get("overwrite").map(String::as_str) {
                Some("true") => true,
                None | Some("false") => false,
                _ => return Err(INVALID_FILE),
            };
        let prompt = q.get("conflict").is_some_and(|v| v == "prompt");
        if q.contains_key("conflict")
            && (!prompt
                || !q.contains_key("taskId")
                || !q.contains_key("batchId")
                || edit.is_some())
        {
            return Err(INVALID_FILE);
        }
        let mut task = Task::new(host, s, "upload", &[p.into()], parent(p))?;
        if edit.is_none() {
            task.view["totalBytes"] = json!(total);
        }
        for (field, key) in [("taskId", "id"), ("batchId", "batchId")] {
            if let Some(v) = q.get(field) {
                valid_id(v)?;
                task.view[key] = json!(v);
            }
        }
        let destination = s.stage_path(host, parent(p), "upload")?;
        if destination == p {
            return Err(FAILED);
        }
        let id = task.id().to_owned();
        if let Some(prev) = self.tasks.iter().position(|t| t.id() == id) {
            let old = &self.tasks[prev];
            if !prompt
                || !overwrite
                || old.owner != s.owner
                || old.view["state"] != "conflict"
                || ["paths", "batchId", "sessionIds", "totalBytes"]
                    .iter()
                    .any(|k| old.view[*k] != task.view[*k])
            {
                return Err(CONFLICT);
            }
            self.tasks[prev] = task;
        } else {
            self.enqueue(task)?;
        }
        if let Some((total, part)) = parts {
            let upload = uploads::Upload::new(s, destination, p, overwrite, total, part);
            return self.start_upload(host, &id, upload, req);
        }
        let mut save = edit.ok_or(INVALID_FILE)?;
        let mut stage = TextStage {
            path: destination,
            attempted: false,
            bytes: 0,
        };
        let result = stage.upload(host, s, p, req, total, &mut save);
        if stage.attempted && result.is_err() {
            self.cleanup_upload(host, s, stage.path);
        }
        match result {
            Ok(bytes) => {
                if let Some(task) = self.tasks.iter_mut().find(|t| t.id() == id) {
                    task.view["totalBytes"] = json!(bytes);
                    task.progress(bytes, filename(p));
                }
                self.finish(&id, "completed", None);
                self.changed(s);
                Ok(save.response(bytes))
            }
            Err(e) => {
                self.fail_upload(host, &id, &e);
                Err(e)
            }
        }
    }
}

pub fn check_staged(host: &dyn Host, s: &Session, path: &str, expected: u64) -> ResultValue {
    let attrs = s.attrs(host, path)?;
    if attrs["kind"] != "file" || attrs["size"] != expected {
        return Err(SIZE_MISMATCH);
    }
    Ok(attrs)
}

struct TextStage {
    path: String,
    attempted: bool,
    bytes: u64,
}

impl TextStage {
    fn upload(
        &mut self,
        host: &dyn Host,
        s: &Session,
        p: &str,
        req: &Request,
        total: Option<u64>,
        save: &mut Save,
    ) -> Result<u64, Problem> {
        let mut reader = req.reader(host).map_err(|_| INVALID_FILE)?;
        let mut buf = vec![0; 64 * 1024];
        let mut encoded = Vec::new();
        let mut received = 0u64;
        loop {
            if host.request().cancelled() {
                return Err(FAILED);
            }
            let count = reader.read(&mut buf).map_err(|_| SIZE_MISMATCH)?;
            received = received.checked_add(count as u64).ok_or(SIZE_MISMATCH)?;
            if total.is_some_and(|n| received > n || count == 0 && received != n) {
                return Err(SIZE_MISMATCH);
            }
            save.encode(&buf[..count], self.bytes, &mut encoded)?;
            let bytes = encoded.as_slice();
            // A codec may buffer an incomplete character without producing
            // output. Only EOF of an empty file requires an empty create.
            if bytes.is_empty() && self.bytes == 0 && count == 0 {
                self.write(host, s, &[])?;
            }
            for chunk in bytes.chunks(CHUNK as usize) {
                self.write(host, s, chunk)?;
            }
            if count == 0 {
                break;
            }
        }
        let staged = check_staged(host, s, &self.path, self.bytes)?;
        save.verify(host, s, p, &self.path, &staged)?;
        if host.request().cancelled() {
            return Err(FAILED);
        }
        s.rename(host, &self.path, p, true)?;
        Ok(self.bytes)
    }

    fn write(&mut self, host: &dyn Host, s: &Session, data: &[u8]) -> Result<(), Problem> {
        if host.request().cancelled() {
            return Err(FAILED);
        }
        let next = self
            .bytes
            .checked_add(data.len() as u64)
            .ok_or(SIZE_MISMATCH)?;
        // SSH registers a successful exclusive create before writing the first byte.
        let write = s.write(host, &self.path, self.bytes, data, true);
        self.attempted = self.bytes != 0 || write != Err(EXISTS);
        write?;
        self.bytes = next;
        Ok(())
    }
}

#[test]
fn byte_ranges() {
    assert_eq!(range("bytes=2-99", 8), Some((2, 7)));
    assert_eq!(range("bytes=-3", 8), Some((5, 7)));
    assert_eq!(range("bytes=3-", 8), Some((3, 7)));
    for invalid in [
        "bytes=9-",
        "bytes=5-4",
        "bytes=0-2,3-4",
        "bytes=-0",
        "bytes=-",
    ] {
        assert_eq!(range(invalid, 8), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integration::{open, request, Fixture};
    use sha2::{Digest, Sha256};

    #[test]
    fn large_json_round_trip_and_disconnect() {
        let host = Fixture::default();
        let mut state = State::default();
        let body = json!({"paths":["文件\n".repeat(640_000)]});
        let bytes = serde_json::to_vec(&body).unwrap();
        assert!(bytes.len() > 4 << 20);
        host.chunks
            .borrow_mut()
            .extend(bytes.chunks(CHUNK as usize).map(<[_]>::to_vec));
        let mut req = request("POST", "/payload", Value::Null);
        req.upload = "request".into();
        json_input(&host, &mut req).unwrap();
        assert_eq!(req.body, body);
        let response = state.json_response(&host, reply(200, req.body)).unwrap();
        assert_eq!(response["headers"]["content-type"], "application/json");
        assert!(response.get("body").is_none());
        let mut data = vec![];
        loop {
            let frame = state
                .stream(&host, json!({"id":response["stream"],"event":"read"}))
                .unwrap();
            let chunk = host.output.take();
            assert!(chunk.len() <= CHUNK as usize);
            data.extend(chunk);
            if frame["done"] == true {
                break;
            }
        }
        assert_eq!(data, bytes);
        assert!(state.bodies.values().len() == 0);
        let response = state.json_response(&host, reply(200, body)).unwrap();
        state
            .stream(&host, json!({"id":response["stream"],"event":"close"}))
            .unwrap();
        assert!(state.bodies.values().len() == 0);
    }

    #[test]
    fn stop_joins_a_blocked_producer_before_returning() {
        let (signal, ready) = sync_channel(0);
        let (completed, joined) = sync_channel(1);
        let worker = ChunkStream::spawn(move |send| {
            send.send(Ok((vec![1], false))).unwrap();
            signal.send(()).unwrap();
            let disconnected = send.send(Ok((vec![2], false))).is_err();
            completed.send(disconnected).unwrap();
            Ok(vec![])
        })
        .unwrap();
        ready.recv().unwrap();
        let mut state = State::default();
        let pending = state
            .bodies
            .reserve(&crate::integration::Fixture::default())
            .unwrap();
        state
            .bodies
            .respond(
                pending,
                json!({"status":200}),
                crate::stream::Body::Json(worker),
            )
            .unwrap();
        assert!(state.stop(&Fixture::default()));
        assert!(joined.try_recv().unwrap());
        assert!(state.bodies.values().len() == 0);
    }

    #[test]
    fn saved_edit_hashes_every_chunk_before_rename() {
        let host = Fixture::default();
        let mut state = State::default();
        let session = open(&host, &mut state);
        let length = 16 << 20;
        let old = vec![b'Z'; length];
        let hash = format!("{:x}", Sha256::digest(&old));
        host.files
            .borrow_mut()
            .insert("priv/file".into(), Some(old));
        let mut req = request("PUT", &format!("/sessions/{session}/text"), Value::Null);
        req.query.extend([
            ("path".into(), "/file".into()),
            ("size".into(), length.to_string()),
            ("expectedHash".into(), hash),
            ("encoding".into(), "utf-8".into()),
            ("bom".into(), "false".into()),
            ("maxBytes".into(), length.to_string()),
        ]);
        req.upload = "saved".into();
        host.chunks
            .borrow_mut()
            .extend((0..length / CHUNK as usize).map(|_| vec![b'A'; CHUNK as usize]));
        let saved = state.http(&host, req).unwrap();
        assert_eq!(saved["status"], 200);
        assert_eq!(saved["body"]["size"], length);
        assert_eq!(
            saved["body"]["hash"],
            format!("{:x}", Sha256::digest(vec![b'A'; length]))
        );
        let files = host.files.borrow();
        assert_eq!(files.len(), 1);
        assert_eq!(files["priv/file"].as_deref().unwrap(), vec![b'A'; length]);
    }
}
