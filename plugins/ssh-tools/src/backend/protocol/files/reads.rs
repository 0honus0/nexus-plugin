use super::*;
use russh_sftp::client::fs::File;

struct Cursor {
    path: String,
    offset: u64,
    file: File,
}

#[derive(Default)]
pub(super) struct Reads(HashMap<String, Cursor>);
impl Reads {
    pub(super) async fn close(&mut self, id: &str) {
        if let Some(cursor) = self.0.remove(id) {
            let _ = cursor.file.close().await;
        }
    }

    pub(super) fn clear(&mut self) {
        self.0.clear();
    }

    pub(super) async fn block(&mut self, fs: &SftpSession, req: &Request) -> FileResult<Vec<u8>> {
        let id = req.cursor.as_deref();
        if id == Some("") {
            return Err(INVALID);
        }
        let mut file = match id.and_then(|key| self.0.remove(key)) {
            Some(cursor) if cursor.path == req.path && cursor.offset == req.offset => cursor.file,
            Some(_) => return Err(INVALID),
            None => {
                let mut file = fs.open(req.path.as_str()).await.map_err(file_error)?;
                if req.offset != 0 {
                    file.seek(io::SeekFrom::Start(req.offset))
                        .await
                        .map_err(read_error)?;
                }
                file
            }
        };
        let n = req.block_size();
        let mut bytes = Vec::with_capacity(n);
        (&mut file)
            .take(n as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(read_error)?;
        if let Some(id) = id.filter(|_| bytes.len() == n) {
            self.0.insert(
                id.into(),
                Cursor {
                    path: req.path.clone(),
                    offset: req.offset + n as u64,
                    file,
                },
            );
        } else {
            file.close().await.map_err(read_error)?;
        }
        Ok(bytes)
    }
}
