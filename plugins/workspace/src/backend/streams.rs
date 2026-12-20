//! HTTP transfers share a budget. A log snapshot clones just the block
//! references. The live log uses copy-on-write only for its unfinished tail.
use crate::{Reply, FAILED};
use nexus_plugin::http::{Bodies, BodyEvent, Part};
use nexus_plugin::{Host, Problem};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Arc, LazyLock, Mutex, TryLockError};

pub type Blocks = VecDeque<Arc<Vec<u8>>>;

struct Stream {
    chunks: Blocks,
    offset: usize,
    size: usize,
}

static STREAMS: LazyLock<Mutex<Bodies<Stream>>> = LazyLock::new(Default::default);

pub fn reply(host: &dyn Host, status: u16, headers: Value, data: Vec<u8>) -> Reply {
    start(host, status, headers, VecDeque::from([Arc::new(data)]), 0)
}

pub fn start(host: &dyn Host, status: u16, headers: Value, chunks: Blocks, offset: usize) -> Reply {
    let size = chunks.iter().map(|block| block.len()).sum::<usize>() - offset;
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    let retained = streams.values().map(|s| s.size).sum::<usize>();
    if streams.values().len() >= 32 || retained + size > 128 << 20 {
        return Err(Problem(429, "WORKSPACE_TRANSFER_LIMIT"));
    }
    streams.stream(
        host,
        status,
        headers,
        Stream {
            chunks,
            offset,
            size,
        },
    )
}
pub fn cancel(response: &Value) {
    if let Ok(mut streams) = STREAMS.lock() {
        streams.cancel(response);
    }
}
pub fn event(host: &dyn Host, input: Value) -> Reply {
    STREAMS
        .lock()
        .map_err(|_| FAILED)?
        .handle(host, input, |stream, event| {
            if event == BodyEvent::Close {
                return Ok(Part::new(&[], true));
            }
            while let Some(block) = stream.chunks.front() {
                let end = block.len().min(stream.offset + (256 << 10));
                let bytes = &block[stream.offset..end];
                let part = (!bytes.is_empty())
                    .then(|| Part::new(bytes, end == block.len() && stream.chunks.len() == 1));
                if end == block.len() {
                    stream.chunks.pop_front();
                    stream.offset = 0;
                } else {
                    stream.offset = end;
                }
                if let Some(part) = part {
                    return Ok(part);
                }
            }
            Ok(Part::new(&[], true))
        })
}

pub fn reset() -> bool {
    let mut streams = match STREAMS.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *streams = Bodies::default();
    !STREAMS.is_poisoned()
}
