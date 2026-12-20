use super::*;
use crate::{
    remote::{Cursor, Session},
    runtime::State,
    stream::{check_staged, disposition, ChunkStream, Chunks, Download, Source, CHUNK},
    transfer::Task,
};
use multipart_ng::server::Multipart;
use std::collections::{HashMap, HashSet};
use std::io::{BufReader, Read, Write};
use zip::{
    write::{SimpleFileOptions, StreamWriter},
    ZipWriter,
};

fn component(c: &str) -> bool {
    !c.is_empty() && !c.contains(['\\', ':', '\0', '/']) && !c.chars().all(|x| x == '.' || x == ' ')
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    path: String,
    kind: String,
    size: Option<u64>,
    #[serde(default)]
    overwrite: bool,
}

impl Manifest {
    fn read(input: impl Read) -> Result<Self, Problem> {
        serde_json::from_reader(BufReader::new(input)).map_err(|_| INVALID_FILE)
    }

    fn validate(&self) -> Result<(), Problem> {
        if self.entries.is_empty() {
            return Err(INVALID_FILE);
        }
        let mut names = HashMap::with_capacity(self.entries.len());
        let mut has_directory = false;
        for item in &self.entries {
            if !path(&item.path)?.split('/').all(component)
                || names
                    .insert(item.path.as_str(), item.kind == "directory")
                    .is_some()
            {
                return Err(INVALID_FILE);
            }
            match item.kind.as_str() {
                "directory" if item.size.is_none() && !item.overwrite => {
                    has_directory = true;
                }
                "file" if item.size.is_some_and(|s| s <= MAX_SAFE_INTEGER) => (),
                _ => return Err(INVALID_FILE),
            }
        }
        if !has_directory
            || self
                .entries
                .iter()
                .any(|i| i.path.contains('/') && names.get(parent(&i.path)) != Some(&true))
        {
            return Err(INVALID_FILE);
        }
        Ok(())
    }
    fn conflicts(&self, host: &dyn Host, s: &Session, dir: &str) -> Result<Vec<String>, Problem> {
        self.validate()?;
        if !dir.starts_with('/')
            || s.resolved(host, dir)? != dir
            || s.attrs(host, dir)?["kind"] != "directory"
        {
            return Err(INVALID_FILE);
        }
        let mut conflicts = vec![];
        let mut dirs: Vec<_> = self
            .entries
            .iter()
            .filter(|e| e.kind == "directory")
            .collect();
        dirs.sort_by_key(|e| e.path.len());
        let mut missing = HashSet::new();
        for e in dirs
            .into_iter()
            .chain(self.entries.iter().filter(|e| e.kind == "file"))
        {
            if missing.contains(parent(&e.path)) {
                if e.kind == "directory" {
                    missing.insert(e.path.as_str());
                }
                continue;
            }
            let target = join(dir, &e.path);
            if let Some(attrs) = s.optional(host, &target)? {
                if attrs["kind"] != e.kind {
                    return Err(EXISTS);
                }
                if e.kind == "file" && !e.overwrite {
                    conflicts.push(e.path.clone());
                }
            } else if e.kind == "directory" {
                missing.insert(e.path.as_str());
            }
        }
        Ok(conflicts)
    }
}

pub fn preview(host: &dyn Host, s: &Session, mut input: Value) -> ResultValue {
    let manifest: Manifest =
        serde_json::from_value(input.get_mut("manifest").ok_or(INVALID_FILE)?.take())
            .map_err(|_| INVALID_FILE)?;
    let dir = path_value(&input["directory"])?;
    Ok(reply(
        200,
        json!({"conflicts":manifest.conflicts(host,s,dir)?}),
    ))
}

