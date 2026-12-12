//! The remote tools plugin owns execution. Collect the manifest in bounded
//! messages, then poll without blocking other file-manager calls.
use super::*;
use crate::{remote::Session, transfer::Task};
use std::collections::VecDeque;

pub struct ArchiveJob {
    pub session: Session,
    options: Value,
    paths: VecDeque<String>,
    id: Option<String>,
    closing: Option<Result<&'static str, Problem>>,
}

impl ArchiveJob {
    pub fn new(
        s: &Session,
        operation: &str,
        input: &Value,
        paths: Vec<String>,
    ) -> Result<Self, Problem> {
        let creating = operation == "compress";
        let mut options = json!({
            "operation":if creating{"create"}else{"extract"},
            "destination":path_value(&input["destination"])?,
            "format":text(&input["format"])?,
            "overwrite":input["overwrite"]==true
        });
        if let Some(value) = input.get("password") {
            if !value.is_string() {
                return Err(INVALID_FILE);
            }
            options["password"] = value.clone();
        }
        let paths = if creating {
            VecDeque::from(paths)
        } else {
            options["archive"] = json!(path_value(&input["archive"])?);
            VecDeque::new()
        };
        Ok(Self {
            session: s.clone(),
            options,
            paths,
            id: None,
            closing: None,
        })
    }

    fn step(&mut self, host: &dyn Host, task: &mut Task) -> Result<bool, Problem> {
        if self.id.is_none() || !self.paths.is_empty() {
            task.view["state"] = json!("preparing");
            let (method, mut args) = match &self.id {
                Some(id) => ("archive.append", json!({"id":id})),
                None => ("archive.start", self.options.take()),
            };
            if !self.paths.is_empty() {
                let mut batch = Vec::new();
                let mut budget = 1usize << 20;
                while let Some(path) = self.paths.front() {
                    let cost = path.len() * 6 + 3;
                    if cost > budget {
                        break;
                    }
                    budget -= cost;
                    batch.push(self.paths.pop_front().unwrap());
                }
                args["paths"] = json!(batch);
            }
            args["more"] = json!(!self.paths.is_empty());
            let result = self
                .session
                .call(host, method, args)
                .map_err(dispatch_error)?;
            let id = text(&result["id"]).map_err(|_| UNKNOWN)?;
            if self.id.as_ref().is_some_and(|expected| expected != id) {
                return Err(UNKNOWN);
            }
            self.id = Some(id.to_owned());
            return Ok(false);
        }
        let result = self
            .session
            .call(host, "archive.poll", json!({"id":self.id}))
            .map_err(dispatch_error)?;
        let done = match result["state"].as_str() {
            Some("running") => false,
            Some("completed") => true,
            _ => return Err(UNKNOWN),
        };
        let file = result["currentFile"]
            .as_str()
            .and_then(|v| path(v).ok())
            .map(filename)
            .unwrap_or("");
        task.progress(result["bytes"].as_u64().unwrap_or(0), file);
        if let Some(total) = result["totalBytes"].as_u64() {
            task.view["totalBytes"] = json!(total)
        }
        if let Some(items) = result["completedItems"].as_u64() {
            task.view["completedItems"] = json!(items);
            if items > task.view["totalItems"].as_u64().unwrap_or_default() {
                task.view["totalItems"] = json!(items);
            }
        }
        Ok(done)
    }

    // Keep the original outcome while SSH drains the command. A close poll
    // may race publication, but must never resume the archive operation.
    pub fn advance(
        &mut self,
        host: &dyn Host,
        task: &mut Task,
        cancel: bool,
    ) -> Result<Option<&'static str>, Problem> {
        let outcome = if let Some(outcome) = self.closing.take() {
            outcome
        } else if cancel {
            Ok("canceled")
        } else {
            match self.step(host, task) {
                Ok(false) => return Ok(None),
                Ok(true) => Ok("completed"),
                Err(issue) => Err(issue),
            }
        };
        let Some(id) = self.id.as_ref() else {
            return outcome.map(Some);
        };
        let reply = self
            .session
            .call(host, "archive.close", json!({"id":id}))
            .map_err(|_| UNKNOWN)?;
        match reply["state"].as_str() {
            Some("pending") => {
                task.view["state"] = json!(if outcome == Ok("canceled") {
                    "canceling"
                } else {
                    "committing"
                });
                task.view["updatedAt"] = json!(now());
                self.closing = Some(outcome);
                Ok(None)
            }
            Some("completed") => Ok(Some("completed")),
            Some("partial" | "closed") => {
                if outcome == Ok("canceled") {
                    let items = reply["completedItems"].as_u64().unwrap_or_default();
                    task.view["completedItems"] = json!(items);
                    task.view["totalItems"] =
                        json!(items.max(task.view["totalItems"].as_u64().unwrap_or_default()));
                }
                outcome.map(Some)
            }
            _ => Err(UNKNOWN),
        }
    }
}

fn dispatch_error(err: Problem) -> Problem {
    if err == INTERNAL || err.1 == "WORKSPACE_SESSION_DISCONNECTED" {
        UNKNOWN
    } else {
        err
    }
}
