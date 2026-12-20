//! Public session, channel and operation IDs never authorize a raw SSH call.
use super::*;

#[derive(Default)]
pub(super) struct Session {
    pub handle: String,
    pub direct: bool,
    pub shells: HashMap<String, String>,
}

pub(super) struct Operation {
    owner: String,
    target: Option<String>,
    kind: &'static str,
    job: String,
    write_offset: Option<u64>,
}

pub(super) fn capabilities() -> Value {
    json!([
        "connection.test",
        "shell",
        "file",
        "status.read",
        "archive",
        "transfer"
    ])
}

impl Service {
    pub(super) fn tool(&mut self, host: &dyn Context, method: &str, mut input: Value) -> Response {
        if method == "capabilities.get" {
            if input
                .as_object()
                .is_some_and(|args| args.keys().any(|key| key != "connectionId"))
            {
                return Err(BAD);
            }
            if let Some(id) = input.get("connectionId") {
                let id = nonempty(id).ok_or(BAD)?;
                let (status, body) = host.sdk().rpc().call(
                    "@nexus-terminal/connections",
                    "ssh.route",
                    json!({"id":id}),
                )?;
                if status != 200 {
                    return Ok((status, json!({"code":body["code"]})));
                }
            }
            return Ok((
                200,
                json!({"protocols":["ssh"],"capabilities":capabilities()}),
            ));
        }
        let args = input.as_object_mut().ok_or(BAD)?;
        if args.contains_key("handle") || args.contains_key("targetHandle") {
            return Err(BAD);
        }
        let session = args.remove("sessionId");
        let sid = session
            .as_ref()
            .map(|s| nonempty(s).ok_or(BAD))
            .transpose()?;
        if matches!(
            method,
            "operation.poll" | "operation.close" | "archive.append"
        ) {
            return self.operation(host, sid, method, input);
        }
        // The SDK discards a late successful body verbatim, including non-session replies.
        if method == "session.close" && sid.is_none() {
            if args.get("kind").and_then(nonempty) == Some("confirmation") {
                if let Some(id) = args.get("challengeId").and_then(nonempty) {
                    self.dials.discard(id);
                }
            } else if args.get("kind").and_then(nonempty) != Some("tested") {
                return Err(BAD);
            }
            return Ok((200, json!({})));
        }
        let sid = sid.ok_or(BAD)?;
        let Some(session) = self.dials.sessions.get(sid) else {
            return match method {
                "session.close" => Ok((200, json!({}))),
                "session.state" => Ok((
                    200,
                    json!({"state":"closed","protocol":"ssh","capabilities":[]}),
                )),
                _ => Err(Problem(409, "SSH_CONNECTION_CLOSED")),
            };
        };
        args.insert("handle".into(), json!(session.handle));
        match method {
            "file.stage.write" => {
                let id = host.sdk().uuid()?;
                let path = nonempty(&input["path"]).ok_or(BAD)?.to_owned();
                let offset = input["offset"].as_u64().ok_or(BAD)?;
                let result = self.run(host, "sftp.stage.write", input)?;
                if result.0 != 202 {
                    return Ok(result);
                }
                self.operations.insert(
                    id.clone(),
                    Operation {
                        owner: sid.into(),
                        kind: "write",
                        target: None,
                        job: path,
                        write_offset: Some(offset),
                    },
                );
                Ok((202, json!({"kind":"pending","operationId":id})))
            }
            "file.stage.close" => {
                let path = nonempty(&input["path"]).ok_or(BAD)?.to_owned();
                let result = self.run(host, "sftp.stage.close", input)?;
                if matches!(result.0, 200 | 404) {
                    self.operations.retain(|_, op| {
                        !(op.owner == sid && op.write_offset.is_some() && op.job == path)
                    });
                }
                Ok(result)
            }
            "file.stage.poll" | "file.stage.cancel" => Err(BAD),
            "session.state" => {
                let (status, mut body) = self.run(host, "ssh.state", input)?;
                if status == 200 {
                    body["protocol"] = json!("ssh");
                    body["capabilities"] = if body["state"] == "connected" {
                        capabilities()
                    } else {
                        json!([])
                    };
                }
                Ok((status, body))
            }
            "session.close" => {
                let reply = self.run(host, "ssh.close", input)?;
                if reply.0 == 200 {
                    self.dials.sessions.remove(sid);
                    self.operations
                        .retain(|_, op| op.owner != sid && op.target.as_deref() != Some(sid));
                }
                Ok(reply)
            }
            "status.read" | "status.close" => {
                self.sample(host, sid, method == "status.close", input)
            }
            "archive.start" | "transfer.start" => self.start_operation(host, sid, method, input),
            "shell.open" => {
                let id = host.sdk().uuid()?;
                let (status, mut body) = self.run(host, method, input)?;
                if status == 200 {
                    let shell = nonempty(&body["shell"]).ok_or(INTERNAL)?.to_owned();
                    self.dials
                        .sessions
                        .get_mut(sid)
                        .ok_or(INTERNAL)?
                        .shells
                        .insert(id.clone(), shell);
                    body["shell"] = json!(id);
                }
                Ok((status, body))
            }
            "shell.poll" | "shell.input" | "shell.resize" | "shell.close" => {
                let id = args.remove("shell").ok_or(BAD)?;
                let key = nonempty(&id).ok_or(BAD)?;
                let Some(shell) = session.shells.get(key) else {
                    return if method == "shell.close" {
                        Ok((200, json!({})))
                    } else {
                        Err(BAD)
                    };
                };
                args.insert("shell".into(), json!(shell));
                let result = self.run(host, method, input)?;
                if method == "shell.close" && result.0 == 200 {
                    self.dials
                        .sessions
                        .get_mut(sid)
                        .ok_or(INTERNAL)?
                        .shells
                        .remove(key);
                }
                Ok(result)
            }
            _ => self.run(
                host,
                &format!("sftp.{}", method.strip_prefix("file.").ok_or(BAD)?),
                input,
            ),
        }
    }