fn upload(
    state: &mut State,
    host: &dyn Host,
    s: &Session,
    req: &Request,
    dir: &str,
    task_id: &str,
) -> Result<u64, Problem> {
    let boundary = req
        .headers
        .get("content-type")
        .and_then(|v| {
            v.split(';')
                .find_map(|x| x.trim().strip_prefix("boundary="))
        })
        .map(|v| v.trim_matches('"'))
        .filter(|v| !v.is_empty() && v.len() <= 70)
        .ok_or(INVALID_FILE)?;
    let mut form = Multipart::with_body(req.reader(host).map_err(|_| INVALID_FILE)?, boundary);
    let manifest: Manifest = {
        let part = form
            .read_entry()
            .map_err(|_| INVALID_FILE)?
            .ok_or(INVALID_FILE)?;
        if &*part.headers.name != "manifest" {
            return Err(INVALID_FILE);
        }
        Manifest::read(part.data)?
    };
    if !manifest.conflicts(host, s, dir)?.is_empty() {
        return Err(EXISTS);
    }
    // The upload is registered before its body can be read. Once validated,
    // expose remote roots for the route and count all submitted entries.
    let roots: Vec<_> = manifest
        .entries
        .iter()
        .filter(|e| !e.path.contains('/'))
        .map(|e| join(dir, &e.path))
        .collect();
    let total_bytes = manifest
        .entries
        .iter()
        .try_fold(0u64, |n, e| n.checked_add(e.size.unwrap_or(0)))
        .ok_or(SIZE_MISMATCH)?;
    let task = state
        .tasks
        .iter_mut()
        .find(|t| t.id() == task_id)
        .ok_or(INTERNAL)?;
    task.set_selection(&roots, manifest.entries.len());
    task.view["totalBytes"] = json!(total_bytes);

    let tmp = s.stage_path(host, dir, "upload")?;
    if roots.contains(&tmp) {
        return Err(FAILED);
    }
    if let Err(issue) = s.call(host, "file.mkdir", json!({"path":tmp,"stage":true})) {
        let issue = dispatch_error(issue);
        if issue == UNKNOWN {
            // SSH may have registered the stage before the reply was lost.
            state.cleanup_upload(host, s, tmp);
        }
        return Err(issue);
    }
    let result = (|| {
        let files = || manifest.entries.iter().filter(|e| e.kind == "file");
        let mut buf = vec![0; CHUNK as usize];
        let mut total = 0u64;
        // Validate all part names, lengths and counts in staging before publishing a file.
        for (index, item) in files().enumerate() {
            let mut field = form
                .read_entry()
                .map_err(|_| INVALID_FILE)?
                .ok_or(INVALID_FILE)?;
            if &*field.headers.name != "file" {
                return Err(INVALID_FILE);
            }
            let key = join(&tmp, &index.to_string());
            let mut offset = 0u64;
            loop {
                let n = field.data.read(&mut buf).map_err(|_| SIZE_MISMATCH)?;
                let next = offset.checked_add(n as u64).ok_or(SIZE_MISMATCH)?;
                if next > item.size.ok_or(INVALID_FILE)? {
                    return Err(SIZE_MISMATCH);
                }
                if n > 0 || offset == 0 {
                    s.write(host, &key, offset, &buf[..n], false)?;
                }
                if n == 0 {
                    break;
                }
                offset = next;
            }
            if Some(offset) != item.size {
                return Err(SIZE_MISMATCH);
            }
            check_staged(host, s, &key, offset)?;
            total = total.checked_add(offset).ok_or(SIZE_MISMATCH)?;
        }
        if form.read_entry().map_err(|_| INVALID_FILE)?.is_some() {
            return Err(INVALID_FILE);
        }
        let mut dirs: Vec<_> = manifest
            .entries
            .iter()
            .filter(|i| i.kind == "directory")
            .collect();
        dirs.sort_by_key(|i| i.path.len());
        for item in dirs {
            let target = join(dir, &item.path);
            if s.resolved(host, parent(&target))? != parent(&target) {
                return Err(EXISTS);
            }
            if let Some(attrs) = s.optional(host, &target)? {
                if attrs["kind"] != "directory" {
                    return Err(EXISTS);
                }
            } else {
                s.call(host, "file.mkdir", json!({"path":target}))?;
            }
        }
        for (index, item) in files().enumerate() {
            let target = join(dir, &item.path);
            if s.resolved(host, parent(&target))? != parent(&target) {
                return Err(EXISTS);
            }
            s.rename(
                host,
                &join(&tmp, &index.to_string()),
                &target,
                item.overwrite,
            )?;
        }
        Ok(total)
    })();
    state.cleanup_upload(host, s, tmp);
    result
}

fn selection(paths: Vec<String>) -> Result<Vec<String>, Problem> {
    // Collapsing overlapping selections up front avoids retaining a second
    // copy of every visited ZIP entry just to handle duplicate roots.
    let mut first = HashMap::with_capacity(paths.len());
    for (index, path) in paths.iter().enumerate() {
        if !path.starts_with('/') || !path[1..].split('/').all(component) {
            return Err(INVALID_FILE);
        }
        first.entry(path.as_str()).or_insert(index);
    }
    let mut keep = vec![false; paths.len()];
    for (&path, &index) in &first {
        keep[index] = !path
            .match_indices('/')
            .skip(1)
            .any(|(end, _)| first.contains_key(&path[..end]));
    }
    Ok(paths
        .into_iter()
        .zip(keep)
        .filter_map(|(path, keep)| keep.then_some(path))
        .collect())
}

