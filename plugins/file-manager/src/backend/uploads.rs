//! One task owns one private staging file. HTTP requests are independent.
//! Only a successful SFTP acknowledgement contributes to the published size.
use super::*;
use crate::{remote::Session, runtime::State, stream::check_staged, transfer::UPLOAD_INTERRUPTED};
use nexus_plugin::Input;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;

const IDLE_MS: u64 = 300_000;
pub(super) struct Upload {
    session: Session,
    stage: String,
    target: String,
    overwrite: bool,
    size: u64,
    part_size: u64,
    received: u64,
    expires: u64,
    completed: HashMap<u64, String>,
}

pub(super) struct Write {
    task: String,
    offset: u64,
    length: u64,
    confirmed: u64,
}

impl Upload {
    pub fn new(
        session: &Session,
        stage: String,
        target: &str,
        overwrite: bool,
        size: u64,
        part_size: u64,
    ) -> Self {
        Self {
            session: session.clone(),
            stage,
            target: target.into(),
            overwrite,
            size,
            part_size,
            received: 0,
            expires: now() + IDLE_MS,
            completed: HashMap::new(),
        }
    }

    fn multipart(&self) -> bool {
        self.size > self.part_size
    }
    fn publish(&self, host: &dyn Host) -> ResultValue {
        check_staged(host, &self.session, &self.stage, self.size)?;
        if host.request().cancelled() {
            return Err(UPLOAD_INTERRUPTED);
        }
        self.session
            .rename(host, &self.stage, &self.target, self.overwrite)?;
        Ok(empty_reply())
    }
}

impl State {
    pub fn start_upload(
        &mut self,
        host: &dyn Host,
        id: &str,
        upload: Upload,
        req: &Request,
    ) -> ResultValue {
        let single = !upload.multipart();
        let result = (|| {
            if !upload.overwrite && upload.session.optional(host, &upload.target)?.is_some() {
                return Err(EXISTS);
            }
            if !single || upload.size == 0 {
                req.bytes(host, 0).map_err(|_| SIZE_MISMATCH)?;
            }
            if let Err(e) = upload.session.write(host, &upload.stage, 0, &[], true) {
                if e != EXISTS {
                    self.cleanup_upload(host, &upload.session, upload.stage.clone());
                }
                return Err(if e == EXISTS { FAILED } else { e });
            }
            Ok(())
        })();
        if let Err(e) = result {
            if e == EXISTS {
                self.finish(id, "conflict", Some(&e));
            } else {
                self.fail_upload(host, id, &e);
            }
            return Err(e);
        }
        let size = upload.size;
        let session = upload.session.clone();
        self.uploads.insert(id.into(), upload);
        if size == 0 {
            return self.complete_upload(host, &session, id);
        }
        // The stage is open, even before the first SFTP write is acknowledged.
        self.upload_progress(id);
        if single {
            let result = self.upload_part(host, &session, id, "0", req);
            if let Err(e) = result {
                if self.uploads.contains_key(id) {
                    return self.upload_failure(host, id, e);
                }
                return Err(e);
            }
            return result;
        }
        Ok(empty_reply())
    }

    fn owned_upload(&self, s: &Session, id: &str) -> Result<&Upload, Problem> {
        self.uploads
            .get(id)
            .filter(|u| u.session.id == s.id && u.session.owner == s.owner)
            .ok_or(MISSING)
    }

    // A lost initialization or publication reply may also mean a conflict.
    // Only discard a live multipart stage belonging to this file session.
    pub fn abort_multipart(
        &mut self,
        host: &dyn Host,
        s: &Session,
        id: &str,
        reason: Option<&str>,
    ) -> ResultValue {
        if self.owned_upload(s, id).is_ok_and(Upload::multipart) {
            // This endpoint cleans up a failed request. User cancellation uses /transfers/cancel.
            // The client may report a transport failure, never arbitrary server messages.
            let issue = match reason {
                Some("WORKSPACE_UPLOAD_TOO_LARGE") => Problem(413, "WORKSPACE_UPLOAD_TOO_LARGE"),
                Some("WORKSPACE_UPLOAD_TIMEOUT") => Problem(504, "WORKSPACE_UPLOAD_TIMEOUT"),
                Some("WORKSPACE_UPLOAD_HTTP_FAILED") => {
                    Problem(502, "WORKSPACE_UPLOAD_HTTP_FAILED")
                }
                _ => UPLOAD_INTERRUPTED,
            };
            self.discard_upload(host, id);
            self.finish(id, "failed", Some(&issue));
        }
        Ok(empty_reply())
    }

