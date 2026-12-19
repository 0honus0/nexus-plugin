//! A text read becomes valid only at the final JSON line. The browser can
//! discard an incomplete read without replacing its current document.
use super::*;
use crate::{
    codec::{Decoder, Encoder, Error, SAMPLE},
    remote::Session,
    runtime::State,
    stream::{Download, Source, CHUNK},
};
use sha2::{Digest, Sha256};

// Even control characters escaped as six JSON bytes fit one stream callback.
const BLOCK: usize = 32 * 1024;
const TOO_LARGE: Problem = Problem(413, "WORKSPACE_PREVIEW_TOO_LARGE");

fn issue(error: Error) -> Problem {
    match error {
        Error::InvalidEncoding => INVALID_FILE,
        Error::Binary => Problem(400, "WORKSPACE_TEXT_BINARY"),
        Error::InvalidText => Problem(400, "WORKSPACE_TEXT_INVALID"),
        Error::Unrepresentable => Problem(400, "WORKSPACE_TEXT_UNREPRESENTABLE"),
    }
}

fn limit(req: &Request) -> Result<u64, Problem> {
    req.query
        .get("maxBytes")
        .and_then(|v| v.parse().ok())
        .filter(|v| (1..=MAX_SAFE_INTEGER).contains(v))
        .ok_or(INVALID_FILE)
}

fn expected_hash(req: &Request) -> Result<Option<&str>, Problem> {
    req.query
        .get("expectedHash")
        .map(|v| {
            if v.len() != 64
                || !v
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                return Err(INVALID_FILE);
            }
            Ok(v.as_str())
        })
        .transpose()
}

fn metadata(encoding: &str, bom: bool, hash: String, size: u64) -> Value {
    json!({"encoding":encoding,"bom":bom,"hash":hash,"size":size})
}

fn same_file(current: &Value, original: &Value) -> bool {
    ["kind", "size", "modifiedAt", "mode", "uid", "gid"]
        .iter()
        .all(|key| current[*key] == original[*key])
}

fn read_attrs(host: &dyn Host, session: &Session, path: &str, reopening: bool) -> ResultValue {
    match session.file_attrs(host, path) {
        Err(Problem(404, "WORKSPACE_FILE_NOT_FOUND") | Problem(400, "WORKSPACE_NOT_A_FILE"))
            if reopening =>
        {
            Err(CONFLICT)
        }
        other => other,
    }
}

pub struct TextStream {
    path: String,
    expected: Option<String>,
    original: Value,
    size: u64,
    offset: u64,
    hash: Sha256,
    decoder: Result<Decoder, Problem>,
    buffer: Vec<u8>,
    cursor: usize,
}