pub struct Ticket {
    pub session_id: String,
    pub expires: u64,
    paths: Vec<String>,
    name: String,
    root: String,
}

impl State {
    pub fn upload_tree(&mut self, host: &dyn Host, s: &Session, req: &Request) -> ResultValue {
        let dir = path(req.query.get("directory").ok_or(INVALID_FILE)?)?;
        let mut task = Task::new(host, s, "upload", &[], dir)?;
        if let Some(id) = req.query.get("taskId") {
            valid_id(id)?;
            task.view["id"] = json!(id);
        }
        let id = task.id().to_string();
        self.enqueue(task)?;
        let result = upload(self, host, s, req, dir, &id);
        match &result {
            Ok(n) => {
                if let Some(task) = self.tasks.iter_mut().find(|t| t.id() == id) {
                    task.progress(*n, "");
                }
                self.finish(&id, "completed", None);
            }
            Err(e) => self.fail_upload(host, &id, e),
        }
        self.changed(s);
        result.map(|_| empty_reply())
    }

    pub fn ticket(&mut self, host: &dyn Host, s: &Session, body: &Value) -> ResultValue {
        let paths = selection(paths(body)?)?;
        let mut root = parent(paths.first().ok_or(INVALID_FILE)?);
        for p in &paths {
            if s.resolved(host, parent(p))? != parent(p) {
                return Err(INVALID_FILE);
            }
            if !matches!(
                s.attrs(host, p)?["kind"].as_str(),
                Some("directory" | "file")
            ) {
                return Err(INVALID_FILE);
            }
            while root != "/" && !p.starts_with(&format!("{root}/")) {
                root = parent(root);
            }
        }
        let name = if paths.len() == 1 {
            format!("{}.zip", filename(&paths[0]))
        } else {
            "files.zip".to_owned()
        };
        let id = host.uuid()?;
        let root = root.to_owned();
        self.tickets.insert(
            id.clone(),
            Ticket {
                session_id: s.id.clone(),
                expires: now() + 60000,
                paths,
                name: name.clone(),
                root,
            },
        );
        Ok(reply(201, json!({"ticket":id,"name":name})))
    }

    pub fn archive(&mut self, host: &dyn Host, s: &Session, id: &str, head: bool) -> ResultValue {
        let ticket = self
            .tickets
            .get(id)
            .filter(|v| v.session_id == s.id && v.expires > now())
            .ok_or(Problem(404, "WORKSPACE_TRANSFER_NOT_FOUND"))?;
        let headers = json!({"cache-control":"no-store","content-type":"application/zip","content-disposition":disposition(&ticket.name)});
        if head {
            return Ok(json!({"status":200,"headers":headers}));
        }
        let mut task = Task::new(host, s, "download", &ticket.paths, "")?;
        if task.view["paths"]
            .as_array()
            .is_some_and(|paths| paths.len() < ticket.paths.len())
        {
            task.view["paths"] = json!([]);
        }
        task.view["archive"] = json!(true);
        task.view["label"] = json!(ticket.name);
        let task_id = task.id().to_string();
        let pending = self.bodies.reserve(host)?;
        self.enqueue(task)?;
        let ticket = self.tickets.remove(id).unwrap();
        let source = Source::Archive(Box::new(Archive::new(ticket)));
        self.bodies.respond(
            pending,
            json!({"status":200,"headers":headers}),
            crate::stream::Body::Download(Box::new(Download {
                session: s.clone(),
                task: Some(task_id),
                source,
                bytes: 0,
                expires: now() + 120000,
            })),
        )
    }
}

// Keep only one page per active directory, independently of the tree width.
// ZipWriter retains its own index until the central directory is written.
enum Work {
    Entry(String, bool),
    Directory(String, Option<Cursor>),
}

struct File {
    path: String,
    size: u64,
    offset: u64,
    modified: Value,
}

type Writer = ZipWriter<StreamWriter<Chunks>>;

pub struct Archive {
    writer: Option<Writer>,
    footer: Option<ChunkStream>,
    root: String,
    queue: Vec<Work>,
    file: Option<File>,
}

