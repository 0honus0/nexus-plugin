//! Keep only public metadata snapshots. The host closes each HTTP download
//! on cancellation and enforces its own idle timeout.
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::INTERNAL as FAILED;
use nexus_plugin::{Host, Problem};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, TryLockError};

const INLINE: usize = 1024 * 1024;
const CHUNK: usize = 256 * 1024;
const MAX_RETAINED: usize = 96 * 1024 * 1024;

struct Stream {
    data: Box<[u8]>,
    offset: usize,
}

static STREAMS: LazyLock<Mutex<HashMap<String, Stream>>> = LazyLock::new(Default::default);

fn check_budget(count: usize, retained: usize, incoming: usize) -> Result<(), Problem> {
    // Apply backpressure only to concurrent readers, never to a single list.
    if count != 0 && incoming > MAX_RETAINED.saturating_sub(retained) {
        return Err(Problem(429, FAILED.1));
    }
    Ok(())
}

pub fn reply(host: &dyn Host, list: &impl Serialize) -> Result<Value, Problem> {
    let bytes = serde_json::to_vec(list).map_err(|_| FAILED)?;
    if bytes.len() <= INLINE {
        return Ok(json!({"status":200,"body":list}));
    }
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    let retained: usize = streams.values().map(|s| s.data.len()).sum();
    check_budget(streams.len(), retained, bytes.len())?;
    let id = host.uuid().map_err(|_| FAILED)?;
    if id.is_empty() || streams.contains_key(&id) {
        return Err(FAILED);
    }
    streams.insert(
        id.clone(),
        Stream {
            data: bytes.into_boxed_slice(),
            offset: 0,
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
            let end = (s.offset + CHUNK).min(s.data.len());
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

#[test]
fn enforce_stream_budget_before_allocating_an_id() {
    assert_eq!(check_budget(31, MAX_RETAINED - INLINE, INLINE), Ok(()));
    assert_eq!(check_budget(0, 0, MAX_RETAINED + 1), Ok(()));
    assert_eq!(
        check_budget(1, MAX_RETAINED - INLINE + 1, INLINE),
        Err(Problem(429, FAILED.1))
    );
}