impl State {
    pub fn read_text(&mut self, host: &dyn Host, s: &Session, req: &Request) -> ResultValue {
        let q = &req.query;
        if q.keys().any(|k| {
            !matches!(
                k.as_str(),
                "path" | "encoding" | "fallback" | "maxBytes" | "expectedHash"
            )
        }) {
            return Err(INVALID_FILE);
        }
        let path = path(q.get("path").ok_or(INVALID_FILE)?)?;
        let choice = q.get("encoding").ok_or(INVALID_FILE)?;
        let expected = expected_hash(req)?;
        let limit = limit(req)?;
        let original = read_attrs(host, s, path, expected.is_some())?;
        let size = original["size"].as_u64().ok_or(FAILED)?;
        if size > limit {
            return Err(TOO_LARGE);
        }
        // Short SFTP reads must not split the probe (including the BOM).
        // Keep the sampled bytes as the first decoder input.
        let sample = size.min(SAMPLE as u64);
        let mut buffer = Vec::with_capacity(sample as usize);
        let mut offset = 0;
        while offset < sample {
            if host.request().cancelled() {
                return Err(FAILED);
            }
            let bytes = s.read(host, path, offset, sample - offset)?;
            offset += bytes.len() as u64;
            buffer.extend_from_slice(&bytes);
        }
        let decoder = Decoder::new(
            &buffer,
            choice,
            q.get("fallback").map(String::as_str),
            offset == size,
        )
        .map_err(issue);
        if matches!(decoder, Err(INVALID_FILE)) {
            return Err(INVALID_FILE);
        }
        let id = host.uuid()?;
        let stream = TextStream {
            path: path.to_owned(),
            expected: expected.map(str::to_owned),
            original,
            size,
            offset: 0,
            hash: Sha256::new(),
            decoder,
            buffer,
            cursor: 0,
        };
        self.downloads.insert(
            id.clone(),
            Download {
                session: s.clone(),
                task: None,
                source: Source::Text(Box::new(stream)),
                bytes: 0,
                expires: now() + 120000,
            },
        );
        Ok(
            json!({"status":200,"headers":{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"},"stream":id}),
        )
    }
}

impl TextStream {
    pub fn next(&mut self, host: &dyn Host, s: &Session) -> Result<(Vec<u8>, bool), Problem> {
        if host.request().cancelled() {
            return Err(FAILED);
        }
        let (frame, done) = match self.step(host, s) {
            Ok(frame) => frame,
            Err(error) => (json!({"code":error.1}), true),
        };
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| FAILED)?;
        bytes.push(b'\n');
        Ok((bytes, done))
    }

    fn step(&mut self, host: &dyn Host, s: &Session) -> Result<(Value, bool), Problem> {
        if self.offset == self.size {
            let current = read_attrs(host, s, &self.path, true)?;
            if !same_file(&current, &self.original) {
                return Err(CONFLICT);
            }
            let hash = std::mem::take(&mut self.hash);
            let digest = format!("{:x}", hash.finalize());
            if self
                .expected
                .as_ref()
                .is_some_and(|expected| expected != &digest)
            {
                return Err(CONFLICT);
            }
            let frame = match &self.decoder {
                Ok(decoder) => metadata(decoder.encoding(), decoder.bom(), digest, self.size),
                Err(error) => json!({"code":error.1,"hash":digest,"size":self.size}),
            };
            return Ok((frame, true));
        }
        if self.cursor == self.buffer.len() {
            self.buffer = s.read(
                host,
                &self.path,
                self.offset,
                CHUNK.min(self.size - self.offset),
            )?;
            self.cursor = 0;
        }
        let end = (self.cursor + BLOCK).min(self.buffer.len());
        let bytes = &self.buffer[self.cursor..end];
        self.cursor = end;
        self.offset += bytes.len() as u64;
        self.hash.update(bytes);
        let mut output = Vec::new();
        if let Ok(decoder) = &mut self.decoder {
            if let Err(error) = decoder.push(bytes, self.offset == self.size, &mut output) {
                // Finish hashing even after detection failed. A manual reopen
                // must still be pinned to the file the user first opened.
                self.decoder = Err(issue(error));
                output.clear();
            }
        }
        let text = String::from_utf8(output).map_err(|_| FAILED)?;
        Ok((json!({"text":text}), false))
    }
}

pub struct Save {
    encoding: String,
    bom: bool,
    encoder: Encoder,
    expected: String,
    limit: u64,
    hash: Sha256,
}

impl Save {
    pub fn parse(req: &Request) -> Result<Self, Problem> {
        let q = &req.query;
        if !q.contains_key("size")
            || q.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "path" | "encoding" | "bom" | "size" | "maxBytes" | "expectedHash"
                )
            })
            || !req.body.is_null()
        {
            return Err(INVALID_FILE);
        }
        let encoding = q.get("encoding").ok_or(INVALID_FILE)?;
        let bom = q
            .get("bom")
            .and_then(|s| s.parse().ok())
            .ok_or(INVALID_FILE)?;
        let expected = expected_hash(req)?.ok_or(INVALID_FILE)?;
        Ok(Self {
            encoding: encoding.clone(),
            bom,
            encoder: Encoder::new(encoding, bom).map_err(issue)?,
            expected: expected.to_owned(),
            limit: limit(req)?,
            hash: Sha256::new(),
        })
    }

    pub fn encode(&mut self, input: &[u8], written: u64, out: &mut Vec<u8>) -> Result<(), Problem> {
        out.clear();
        self.encoder
            .push(input, input.is_empty(), out)
            .map_err(issue)?;
        if written
            .checked_add(out.len() as u64)
            .is_none_or(|n| n > self.limit)
        {
            return Err(TOO_LARGE);
        }
        self.hash.update(out);
        Ok(())
    }

    pub fn response(self, bytes: u64) -> Value {
        reply(
            200,
            metadata(
                &self.encoding,
                self.bom,
                format!("{:x}", self.hash.finalize()),
                bytes,
            ),
        )
    }

    // Check the original raw bytes immediately before publication, after
    // the entire UTF-8 body has been encoded and validated.
    pub fn verify(
        &self,
        host: &dyn Host,
        s: &Session,
        path: &str,
        tmp: &str,
        staged: &Value,
    ) -> Result<(), Problem> {
        let info = s.optional(host, path)?.ok_or(CONFLICT)?;
        let size = info["size"].as_u64().ok_or(CONFLICT)?;
        if info["kind"] != "file" || size > self.limit {
            return Err(CONFLICT);
        }
        if info["uid"] != staged["uid"] || info["gid"] != staged["gid"] {
            s.call(
                host,
                "sftp.chown",
                json!({"path":tmp,"uid":info["uid"],"gid":info["gid"]}),
            )?;
        }
        let mode = info["mode"].as_u64().ok_or(FAILED)? & 0o777;
        s.call(host, "sftp.chmod", json!({"path":tmp,"mode":mode}))?;
        let mut hash = Sha256::new();
        let mut pos = 0;
        while pos < size {
            if host.request().cancelled() {
                return Err(FAILED);
            }
            let bytes = s.read(host, path, pos, CHUNK.min(size - pos))?;
            pos += bytes.len() as u64;
            hash.update(bytes);
        }
        let current = s.optional(host, path)?.ok_or(CONFLICT)?;
        if format!("{:x}", hash.finalize()) != self.expected || !same_file(&current, &info) {
            return Err(CONFLICT);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