fn output(writer: &Writer) -> Result<&Chunks, Problem> {
    Ok(writer.get_ref().ok_or(FAILED)?.get_ref())
}

fn finish_zip(writer: Writer) -> Result<ChunkStream, Problem> {
    // finish() emits the whole central directory synchronously. Pipe it to
    // the consumer with backpressure, including any remaining payload bytes.
    // If thread creation fails, ZipWriter's automatic drop must discard it.
    output(&writer)?.discard();
    ChunkStream::spawn(move |sender| {
        output(&writer)?.pipe(sender)?;
        let output = writer.finish().map_err(|_| FAILED)?.into_inner();
        Ok(output.finish())
    })
}

impl Drop for Archive {
    fn drop(&mut self) {
        // Cancellation before finish() also triggers ZipWriter's drop.
        if let Some(writer) = &self.writer {
            if let Ok(out) = output(writer) {
                out.discard();
            }
        }
    }
}

impl Archive {
    fn new(t: Ticket) -> Self {
        Self {
            writer: Some(ZipWriter::new_stream(Chunks::default())),
            footer: None,
            root: t.root,
            queue: t
                .paths
                .into_iter()
                .rev()
                .map(|p| Work::Entry(p, true))
                .collect(),
            file: None,
        }
    }

    pub fn close_listings(&self, host: &dyn Host, s: &Session) {
        for work in &self.queue {
            if let Work::Directory(_, Some(cursor)) = work {
                s.close_listing(host, &cursor.id);
            }
        }
    }

    fn list(
        &mut self,
        host: &dyn Host,
        s: &Session,
        dir: String,
        cursor: Option<Cursor>,
    ) -> Result<(), Problem> {
        s.resolved(host, &dir)
            .and_then(|resolved| (resolved == dir).then_some(()).ok_or(INVALID_FILE))
            .inspect_err(|_| {
                if let Some(cursor) = &cursor {
                    s.close_listing(host, &cursor.id);
                }
            })?;
        let (page, next) = s.list_page(host, &dir, cursor)?;
        if next.is_some() {
            self.queue.push(Work::Directory(dir.clone(), next));
        }
        let entries = page["entries"].as_array().ok_or(FAILED)?;
        for entry in entries.iter().rev() {
            let child = text(&entry["name"])?;
            if !component(child) {
                return Err(INVALID_FILE);
            }
            self.queue.push(Work::Entry(join(&dir, child), false));
        }
        Ok(())
    }

