//! Generate the remote file and HTTP body on demand. Running either size
//! in isolation measures the full plugin stream without a file-sized fixture.
use super::*;
use std::{cell::Cell, ffi::CStr};

struct Source {
    session: Fixture,
    bytes: usize,
    received: Cell<usize>,
    written: Cell<usize>,
}

impl Host for Source {
    fn get(&self, _: &str) -> ResultValue {
        unreachable!()
    }
    fn set(&self, _: &str, _: &Value) -> Result<(), Problem> {
        unreachable!()
    }
    fn uuid(&self) -> Result<String, Problem> {
        self.session.uuid()
    }
    fn invoke(&self, method: &CStr, v: Value) -> ResultValue {
        if method == c"upload.read" {
            let length = (self.bytes * 3 / 2 - self.received.get()).min(CHUNK as usize);
            let offset = self.received.get() % 3;
            let content = "文".repeat((offset + length).div_ceil(3));
            self.received.set(self.received.get() + length);
            return Ok(
                json!({"data":STANDARD.encode(&content.as_bytes()[offset..offset+length]),"done":self.received.get()==self.bytes*3/2}),
            );
        }
        let req = &v["input"];
        let response = match v["method"].as_str() {
            Some("sftp.stat") => {
                let size = if req["path"] == "/file" {
                    self.bytes
                } else {
                    self.written.get()
                };
                json!({"kind":"file","path":req["path"],"size":size,"mode":420})
            }
            Some("sftp.read") => {
                assert_eq!(req["path"], "/file");
                let n = req["length"].as_u64().unwrap() as usize;
                assert!(n <= CHUNK as usize && n.is_multiple_of(2));
                json!({"data":STANDARD.encode(b"\xd6\xd0".repeat(n/2))})
            }
            Some("sftp.write") => {
                let data = STANDARD.decode(req["data"].as_str().unwrap()).unwrap();
                assert_eq!(req["offset"], self.written.get());
                assert!(data.len() <= CHUNK as usize);
                assert_eq!(data, b"\xce\xc4".repeat(data.len() / 2));
                self.written.set(self.written.get() + data.len());
                json!({"written":data.len()})
            }
            Some("sftp.rename") => {
                assert_eq!(req["destination"], "/file");
                assert_eq!(self.written.get(), self.bytes);
                json!({})
            }
            _ => return self.session.invoke(method, v),
        };
        Ok(reply(200, response))
    }
}

fn stream_gb18030(bytes: usize) {
    let h = Source {
        session: Fixture::default(),
        bytes,
        received: Cell::default(),
        written: Cell::default(),
    };
    let mut state = State::default();
    let id = open(&h.session, &mut state);
    let stream = state.http(&h, read_request(&id, "gb18030")).unwrap();
    let mut decoded = 0;
    let original = loop {
        let part = state
            .stream(&h, json!({"event":"read","id":stream["stream"]}))
            .unwrap();
        let data = STANDARD.decode(text(&part["data"]).unwrap()).unwrap();
        assert!(data.len() <= CHUNK as usize);
        let frame: Value = serde_json::from_slice(&data).unwrap();
        if part["done"] == true {
            break frame;
        }
        let text = frame["text"].as_str().unwrap();
        assert!(text.chars().all(|ch| ch == '中'));
        decoded += text.len();
    };
    assert_eq!(decoded, bytes * 3 / 2);
    assert_eq!(original["size"], bytes);
    let mut put = save_request(&id, "gb18030", original["hash"].as_str().unwrap(), &[]);
    put.query.insert("size".into(), decoded.to_string());
    put.query.insert("maxBytes".into(), bytes.to_string());
    put.upload = "stream".into();
    let saved = state.http(&h, put).unwrap();
    assert_eq!(saved["body"]["size"], bytes);
    assert_ne!(saved["body"]["hash"], original["hash"]);
    assert_eq!(h.received.get(), decoded);
    assert_eq!(h.written.get(), bytes);
    assert!(state.stop(&h));
}

#[test]
fn one_mib() {
    stream_gb18030(1 << 20);
}

#[test]
fn sixteen_mib() {
    stream_gb18030(16 << 20);
}
