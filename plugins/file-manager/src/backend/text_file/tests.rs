use super::*;
use crate::integration::{open, request, Fixture};
use base64::{engine::general_purpose::STANDARD, Engine};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_request(id: &str, encoding: &str) -> Request {
    let mut req = request("GET", &format!("/sessions/{id}/text"), Value::Null);
    req.query.extend([
        ("path".into(), "/file".into()),
        ("encoding".into(), encoding.into()),
        ("maxBytes".into(), (16 << 20).to_string()),
    ]);
    req
}

fn save_request(id: &str, encoding: &str, expected: &str, input: &[u8]) -> Request {
    let mut req = read_request(id, encoding);
    req.method = "PUT".into();
    req.query.extend([
        ("size".into(), input.len().to_string()),
        ("expectedHash".into(), expected.into()),
        ("bom".into(), "false".into()),
    ]);
    req.data = STANDARD.encode(input);
    req
}

fn read_file(h: &Fixture, state: &mut State, req: Request) -> (String, Value) {
    let response = state.http(h, req).unwrap();
    assert_eq!(response["status"], 200);
    assert_eq!(response["headers"]["cache-control"], "no-store");
    let mut input = String::new();
    loop {
        let part = state
            .stream(h, json!({"event":"read","id":response["stream"]}))
            .unwrap();
        let bytes = STANDARD.decode(text(&part["data"]).unwrap()).unwrap();
        assert!(bytes.len() <= CHUNK as usize);
        assert_eq!(bytes.last(), Some(&b'\n'));
        let frame: Value = serde_json::from_slice(&bytes).unwrap();
        if part["done"] == true {
            assert!(state.downloads.is_empty());
            assert!(frame.get("text").is_none());
            return (input, frame);
        }
        input.push_str(frame["text"].as_str().unwrap());
    }
}

#[test]
fn manual_reopen_checks_the_raw_hash_across_split_characters_and_preserves_line_endings() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    let prefix = "a".repeat(BLOCK - 1);
    let raw = [prefix.as_bytes(), b"\xd6\xd0\xce\xc4\r\n\t\n\r"].concat();
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(raw.clone()));
    let (contents, info) = read_file(&h, &mut state, read_request(&id, "gbk"));
    assert_eq!(contents, format!("{prefix}中文\r\n\t\n\r"));
    assert_eq!(
        info,
        json!({"hash":digest(&raw),"size":raw.len(),"encoding":"gbk","bom":false})
    );
    let mut reopen = read_request(&id, "gb18030");
    reopen.query.insert("expectedHash".into(), digest(&raw));
    assert_eq!(read_file(&h, &mut state, reopen).0, contents);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(vec![b'b'; raw.len()]));
    let mut stale = read_request(&id, "gb18030");
    stale.query.insert("expectedHash".into(), digest(&raw));
    let (_, end) = read_file(&h, &mut state, stale);
    assert_eq!(end, json!({"code":CONFLICT.1}));
}

#[test]
fn detection_errors_and_a_late_invalid_suffix_never_end_in_success() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    let mut raw = vec![b'X'; SAMPLE + 17];
    raw.push(0xf0);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(raw.clone()));
    let (prefix, end) = read_file(&h, &mut state, read_request(&id, "auto"));
    assert!(!prefix.is_empty());
    assert_eq!(
        end,
        json!({"code":"WORKSPACE_TEXT_INVALID","hash":digest(&raw),"size":raw.len()})
    );
    let binary = b"\0x";
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(binary.to_vec()));
    let (_, end) = read_file(&h, &mut state, read_request(&id, "auto"));
    assert_eq!(
        end,
        json!({"code":"WORKSPACE_TEXT_BINARY","hash":digest(binary),"size":2})
    );
    let mut manual = read_request(&id, "utf-16be");
    manual.query.insert("expectedHash".into(), digest(binary));
    assert_eq!(read_file(&h, &mut state, manual).0, "x");
}

#[test]
fn split_utf8_upload_counts_encoded_bytes_and_reopens_the_published_hash() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(Vec::new()));
    let input = "中文".as_bytes();
    let expected = b"\xd6\xd0\xce\xc4";
    let mut req = save_request(&id, "gbk", &digest(&[]), input);
    req.query
        .insert("maxBytes".into(), expected.len().to_string());
    req.data.clear();
    req.upload = "chunks".into();
    h.chunks
        .borrow_mut()
        .extend(input.chunks(1).map(<[_]>::to_vec));
    let saved = state.http(&h, req).unwrap();
    assert_eq!(
        saved["body"],
        json!({"encoding":"gbk","bom":false,"hash":digest(expected),"size":4})
    );
    assert_eq!(state.tasks[0].view["bytes"], 4);
    assert_eq!(state.tasks[0].view["totalBytes"], 4);
    assert_eq!(
        h.files.borrow()["priv/file"].as_deref(),
        Some(expected.as_slice())
    );
    let mut req = read_request(&id, "gbk");
    req.query.insert("expectedHash".into(), digest(expected));
    let (contents, info) = read_file(&h, &mut state, req);
    assert_eq!(info, saved["body"]);
    assert_eq!(contents.as_bytes(), input);
}

