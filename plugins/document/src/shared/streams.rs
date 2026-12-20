//! Keep only public metadata snapshots. The host closes each HTTP download
//! on cancellation and enforces its own idle timeout.
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::INTERNAL as FAILED;
use nexus_plugin::{Host, Problem};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, TryLockError};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Transfer {
    chunk: usize,
}

struct Stream {
    data: Box<[u8]>,
    offset: usize,
    chunk: usize,
}

static STREAMS: LazyLock<Mutex<HashMap<String, Stream>>> = LazyLock::new(Default::default);

pub fn reply(host: &dyn Host, list: &impl Serialize) -> Result<Value, Problem> {
    let bytes = serde_json::to_vec(list).map_err(|_| FAILED)?;
    let plan = |retained: usize| {
        super::call::<Transfer>(
            host,
            "list",
            json!({"size":bytes.len(),"retained":retained}),
        )
    };
    let Transfer { chunk } = plan(0)?;
    if chunk == 0 && bytes.len() <= 1 << 20 {
        return Ok(json!({"status":200,"body":list}));
    }
    if !(1..=1 << 20).contains(&chunk) {
        return Err(FAILED);
    }
    // The SDK serializes dispatch. Do not hold the registry across host calls.
    let retained = STREAMS
        .lock()
        .map_err(|_| FAILED)?
        .values()
        .map(|s| s.data.len())
        .sum();
    if retained > 0 {
        plan(retained)?;
    }
    let id = host.uuid().map_err(|_| FAILED)?;
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    if id.is_empty() || streams.contains_key(&id) {
        return Err(FAILED);
    }
    streams.insert(
        id.clone(),
        Stream {
            data: bytes.into_boxed_slice(),
            offset: 0,
            chunk,
        },
    );
    Ok(
        json!({"status":200,"headers":{"content-type":"application/json","cache-control":"no-store"},"stream":id}),
    )
}

pub fn event(input: Value) -> Result<Value, Problem> {
    let id = input["id"].as_str().ok_or(FAILED)?;
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    match input["event"].as_str() {
        Some("close") => {
            streams.remove(id);
            Ok(json!({"done":true}))
        }
        Some("read") => {
            let s = streams.get_mut(id).ok_or(FAILED)?;
            let end = (s.offset + s.chunk).min(s.data.len());
            let data = STANDARD.encode(&s.data[s.offset..end]);
            s.offset = end;
            let done = end == s.data.len();
            if done {
                streams.remove(id);
            }
            Ok(json!({"data":data,"done":done}))
        }
        _ => Err(FAILED),
    }
}

/// Called after dispatch has drained. A busy or poisoned registry cannot
/// certify this library image for reuse by another plugin instance.
pub fn reset() -> bool {
    let mut streams = match STREAMS.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *streams = HashMap::new();
    !STREAMS.is_poisoned()
}

#[test]
fn reset_requires_exclusive_access_and_releases_the_registry() {
    let mut streams = STREAMS.lock().unwrap();
    streams.insert(
        "old".into(),
        Stream {
            data: Box::new([1, 2]),
            offset: 1,
            chunk: 1,
        },
    );
    assert!(!reset());
    drop(streams);

    assert!(reset());
    assert!(reset());
    assert_eq!(event(json!({"id":"old","event":"read"})), Err(FAILED));
    assert_eq!(STREAMS.lock().unwrap().capacity(), 0);

    // Even when a callback panics, the retired library must release its snapshots.
    let _ = std::panic::catch_unwind(|| {
        let mut streams = STREAMS.lock().unwrap();
        streams.reserve(16);
        panic!("stream callback failed");
    });
    assert!(!reset());
    assert!(STREAMS.is_poisoned());
    STREAMS.clear_poison();
    assert_eq!(STREAMS.lock().unwrap().capacity(), 0);
}