    pub fn upload_part(
        &mut self,
        host: &dyn Host,
        s: &Session,
        id: &str,
        index: &str,
        req: &Request,
    ) -> ResultValue {
        let upload = self.owned_upload(s, id)?;
        let offset = index
            .parse::<u64>()
            .ok()
            .and_then(|i| i.checked_mul(upload.part_size))
            .filter(|&start| start < upload.size)
            .ok_or(INVALID_FILE)?;
        let length = (upload.size - offset).min(upload.part_size);
        if let Some(old) = upload.completed.get(&offset) {
            let mut hash = Sha256::new();
            let count = std::io::copy(&mut req.reader(host)?.take(length + 1), &mut hash)
                .map_err(|_| SIZE_MISMATCH)?;
            if count != length {
                return Err(SIZE_MISMATCH);
            }
            return if old == &format!("{:x}", hash.finalize()) {
                Ok(empty_reply())
            } else {
                Err(CONFLICT)
            };
        }
        if self
            .writes
            .values()
            .any(|w| w.task == id && w.offset == offset)
        {
            return Err(CONFLICT);
        }

        let result = s.stream(
            host,
            "file.stage.write",
            json!({"path":upload.stage,"offset":offset,"length":length,"sha256":upload.multipart()}),
            Input::Request(req),
            false,
        );
        match result {
            Ok((v, _))
                if v["kind"] == "pending"
                    && v["operationId"]
                        .as_str()
                        .is_some_and(|s| valid_id(s).is_ok() && !self.writes.contains_key(s)) =>
            {
                let ticket = text(&v["operationId"])?.to_owned();
                self.writes.insert(
                    ticket.clone(),
                    Write {
                        task: id.into(),
                        offset,
                        length,
                        confirmed: 0,
                    },
                );
                Ok(json!({"wait":ticket}))
            }
            Ok(_) => self.upload_failure(host, id, FAILED),
            Err(e) => self.upload_failure(host, id, e),
        }
    }

    pub fn resume_upload(&mut self, host: &dyn Host, input: Value) -> ResultValue {
        let ticket = text(&input["id"])?;
        let cancel = input["cancel"] == true;
        let Some(write) = self.writes.get_mut(ticket) else {
            return if cancel { Ok(json!({})) } else { Err(MISSING) };
        };
        let id = write.task.clone();
        if cancel {
            self.discard_upload(host, &id);
            self.finish(&id, "failed", Some(&UPLOAD_INTERRUPTED));
            return Ok(json!({}));
        }
        let upload = self.uploads.get_mut(&id).ok_or(MISSING)?;
        let result = upload
            .session
            .call(host, "operation.poll", json!({"operationId":ticket}));
        let digest = match result {
            Ok(v) if v["kind"] == "pending" && v["operationId"] == ticket => {
                upload.expires = now() + IDLE_MS;
                let progress = v["written"].as_u64().unwrap_or(0);
                if progress > write.length {
                    return self.upload_failure(host, &id, SIZE_MISMATCH);
                }
                if progress > write.confirmed {
                    write.confirmed = progress;
                    self.upload_progress(&id);
                }
                return Ok(json!({"wait":ticket}));
            }
            Ok(v) if v["written"] == write.length && !upload.multipart() => None,
            Ok(v) if v["written"] == write.length => match remote::digest(&v["digest"]) {
                Some(digest) => Some(digest.to_owned()),
                None => return self.upload_failure(host, &id, FAILED),
            },
            Ok(_) => return self.upload_failure(host, &id, SIZE_MISMATCH),
            Err(e) => return self.upload_failure(host, &id, e),
        };
        let write = self.writes.remove(ticket).ok_or(FAILED)?;
        if let Some(digest) = digest {
            upload.completed.insert(write.offset, digest);
        }
        upload.received += write.length;
        upload.expires = now() + IDLE_MS;
        let single = !upload.multipart();
        let session = upload.session.clone();
        self.upload_progress(&id);
        if single {
            return self.complete_upload(host, &session, &id);
        }
        Ok(empty_reply())
    }

    fn upload_progress(&mut self, id: &str) {
        let upload = &self.uploads[id];
        let confirmed = self
            .writes
            .values()
            .filter(|w| w.task == id)
            .map(|w| w.confirmed)
            .sum::<u64>();
        if let Some(task) = self.tasks.iter_mut().find(|t| t.id() == id) {
            task.progress(upload.received + confirmed, filename(&upload.target));
        }
        self.notify(id);
    }

    pub fn complete_upload(&mut self, host: &dyn Host, s: &Session, id: &str) -> ResultValue {
        let upload = self.owned_upload(s, id)?;
        if upload.received != upload.size
            || upload.multipart()
                && upload.completed.len() as u64 != upload.size.div_ceil(upload.part_size)
        {
            return Err(SIZE_MISMATCH);
        }
        match upload.publish(host) {
            Ok(reply) => {
                self.uploads.remove(id);
                self.finish(id, "completed", None);
                self.changed(s);
                Ok(reply)
            }
            Err(e) if e == EXISTS && !upload.overwrite => {
                self.discard_upload(host, id);
                self.finish(id, "conflict", Some(&e));
                Err(e)
            }
            Err(e) => self.upload_failure(host, id, e),
        }
    }

    pub fn discard_upload(&mut self, host: &dyn Host, id: &str) {
        if let Some(upload) = self.uploads.remove(id) {
            self.writes.retain(|_, w| w.task != id);
            self.cleanup_upload(host, &upload.session, upload.stage);
        }
    }

    fn upload_failure(&mut self, host: &dyn Host, id: &str, e: Problem) -> ResultValue {
        self.discard_upload(host, id);
        self.fail_upload(host, id, &e);
        Err(e)
    }

    pub fn expire_uploads(&mut self, host: &dyn Host, time: u64) {
        let expired: Vec<_> = self
            .uploads
            .iter()
            .filter(|(_, u)| u.expires <= time)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            self.discard_upload(host, &id);
            self.finish(&id, "failed", Some(&UPLOAD_INTERRUPTED));
        }
    }
}
