//! Only descriptors and lengths cross RPC. Private data and secret mutations
//! stay in the caller's storage namespace and atomic commit.
use nexus_plugin::{Problem, INVALID, NOT_FOUND};
use serde::Deserialize;
use serde_json::{json, Value};

const BLOCK: usize = 512 << 10;
const INLINE: usize = 1 << 20;
const STREAM_CHUNK: usize = 256 << 10;
const MAX_RETAINED: usize = 96 << 20;

#[derive(Deserialize)]
#[serde(
    tag = "method",
    content = "input",
    rename_all = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Read { slot: bool, size: usize },
    Stage { slot: bool, size: usize },
    List { size: usize, retained: usize },
}

pub fn reply(request: Value) -> Result<Value, Problem> {
    let method = request["method"].as_str().ok_or(INVALID)?;
    if !matches!(method, "read" | "stage" | "list") {
        return Err(NOT_FOUND);
    }
    let body = match serde_json::from_value(request).map_err(|_| INVALID)? {
        Request::Read { slot, size } => blocks(slot, size),
        Request::Stage { slot, size } => blocks(!slot, size),
        Request::List { size, retained } => {
            if size <= INLINE {
                json!({"chunk":0})
            } else if retained > 0 && retained.saturating_add(size) > MAX_RETAINED {
                return Ok(json!({"status":429}));
            } else {
                json!({"chunk":STREAM_CHUNK})
            }
        }
    };
    Ok(json!({"status":200,"body":body}))
}

fn blocks(slot: bool, size: usize) -> Value {
    json!({"slot":slot,"block":BLOCK,"count":size.div_ceil(BLOCK)})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn plans_switch_slots_and_bound_response_sizes() {
        for slot in [false, true] {
            for (size, count) in [(0, 0), (1, 1), (BLOCK, 1), (BLOCK + 1, 2)] {
                for (method, target) in [("read", slot), ("stage", !slot)] {
                    let result =
                        reply(json!({"method":method,"input":{"size":size,"slot":slot}})).unwrap();
                    assert_eq!(
                        result["body"],
                        json!({"slot":target,"block":BLOCK,"count":count})
                    );
                }
            }
        }
        assert_eq!(
            reply(json!({"method":"read","input":{"size":1,"slot":true,"secret":"unexpected"}})),
            Err(INVALID)
        );
    }
    #[test]
    fn only_concurrent_snapshots_share_the_budget() {
        let list = |size: usize, retained: usize| {
            reply(json!({"method":"list","input":{"size":size,"retained":retained}})).unwrap()
        };
        assert_eq!(list(INLINE, MAX_RETAINED)["body"]["chunk"], 0);
        assert_eq!(list(MAX_RETAINED + 1, 0)["body"]["chunk"], STREAM_CHUNK);
        assert_eq!(list(INLINE + 1, MAX_RETAINED - INLINE - 1)["status"], 200);
        assert_eq!(list(INLINE + 1, MAX_RETAINED - INLINE)["status"], 429);
        assert_eq!(list(usize::MAX, 1)["status"], 429);
    }
}
