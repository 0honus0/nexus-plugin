//! Keep only public metadata snapshots. The host closes each HTTP download
//! on cancellation and enforces its own idle timeout.
use nexus_plugin::http::{Bodies, BodyEvent, Part};
use nexus_plugin::INTERNAL as FAILED;
use nexus_plugin::{Host, Problem};
use serde::Serialize;
use serde_json::{json, Value};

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

static STREAMS: LazyLock<Mutex<Bodies<Stream>>> = LazyLock::new(Default::default);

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
    // The SDK serializes dispatch. Release the registry before the budget RPC.
    let retained = STREAMS
        .lock()
        .map_err(|_| FAILED)?
        .values()
        .map(|s| s.data.len())
        .sum();
    if retained > 0 {
        plan(retained)?;
    }
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    streams.stream(
        host,
        200,
        json!({"content-type":"application/json","cache-control":"no-store"}),
        Stream {
            data: bytes.into_boxed_slice(),
            offset: 0,
            chunk,
        },
    )
}

pub fn event(host: &dyn Host, input: Value) -> Result<Value, Problem> {
    STREAMS
        .lock()
        .map_err(|_| FAILED)?
        .handle(host, input, |s, event| {
            if event == BodyEvent::Close {
                return Ok(Part::new(&[], true));
            }
            let end = (s.offset + s.chunk).min(s.data.len());
            let part = Part::new(&s.data[s.offset..end], end == s.data.len());
            s.offset = end;
            Ok(part)
        })
}

/// Called after dispatch has drained. A busy or poisoned registry cannot
/// certify this library image for reuse by another plugin instance.
pub fn reset() -> bool {
    let mut streams = match STREAMS.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *streams = Bodies::default();
    !STREAMS.is_poisoned()
}

#[test]
fn reset_requires_exclusive_access_and_releases_the_registry() {
    let mut streams = STREAMS.lock().unwrap();
    struct TestHost;
    impl Host for TestHost {
        fn invoke(&self, _: &std::ffi::CStr, _: Value) -> Result<Value, Problem> {
            Ok(json!({"id":"old"}))
        }
    }
    let pending = streams.reserve(&TestHost).unwrap();
    streams
        .respond(
            pending,
            json!({"status":200}),
            Stream {
                data: Box::new([1, 2]),
                offset: 1,
                chunk: 1,
            },
        )
        .unwrap();
    assert!(!reset());
    drop(streams);

    assert!(reset());
    assert!(reset());
    assert_eq!(
        event(&TestHost, json!({"id":"old","event":"read"})),
        Err(FAILED)
    );
    assert_eq!(STREAMS.lock().unwrap().values().len(), 0);

    // Even when a callback panics, the retired library must release its snapshots.
    let _ = std::panic::catch_unwind(|| {
        let mut streams = STREAMS.lock().unwrap();
        let pending = streams.reserve(&TestHost).unwrap();
        streams
            .respond(
                pending,
                json!({"status":200}),
                Stream {
                    data: Box::new([1]),
                    offset: 0,
                    chunk: 1,
                },
            )
            .unwrap();
        panic!("stream callback failed");
    });
    assert!(!reset());
    assert!(STREAMS.is_poisoned());
    STREAMS.clear_poison();
    assert_eq!(STREAMS.lock().unwrap().values().len(), 0);
}