    pub fn next(&mut self, host: &dyn Host, s: &Session) -> Result<(Vec<u8>, bool), Problem> {
        // A tree with many small files can need thousands of round trips
        // to fill a chunk. Yield pending bytes so other requests can run.
        let start = std::time::Instant::now();
        while let Some(writer) = &mut self.writer {
            if let Some(chunk) = output(writer)?.pop(start.elapsed().as_millis() >= 12) {
                return Ok((chunk, false));
            }
            if let Some(file) = &mut self.file {
                let bytes = s.read(
                    host,
                    &file.path,
                    file.offset,
                    CHUNK.min(file.size - file.offset),
                )?;
                writer.write_all(&bytes).map_err(|_| FAILED)?;
                file.offset += bytes.len() as u64;
                if file.offset == file.size {
                    let current = s.attrs(host, &file.path)?;
                    if current["kind"] != "file"
                        || current["size"] != file.size
                        || current["modifiedAt"] != file.modified
                    {
                        return Err(SOURCE_CHANGED);
                    }
                    self.file = None;
                }
                continue;
            }
            let (p, selected) = match self.queue.pop() {
                Some(Work::Directory(dir, cursor)) => {
                    self.list(host, s, dir, cursor)?;
                    continue;
                }
                Some(Work::Entry(p, selected)) => (p, selected),
                None => {
                    self.footer = Some(finish_zip(self.writer.take().ok_or(FAILED)?)?);
                    break;
                }
            };
            if s.resolved(host, parent(&p))? != parent(&p) {
                return Err(INVALID_FILE);
            }
            let attrs = s.attrs(host, &p)?;
            let name = p
                .strip_prefix(self.root.trim_end_matches('/'))
                .and_then(|s| s.strip_prefix('/'))
                .ok_or(INVALID_FILE)?;
            if !name.split('/').all(component) {
                return Err(INVALID_FILE);
            }
            let options =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            match attrs["kind"].as_str() {
                Some("directory") => {
                    writer
                        .add_directory(format!("{name}/"), options)
                        .map_err(|_| FAILED)?;
                    self.queue.push(Work::Directory(p, None));
                }
                Some("file") => {
                    let size = attrs["size"].as_u64().ok_or(FAILED)?;
                    writer
                        .start_file(name, options.large_file(size >= u32::MAX as u64))
                        .map_err(|_| FAILED)?;
                    if size > 0 {
                        self.file = Some(File {
                            path: p,
                            size,
                            offset: 0,
                            modified: attrs["modifiedAt"].clone(),
                        });
                    }
                }
                _ if selected => return Err(SOURCE_CHANGED),
                _ => continue,
            }
        }
        self.footer.as_ref().ok_or(FAILED)?.next()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integration::{open, Fixture};
    use std::io::Cursor;
    use zip::ZipArchive;

    #[test]
    fn large_manifest_preserves_parent_checks() {
        let mut data = Vec::new();
        let suffix = "x".repeat(140);
        data.extend_from_slice(br#"{"entries":[{"path":"root","kind":"directory"}"#);
        for i in 0..100_000 {
            write!(
                data,
                r#",{{"path":"root/{i}-{suffix}","kind":"file","size":0}}"#
            )
            .unwrap();
        }
        data.extend_from_slice(b"]}");
        assert!(data.len() > 16 << 20);
        let mut manifest = Manifest::read(Cursor::new(data)).unwrap();
        manifest.validate().unwrap();
        manifest.entries.last_mut().unwrap().path = "other/file".into();
        assert_eq!(manifest.validate(), Err(INVALID_FILE));
        manifest.entries.last_mut().unwrap().path = "root".into();
        assert_eq!(manifest.validate(), Err(INVALID_FILE));
    }

    #[test]
    fn zip64_central_directory_larger_than_sixteen_mib_is_chunked() {
        let mut writer = ZipWriter::new_stream(Chunks::default());
        let mut data = vec![];
        let suffix = "x".repeat(210);
        let count = 65_536;
        for i in 0..count {
            writer
                .add_directory(format!("{i}-{suffix}/"), SimpleFileOptions::default())
                .unwrap();
            if let Some(chunk) = output(&writer).unwrap().pop(false) {
                data.extend(chunk);
            }
        }
        let start = data.len();
        let footer = finish_zip(writer).unwrap();
        loop {
            let (bytes, done) = footer.next().unwrap();
            assert!(bytes.len() <= CHUNK as usize);
            data.extend(bytes);
            if done {
                break;
            }
        }
        assert!(data.len() - start > 16 << 20);
        let zip = ZipArchive::new(Cursor::new(data)).unwrap();
        assert_eq!(zip.len(), count);
    }

    #[test]
    fn archive_walks_every_page_and_collapses_overlapping_roots() {
        let host = Fixture::default();
        host.page_size.set(1);
        let mut state = State::default();
        let id = open(&host, &mut state);
        host.files.borrow_mut().extend([
            ("priv/folder".into(), None),
            ("priv/folder/a".into(), Some(vec![7; CHUNK as usize + 5])),
            ("priv/folder/b".into(), Some(vec![1])),
            ("priv/folder/c".into(), Some(vec![])),
        ]);
        let session = state.sessions[&id].clone();
        let ticket = state
            .ticket(
                &host,
                &session,
                &json!({"paths":["/folder/a","/folder","/folder"]}),
            )
            .unwrap();
        assert_eq!(ticket["body"]["name"], "folder.zip");
        let mut archive = Archive::new(
            state
                .tickets
                .remove(text(&ticket["body"]["ticket"]).unwrap())
                .unwrap(),
        );
        let mut data = vec![];
        loop {
            let (bytes, done) = archive.next(&host, &session).unwrap();
            assert!(bytes.len() <= CHUNK as usize);
            data.extend(bytes);
            if done {
                break;
            }
        }
        let mut zip = ZipArchive::new(Cursor::new(data)).unwrap();
        assert_eq!(zip.len(), 4);
        assert_eq!(zip.by_name("folder/c").unwrap().size(), 0);
        let mut file = vec![];
        zip.by_name("folder/a")
            .unwrap()
            .read_to_end(&mut file)
            .unwrap();
        assert_eq!(file, vec![7; CHUNK as usize + 5]);
        for invalid in [
            "/folder/..",
            "/folder/../x",
            "/folder/a:b",
            "/folder//f",
            "relative",
        ] {
            assert_eq!(
                selection(vec!["/folder".into(), invalid.into()]),
                Err(INVALID_FILE)
            );
        }
    }
}
