mod plan;

use nexus_plugin::{export_plugin, Host, Problem, NOT_FOUND};
use serde_json::Value;

export_plugin!("@nexus-terminal/document", &["rpc.handle"], dispatch);

fn dispatch(_: &dyn Host, event: &str, request: Value) -> Result<Value, Problem> {
    if event != "rpc.handle" {
        return Err(NOT_FOUND);
    }
    plan::reply(request)
}
