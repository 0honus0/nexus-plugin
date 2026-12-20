use super::*;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::CStr,
};

const NAME: &str = "catalog";

#[derive(Default)]
struct Storage {
    rows: RefCell<HashMap<String, Value>>,
    fail_read: Cell<Option<&'static str>>,
    fail_write: Cell<Option<&'static str>>,
    fail_delete: Cell<Option<&'static str>>,
    lose_delete_reply: Cell<bool>,
    lose_index_reply: Cell<bool>,
    deletes: RefCell<Vec<String>>,
}

impl Storage {
    fn get(&self, key: &str) -> Result<Value, Problem> {
        if self.fail_read.get() == Some(key) {
            return Err(FAILED);
        }
        Ok(self.rows.borrow().get(key).cloned().unwrap_or_default())
    }

    fn set(&self, key: &str, value: &Value) -> Result<(), Problem> {
        if self.fail_write.get() == Some(key) {
            return Err(FAILED);
        }
        self.rows.borrow_mut().insert(key.to_owned(), value.clone());
        if key == NAME && self.lose_index_reply.get() {
            return Err(FAILED);
        }
        Ok(())
    }
}

impl Host for Storage {
    fn invoke(&self, method: &CStr, input: Value) -> Result<Value, Problem> {
        if method == c"plugin.call" && input["pluginId"] == "@nexus-terminal/document" {
            return test_rpc(input);
        }
        if method == c"storage.get" {
            return Ok(json!({"value": self.get(input["key"].as_str().unwrap())?}));
        }
        if method == c"storage.set" {
            self.set(input["key"].as_str().unwrap(), &input["value"])?;
            return Ok(json!({}));
        }
        assert_eq!(method, c"storage.delete");
        let key = input["key"].as_str().unwrap();
        self.deletes.borrow_mut().push(key.to_owned());
        let fail = self.fail_delete.get() == Some(key);
        if !fail || self.lose_delete_reply.get() {
            self.rows.borrow_mut().remove(key);
        }
        if fail {
            return Err(FAILED);
        }
        Ok(json!({}))
    }
}

fn four_blocks() -> String {
    "a".repeat(3 * (512 << 10))
}

impl Storage {
    fn current(&self, expected: &str) -> Document {
        let (value, doc) = Document::load::<String>(self, NAME).unwrap();
        assert_eq!(value, expected);
        assert_eq!(self.get(NAME).unwrap(), json!({"document":doc}));
        doc
    }

    fn short_writes(&self, initial: &str) {
        let mut doc = self.current(initial);
        for text in ["new", "another", "last"] {
            doc = doc.write(self, NAME, &text).unwrap();
            assert!(self.current(text) == doc);
            // Only the index and the active block should remain, on either slot.
            assert_eq!(self.rows.borrow().len(), 2);
        }
    }

    fn leave_inactive_generation(&self) -> Document {
        let old = Document::default()
            .write(self, NAME, &four_blocks())
            .unwrap();
        self.fail_delete.set(Some("catalog.true.3"));
        let committed = old.write(self, NAME, &"current").unwrap();
        self.fail_delete.set(None);
        assert_eq!(self.rows.borrow().len(), 6);
        self.deletes.borrow_mut().clear();
        committed
    }
}

#[test]
fn interrupted_retirement_preserves_committed_index_and_reclaims_prefix() {
    for lost_reply in [false, true] {
        let host = Storage::default();
        let old = Document::default()
            .write(&host, NAME, &four_blocks())
            .unwrap();
        host.fail_delete.set(Some("catalog.true.1"));
        host.lose_delete_reply.set(lost_reply);
        let committed = old.write(&host, NAME, &"current").unwrap();
        assert!(host.current("current") == committed);
        assert_eq!(
            *host.deletes.borrow(),
            ["catalog.true.3", "catalog.true.2", "catalog.true.1"]
        );
        assert!(host.get("catalog.true.0").unwrap().is_string());
        assert_eq!(host.get("catalog.true.1").unwrap().is_null(), lost_reply);
        host.fail_delete.set(None);
        host.short_writes("current");
    }
}

