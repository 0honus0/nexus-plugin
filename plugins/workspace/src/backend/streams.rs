//! HTTP transfers share a budget. A log snapshot clones just the block
//! references. The live log uses copy-on-write only for its unfinished tail.
use crate::{Reply, FAILED};
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::{Host, Problem};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, LazyLock, Mutex, TryLockError};

pub type Blocks = VecDeque<Arc<Vec<u8>>>;

struct Stream {
    chunks: Blocks,
    offset: usize,
    size: usize,
}

static STREAMS: LazyLock<Mutex<HashMap<String, Stream>>> = LazyLock::new(Default::default);

pub fn reply(host: &dyn Host, status: u16, headers: Value, data: Vec<u8>) -> Reply {
    start(host, status, headers, VecDeque::from([Arc::new(data)]), 0)
}

pub fn start(host: &dyn Host, status: u16, headers: Value, chunks: Blocks, offset: usize) -> Reply {
    let size = chunks.iter().map(|block| block.len()).sum::<usize>() - offset;
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    let retained = streams.values().map(|s| s.size).sum::<usize>();
    if streams.len() >= 32 || retained + size > 128 << 20 {
        return Err(Problem(429, "WORKSPACE_TRANSFER_LIMIT"));
    }
    let id = host.uuid().map_err(|_| FAILED)?;
    if id.is_empty() || streams.contains_key(&id) {
        return Err(FAILED);
    }
    streams.insert(
        id.clone(),
        Stream {
            chunks,
            offset,
            size,
        },
    );
    Ok(json!({"status":status,"headers":headers,"stream":id}))
}

pub fn cancel(id: &str) {
    if let Ok(mut streams) = STREAMS.lock() {
        streams.remove(id);
    }
}

pub fn event(input: Value) -> Reply {
    let id = input["id"].as_str().ok_or(FAILED)?;
    let mut streams = STREAMS.lock().map_err(|_| FAILED)?;
    match input["event"].as_str() {
        Some("close") => {
            streams.remove(id);
            Ok(json!({"done":true}))
        }
        Some("read") => {
            let stream = streams
                .get_mut(id)
                .ok_or(Problem(404, "WORKSPACE_TRANSFER_NOT_FOUND"))?;
            let mut data = String::new();
            if let Some(block) = stream.chunks.front() {
                let end = block.len().min(stream.offset + (256 << 10));
                STANDARD.encode_string(&block[stream.offset..end], &mut data);
                if end == block.len() {
                    stream.chunks.pop_front();
                    stream.offset = 0;
                } else {
                    stream.offset = end;
                }
            }
            let done = stream.chunks.is_empty();
            if done {
                streams.remove(id);
            }
            Ok(json!({"done":done,"data":data}))
        }
        _ => Err(Problem(404, "WORKSPACE_TRANSFER_NOT_FOUND")),
    }
}

pub fn reset() -> bool {
    let mut streams = match STREAMS.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(err)) => err.into_inner(),
        Err(TryLockError::WouldBlock) => return false,
    };
    *streams = HashMap::new();
    !STREAMS.is_poisoned()
}
