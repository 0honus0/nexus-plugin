//! Inspect all staged entries and destination ancestors before publishing.
//! A missing subtree can then be moved with just one remote rename.
use super::*;
use std::collections::{HashSet, VecDeque};

#[derive(Default)]
pub(super) struct Publication {
    pages: VecDeque<(String, usize)>,
    // Continuations always precede child directories.
    pub(super) cursor: Option<String>,
    members: Vec<Member>,
    seen: HashSet<String>,
    move_tree: HashSet<String>,
    pub(super) published: bool,
    checked: usize,
    bytes: u64,
}

#[derive(Default)]
struct Member {
    source: String,
    destination: String,
    directory: bool,
    exists: bool,
    covered: bool,
    size: u64,
}

impl Publication {
    pub(super) fn fully_published(&self, completed: usize) -> bool {
        // A single directory rename also publishes its covered descendants.
        self.members[completed..]
            .iter()
            .all(|m| m.covered || m.directory && m.exists)
    }
}

impl Task {
    fn stat(&self, host: &dyn Context, path: &str) -> Result<Value, Problem> {
        call(host, "sftp.stat", json!({"handle":self.handle,"path":path}))
    }

    pub(super) fn inspect_stage(&mut self, host: &dyn Context) -> Result<(), Problem> {
        if self.stat(host, &self.stage)?["kind"] != "directory" {
            return Err(UNSAFE);
        }
        if self.archive.is_empty() {
            let source = self.artifact.clone();
            if self.stat(host, &source)?["kind"] != "file" {
                return Err(UNSAFE);
            }
            self.publication.members.push(Member {
                source,
                destination: self.destination.clone(),
                ..Default::default()
            });
            self.phase = Phase::Checking;
        } else {
            if self.stat(host, &self.artifact)?["kind"] != "directory" {
                return Err(UNSAFE);
            }
            self.publication.pages.push_back((String::new(), 0));
            self.phase = Phase::Inspecting;
        }
        Ok(())
    }

    pub(super) fn inspect_page(&mut self, host: &dyn Context) -> Result<(), Problem> {
        let plan = &mut self.publication;
        let (relative, offset) = plan.pages.pop_front().ok_or(FAILED)?;
        let from = format!("{}{relative}", self.artifact);
        if offset == 0 {
            plan.cursor = Some(host.sdk().uuid()?);
        }
        let result = call(
            host,
            "sftp.list",
            json!({"handle":self.handle,"path":from,"offset":offset,"cursor":plan.cursor}),
        )?;
        let items = result["entries"].as_array().ok_or(FAILED)?;
        let truncated = result["truncated"].as_bool().ok_or(FAILED)?;
        if !truncated {
            plan.cursor = None;
        } else if items.is_empty() {
            return Err(FAILED);
        }
        for item in items {
            let base = item["name"]
                .as_str()
                .filter(|n| valid_name(n))
                .ok_or(UNSAFE)?;
            let child = format!("{relative}/{base}");
            let destination = format!("{}{child}", self.root.trim_end_matches('/'));
            if !absolute(&destination)
                || destination == self.archive
                || relative.is_empty() && base == name(&self.archive)
                || destination == self.stage
                || !plan.seen.insert(destination.clone())
            {
                return Err(UNSAFE);
            }
            let mode = item["mode"].as_u64().ok_or(UNSAFE)?;
            if mode > u32::MAX as u64 || mode & 0o6000 != 0 {
                return Err(UNSAFE);
            }
            let size = item["size"].as_u64().ok_or(UNSAFE)?;
            let directory = match item["kind"].as_str() {
                Some("directory") => {
                    plan.pages.push_back((child, 0));
                    true
                }
                Some("file") => false,
                _ => return Err(UNSAFE),
            };
            plan.members.push(Member {
                source: join(&from, base),
                destination,
                directory,
                size,
                ..Default::default()
            });
        }
        if truncated {
            plan.pages.push_front((relative, offset + items.len()));
        } else if plan.pages.is_empty() {
            plan.seen = HashSet::new();
            self.phase = Phase::Checking;
        }
        Ok(())
    }

    pub(super) fn check_next(&mut self, host: &dyn Context) -> Result<(), Problem> {
        let plan = &mut self.publication;
        let Some(member) = plan.members.get_mut(plan.checked) else {
            self.phase = Phase::Publishing;
            return Ok(());
        };
        if plan.move_tree.contains(parent(&member.destination)) {
            member.covered = true;
        } else {
            let (status, info) = host
                .ssh(
                    "sftp.stat",
                    json!({"handle":self.handle,"path":member.destination}),
                )
                .map_err(|_| FAILED)?;
            match status {
                404 if info["code"] == "SSH_FILE_NOT_FOUND" => {}
                200 => {
                    member.exists = true;
                    if member.directory && info["kind"] != "directory" {
                        return Err(UNSAFE);
                    }
                    if !member.directory && (!self.overwrite || info["kind"] != "file") {
                        return Err(EXISTS);
                    }
                }
                _ => return Err(FAILED),
            }
        }
        if member.directory && !member.exists {
            plan.move_tree.insert(member.destination.clone());
        }
        plan.checked += 1;
        Ok(())
    }

    pub(super) fn publish_next(&mut self, host: &dyn Context) -> Result<(), Problem> {
        let plan = &mut self.publication;
        let Some(member) = plan.members.get(self.completed) else {
            self.phase = Phase::Cleaning;
            return Ok(());
        };
        self.current.clone_from(&member.destination);
        if !(member.covered || member.directory && member.exists) {
            if self.archive.is_empty() {
                call(
                    host,
                    "sftp.chmod",
                    json!({"handle":self.handle,"path":member.source,"mode":0o600}),
                )?;
            }
            call(
                host,
                "sftp.rename",
                json!({
                    "handle":self.handle,"path":member.source,"destination":member.destination,
                    "overwrite":member.exists && self.overwrite
                }),
            )?;
            plan.published = true;
        }
        if !self.archive.is_empty() && !member.directory {
            plan.bytes = plan.bytes.saturating_add(member.size);
            self.bytes = self.bytes.max(plan.bytes);
        }
        self.completed += 1;
        Ok(())
    }
}
