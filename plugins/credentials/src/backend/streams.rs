use crate::{
    storage::{Metadata, Vault},
    FAILED,
};
use nexus_plugin::{Host, Problem};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
struct List<'a> {
    items: Vec<&'a Metadata>,
    revision: i64,
}

pub fn list(host: &dyn Host, vault: &Vault) -> Result<Value, Problem> {
    let list = List {
        items: vault
            .items
            .iter()
            .filter(|item| vault.visible(&item.metadata.id))
            .map(|item| &item.metadata)
            .collect(),
        revision: vault.revision,
    };
    nexus_document_client::streams::reply(host, &list).map_err(|e| Problem(e.0, FAILED.1))
}