    fn sample(&mut self, host: &dyn Context, sid: &str, close: bool, input: Value) -> Response {
        let existing = self
            .operations
            .iter()
            .find(|(_, op)| op.owner == sid && op.kind == "status")
            .map(|(id, _)| id.clone());
        if close {
            let result = self.run(host, "status.close", input)?;
            if result.0 == 200 {
                if let Some(id) = existing {
                    self.operations.remove(&id);
                }
            }
            return Ok(result);
        }
        let id = match existing {
            Some(id) => id,
            None => host.sdk().uuid()?,
        };
        let result = self.run(host, "status.poll", input);
        if matches!(result, Ok((202, _))) {
            self.operations
                .entry(id.clone())
                .or_insert_with(|| Operation {
                    owner: sid.into(),
                    kind: "status",
                    job: String::new(),
                    write_offset: None,
                    target: None,
                });
            return Ok((202, json!({"kind":"pending","operationId":id})));
        }
        self.operations.remove(&id);
        result
    }

    fn start_operation(
        &mut self,
        host: &dyn Context,
        sid: &str,
        method: &str,
        mut input: Value,
    ) -> Response {
        let mut target = None;
        let kind = if method == "transfer.start" {
            let id = input
                .as_object_mut()
                .ok_or(BAD)?
                .remove("targetSessionId")
                .ok_or(BAD)?;
            let peer = self
                .dials
                .sessions
                .get(nonempty(&id).ok_or(BAD)?)
                .ok_or(BAD)?;
            if !peer.direct && input["method"] != "local" {
                return Ok((200, json!({"state":"unavailable"})));
            }
            input["targetHandle"] = json!(peer.handle);
            target = Some(nonempty(&id).ok_or(BAD)?.into());
            "transfer"
        } else {
            "archive"
        };
        let id = host.sdk().uuid()?;
        let (status, mut body) = self.run(host, method, input)?;
        if !(200..300).contains(&status) || body["state"] == "unavailable" {
            return Ok((status, body));
        }
        let job = nonempty(&body["id"]).ok_or(INTERNAL)?.to_owned();
        self.operations.insert(
            id.clone(),
            Operation {
                owner: sid.into(),
                target,
                kind,
                job,
                write_offset: None,
            },
        );
        body.as_object_mut().ok_or(INTERNAL)?.remove("id");
        body["operationId"] = json!(id);
        body["kind"] = json!("pending");
        Ok((202, body))
    }

    fn operation(
        &mut self,
        host: &dyn Context,
        sid: Option<&str>,
        method: &str,
        mut input: Value,
    ) -> Response {
        let args = input.as_object_mut().ok_or(BAD)?;
        let token = args.remove("operationId").ok_or(BAD)?;
        let id = nonempty(&token).ok_or(BAD)?;
        let Some(op) = self.operations.get(id) else {
            return if method == "operation.close" {
                Ok((200, json!({"state":"closed"})))
            } else {
                Err(NOT_FOUND)
            };
        };
        if sid.is_some_and(|s| s != op.owner) || method == "archive.append" && op.kind != "archive"
        {
            return Err(BAD);
        }
        let session = self.dials.sessions.get(&op.owner).ok_or(INTERNAL)?;
        args.insert("handle".into(), json!(session.handle));
        let close = method == "operation.close";
        if let Some(offset) = op.write_offset {
            if args.len() != 1 || sid.is_none() {
                return Err(BAD);
            }
            args.insert("path".into(), json!(op.job));
            args.insert("offset".into(), json!(offset));
            let method = if close {
                "sftp.stage.cancel"
            } else {
                "sftp.stage.poll"
            };
            let result = self.run(host, method, input)?;
            if result.0 == 202 {
                return Ok((
                    202,
                    json!({"kind":"pending","operationId":id,"written":result.1["written"]}),
                ));
            }
            self.operations.remove(id);
            return Ok(result);
        }
        if op.kind == "status" {
            let owner = op.owner.clone();
            return self.sample(host, &owner, close, input);
        }
        args.insert("id".into(), json!(op.job));
        let action = method.split_once('.').ok_or(BAD)?.1;
        let (status, body) = self.run(host, &format!("{}.{action}", op.kind), input)?;
        if (200..300).contains(&status) {
            if method == "archive.append" {
                return Ok((202, json!({"kind":"pending","operationId":id})));
            }
            if close && body["state"] != "pending" {
                self.operations.remove(id);
            }
            if matches!(body["state"].as_str(), Some("pending" | "running")) {
                let mut progress = body;
                progress["kind"] = json!("pending");
                progress["operationId"] = json!(id);
                return Ok((202, progress));
            }
        }
        Ok((status, body))
    }
}