#[test]
fn inactive_tail_read_or_delete_error_aborts_before_publication() {
    let host = Storage::default();
    let doc = host.leave_inactive_generation();
    host.fail_read.set(Some("catalog.true.3"));
    assert!(doc.write(&host, NAME, &"short").is_err());
    assert!(host.deletes.borrow().is_empty());
    assert!(host.current("current") == doc);
    host.fail_read.set(None);
    host.fail_delete.set(Some("catalog.true.2"));
    assert!(doc.write(&host, NAME, &"short").is_err());
    assert_eq!(*host.deletes.borrow(), ["catalog.true.3", "catalog.true.2"]);
    assert!(host.current("current") == doc);
    host.fail_delete.set(None);
    host.short_writes("current");
}

#[test]
fn failed_overwrite_does_not_strand_untouched_blocks() {
    let host = Storage::default();
    let doc = host.leave_inactive_generation();
    host.fail_write.set(Some("catalog.true.1"));
    host.fail_delete.set(Some("catalog.true.2"));
    assert!(doc.write(&host, NAME, &four_blocks()).is_err());
    assert_eq!(*host.deletes.borrow(), ["catalog.true.3", "catalog.true.2"]);
    host.fail_write.set(None);
    host.fail_delete.set(None);
    host.short_writes("current");
}

#[test]
fn interrupted_rollback_of_rejected_index_is_retried_on_reuse() {
    let host = Storage::default();
    let doc = Document::default().write(&host, NAME, &"current").unwrap();
    host.fail_write.set(Some(NAME));
    host.fail_delete.set(Some("catalog.false.2"));
    assert!(doc.write(&host, NAME, &four_blocks()).is_err());
    assert_eq!(
        *host.deletes.borrow(),
        ["catalog.false.3", "catalog.false.2"]
    );
    host.fail_write.set(None);
    host.fail_delete.set(None);
    host.short_writes("current");
}

#[test]
fn failed_index_reclaims_every_unpublished_block() {
    let f = Storage::default();
    let large = "a".repeat(1200 * 1024);
    f.fail_write.set(Some(NAME));
    assert!(Document::default().write(&f, NAME, &large).is_err());
    assert!(f.rows.borrow().is_empty());
    f.fail_write.set(None);
    let old = Document::default().write(&f, NAME, &"old").unwrap();
    f.fail_write.set(Some(NAME));
    assert!(old.write(&f, NAME, &large).is_err());
    assert_eq!(f.rows.borrow().len(), 2);
    assert_eq!(Document::load::<String>(&f, NAME).unwrap().0, "old");
    f.fail_write.set(None);
    old.write(&f, NAME, &"new").unwrap();
    assert_eq!(f.rows.borrow().len(), 2);
}

#[test]
fn ambiguous_index_keeps_both_slots_until_a_confirmed_rewrite() {
    for lost_success in [false, true] {
        let f = Storage::default();
        let old = Document::default().write(&f, NAME, &"old").unwrap();
        f.fail_write.set((!lost_success).then_some(NAME));
        f.lose_index_reply.set(lost_success);
        f.fail_read.set(Some(NAME));
        let large = "x".repeat(1200 * 1024);
        assert!(old.write(&f, NAME, &large).is_err());
        assert!(f.get("catalog.true.0").unwrap().is_string());
        assert!(f.get("catalog.false.2").unwrap().is_string());
        f.fail_write.set(None);
        f.lose_index_reply.set(false);
        f.fail_read.set(None);
        let (current, doc) = Document::load::<String>(&f, NAME).unwrap();
        assert_eq!(current, if lost_success { large.as_str() } else { "old" });
        doc.write(&f, NAME, &"next").unwrap();
        assert_eq!(f.rows.borrow().len(), 2);
        assert_eq!(Document::load::<String>(&f, NAME).unwrap().0, "next");
    }
}

#[test]
fn invalid_index_or_corrupt_active_block_never_initializes_a_new_document() {
    let f = Storage::default();
    let doc = Document::default().write(&f, NAME, &"old").unwrap();
    f.set(NAME, &json!({"document":doc,"extra":true})).unwrap();
    assert!(Document::load::<String>(&f, NAME).is_err());
    f.set(NAME, &json!({"document":doc})).unwrap();
    f.set(&doc.key(NAME, 0), &json!("----")).unwrap();
    assert!(Document::load::<String>(&f, NAME).is_err());
    f.set(NAME, &json!({"document":{"slot":true,"size":usize::MAX}}))
        .unwrap();
    assert!(Document::load::<String>(&f, NAME).is_err());
}