#[test]
fn empty_text_and_bom_only_files_round_trip() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    for (encoding, bom, raw) in [
        ("utf-8", true, b"\xef\xbb\xbf".as_slice()),
        ("utf-16le", true, b"\xff\xfe".as_slice()),
        ("utf-16be", true, b"\xfe\xff".as_slice()),
        ("utf-8", false, b"".as_slice()),
    ] {
        h.files
            .borrow_mut()
            .insert("priv/file".into(), Some(b"old".to_vec()));
        let mut put = save_request(&id, encoding, &digest(b"old"), &[]);
        put.query.insert("bom".into(), bom.to_string());
        let saved = state.http(&h, put).unwrap();
        assert_eq!(h.files.borrow()["priv/file"].as_deref(), Some(raw));
        let (body, info) = read_file(&h, &mut state, read_request(&id, "auto"));
        assert!(body.is_empty());
        assert_eq!(
            info,
            json!({"encoding":encoding,"bom":bom,"size":raw.len(),"hash":digest(raw)})
        );
        assert_eq!(info, saved["body"]);
    }
}

#[test]
fn conversion_errors_never_replace_the_original_or_leave_a_stage() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(b"old".to_vec()));
    for (suffix, limit, code) in [
        ("😀".as_bytes(), 100, "WORKSPACE_TEXT_UNREPRESENTABLE"),
        (b"\xf0".as_slice(), 100, "WORKSPACE_TEXT_INVALID"),
        (b"abc".as_slice(), 3, "WORKSPACE_PREVIEW_TOO_LARGE"),
    ] {
        let input = [b"abc".as_slice(), suffix].concat();
        let mut req = save_request(&id, "gbk", &digest(b"old"), &input);
        req.query.insert("maxBytes".into(), limit.to_string());
        req.data.clear();
        req.upload = "chunks".into();
        h.chunks
            .borrow_mut()
            .extend([b"abc".to_vec(), suffix.to_vec()]);
        assert_eq!(state.http(&h, req).unwrap_err().1, code);
        assert_eq!(h.files.borrow().len(), 1);
        assert_eq!(
            h.files.borrow()["priv/file"].as_deref(),
            Some(b"old".as_slice())
        );
    }
}

#[test]
fn text_stream_close_and_session_release_drop_pending_decoder_state() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(vec![b'\x01'; SAMPLE * 2]));
    let stream = state.http(&h, read_request(&id, "utf-8")).unwrap();
    let first = state
        .stream(&h, json!({"event":"read","id":stream["stream"]}))
        .unwrap();
    assert_eq!(first["done"], false);
    assert!(
        STANDARD
            .decode(first["data"].as_str().unwrap())
            .unwrap()
            .len()
            <= CHUNK as usize
    );
    state
        .stream(&h, json!({"event":"close","id":stream["stream"]}))
        .unwrap();
    assert!(state.downloads.is_empty());
    state.http(&h, read_request(&id, "utf-8")).unwrap();
    assert!(state.stop(&h));
    assert!(state.downloads.is_empty());
}

#[test]
fn invalid_text_parameters_and_incomplete_uploads_cannot_publish() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(b"old".to_vec()));
    for (key, value) in [
        ("expectedHash", "abc"),
        ("encoding", "auto"),
        ("encoding", "other"),
        ("maxBytes", "0"),
        ("bom", "true"),
    ] {
        let mut req = save_request(&id, "gbk", &digest(b"old"), b"new");
        req.query.insert(key.into(), value.into());
        assert_eq!(state.http(&h, req), Err(INVALID_FILE));
    }
    for length in ["2", "4"] {
        let mut req = save_request(&id, "utf-8", &digest(b"old"), b"new");
        req.query.insert("size".into(), length.into());
        assert_eq!(state.http(&h, req), Err(SIZE_MISMATCH));
    }
    let mut raw = save_request(&id, "utf-8", &digest(b"old"), b"new");
    raw.path = format!("/sessions/{id}/file");
    raw.query.insert("overwrite".into(), "true".into());
    assert_eq!(state.http(&h, raw), Err(INVALID_FILE));
    let mut oversized = read_request(&id, "auto");
    oversized.query.insert("maxBytes".into(), "2".into());
    assert_eq!(state.http(&h, oversized), Err(TOO_LARGE));
    let mut missing = read_request(&id, "utf-8");
    missing.query.insert("path".into(), "/deleted".into());
    missing.query.insert("expectedHash".into(), digest(b"old"));
    assert_eq!(state.http(&h, missing), Err(CONFLICT));
    let mut wrong_owner = read_request(&id, "auto");
    wrong_owner.session = "foreign".into();
    assert_eq!(state.http(&h, wrong_owner), Err(MISSING));
    assert_eq!(h.files.borrow().len(), 1);
    assert_eq!(
        h.files.borrow()["priv/file"].as_deref(),
        Some(b"old".as_slice())
    );
}

#[test]
fn modification_after_probe_discards_the_partial_response() {
    let h = Fixture::default();
    let mut state = State::default();
    let id = open(&h, &mut state);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(b"old".to_vec()));
    let stream = state.http(&h, read_request(&id, "utf-8")).unwrap();
    let next = || json!({"event":"read","id":stream["stream"]});
    assert_eq!(state.stream(&h, next()).unwrap()["done"], false);
    h.files
        .borrow_mut()
        .insert("priv/file".into(), Some(b"newer".to_vec()));
    let end = state.stream(&h, next()).unwrap();
    assert_eq!(end["done"], true);
    let bytes = STANDARD.decode(end["data"].as_str().unwrap()).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"code":CONFLICT.1})
    );
}

mod streaming;
