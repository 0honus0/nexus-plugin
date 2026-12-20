//! Workers only hold an owned pipe and an SFTP session. No SDK callbacks escape.
use super::*;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use tokio::task::JoinHandle;

struct Job {
    end: u64,
    confirmed: Arc<AtomicU64>,
    worker: JoinHandle<FileResult<Value>>,
}

#[derive(Default)]
pub(super) struct Writes(HashMap<String, HashMap<u64, Job>>);

impl Writes {
    pub(super) fn busy(&self, path: &str) -> bool {
        self.0.contains_key(path)
    }
    pub(super) fn start(
        &mut self,
        fs: Arc<channel::Session>,
        req: Request,
        length: u64,
        sha256: bool,
        mut input: AsyncInput,
    ) -> Response {
        let offset = req.offset;
        let end = offset.checked_add(length).ok_or(INVALID)?;
        let path = req.path;
        let pending = self.0.entry(path.clone()).or_default();
        if pending
            .iter()
            .any(|(&start, job)| offset < job.end && start < end)
        {
            return Err(INVALID);
        }
        let confirmed = Arc::new(AtomicU64::new(0));
        let progress = confirmed.clone();
        let worker = tokio::spawn(async move {
            let mut file = fs
                .open_with_flags(path, OpenFlags::WRITE)
                .await
                .map_err(file_error)?;
            let result = async {
                if offset != 0 {
                    file.seek(io::SeekFrom::Start(offset))
                        .await
                        .map_err(read_error)?;
                }
                let mut bytes = Vec::new();
                let mut hash = sha256.then(Sha256::new);
                let mut written = 0u64;
                while input.next(&mut bytes).await.map_err(|_| SIZE_MISMATCH)? {
                    written += bytes.len() as u64;
                    if written > length {
                        return Err(SIZE_MISMATCH);
                    }
                    if let Some(h) = &mut hash {
                        h.update(&bytes);
                    }
                    file.write_all(&bytes).await.map_err(|_| UNKNOWN)?;
                    // russh-sftp drains the oldest acknowledgement before exceeding the
                    // write window. Report only the confirmed prefix. flush() may trigger
                    // a remote fsync, so use close() for the final acknowledgement.
                    progress.store(
                        written.saturating_sub(channel::MAX_UNCONFIRMED),
                        Ordering::Relaxed,
                    );
                }
                if written != length {
                    return Err(SIZE_MISMATCH);
                }
                let mut reply = json!({"written":written});
                if let Some(h) = hash {
                    reply["digest"] = json!(hex::encode(h.finalize()));
                }
                Ok(reply)
            }
            .await;
            file.close().await.map_err(|_| UNKNOWN)?;
            result
        });
        pending.insert(
            offset,
            Job {
                end,
                confirmed,
                worker,
            },
        );
        Ok((202, json!({"pending":true})))
    }
    pub(super) async fn poll(&mut self, path: &str, offset: u64) -> Response {
        let pending = self.0.get_mut(path).ok_or(NOT_FOUND)?;
        let job = pending.get(&offset).ok_or(NOT_FOUND)?;
        if !job.worker.is_finished() {
            return Ok((
                202,
                json!({"pending":true,"written":job.confirmed.load(Ordering::Relaxed)}),
            ));
        }
        let job = pending.remove(&offset).ok_or(NOT_FOUND)?;
        if pending.is_empty() {
            self.0.remove(path);
        }
        Ok((200, job.worker.await.map_err(|_| UNKNOWN)??))
    }

    pub(super) async fn cancel(&mut self, path: &str, offset: u64) {
        if let Some(jobs) = self.0.get_mut(path) {
            if let Some(job) = jobs.remove(&offset) {
                job.worker.abort();
                let _ = job.worker.await;
            }
            if jobs.is_empty() {
                self.0.remove(path);
            }
        }
    }

    pub(super) async fn close(&mut self, path: &str) {
        if let Some(jobs) = self.0.remove(path) {
            for job in jobs.values() {
                job.worker.abort();
            }
            for job in jobs.into_values() {
                let _ = job.worker.await;
            }
        }
    }

    pub(super) async fn stop(&mut self) {
        while let Some(path) = self.0.keys().next().cloned() {
            self.close(&path).await;
        }
    }
}
