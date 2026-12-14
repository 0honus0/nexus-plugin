use crate::storage::{Stored, Vault};
use crate::{valid_id, Object, BAD, FAILED};
use nexus_plugin::{Host, Problem, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const CHANGED: Problem = Problem(409, "CREDENTIALS_CREATE_CHANGED");
const UNSEEN: Problem = Problem(404, "CREDENTIALS_CREATE_UNSEEN");

// A form owns a random UUID. Editing its draft changes a second, independent
// nonce. Neither value is a secret digest or a publicly usable credential id.
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    request_id: String,
    draft_id: String,
    observed_revision: i64,
}

impl Receipt {
    fn parse(fields: Object) -> Result<Self, Problem> {
        let mut value: Self = serde_json::from_value(Value::Object(fields)).map_err(|_| BAD)?;
        if !valid_id(&value.request_id) || !valid_id(&value.draft_id) || value.observed_revision < 0
        {
            return Err(BAD);
        }
        value.request_id.make_ascii_lowercase();
        value.draft_id.make_ascii_lowercase();
        Ok(value)
    }
}

impl Vault {
    pub fn create(self, host: &dyn Host, mut fields: Object) -> Response {
        let input = fields
            .remove("credential")
            .map(|v| match v {
                Value::Object(obj) if !obj.is_empty() => Ok(obj),
                _ => Err(BAD),
            })
            .transpose()?;
        if fields.is_empty() {
            return self.save(host, None, input.ok_or(BAD)?, None);
        }
        let receipt = Receipt::parse(fields)?;
        if let Some(item) = self.items.iter().find(|item| {
            item.receipt
                .as_ref()
                .is_some_and(|r| r.request_id == receipt.request_id)
        }) {
            let m = &item.metadata;
            // Never treat a second secret-bearing write as success. Only the
            // unchanged form's receipt-only query may confirm the original.
            if input.is_some()
                || item.receipt.as_ref() != Some(&receipt)
                || m.updated_at != m.created_at
                || !self.visible(&m.id)
            {
                return Err(CHANGED);
            }
            return Ok((200, json!(m)));
        }
        // Unknown old intents must not recreate an item deleted while the
        // first reply was in flight. Known receipts above remain usable.
        if receipt.observed_revision < self.retired_before.unwrap_or(0)
            || receipt.observed_revision > self.revision
        {
            return Err(CHANGED);
        }
        self.save(host, None, input.ok_or(UNSEEN)?, Some(receipt))
    }

    pub fn retire(&mut self, index: usize) -> Result<(), Problem> {
        let item: Stored = self.items.remove(index);
        if item.receipt.is_some() {
            self.retired_before = Some(self.revision.checked_add(1).ok_or(FAILED)?);
        }
        self.secret = Some(nexus_document::SecretChange {
            id: item.metadata.id,
            value: None,
        });
        Ok(())
    }
}
