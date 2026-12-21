use super::*;
use nexus_plugin::Input;

const REMOTE: &str = "@nexus-terminal/ssh-tools";
const CONNECTION: Problem = Problem(409, "WORKSPACE_CONNECTION_REQUIRED");

fn rpc(host: &dyn Host, id: &str, method: &str, input: Value) -> Response {
    host.rpc().call(id, method, input).map_err(|err| match err {
        nexus_plugin::INVALID_RESPONSE => FAILED,
        other => other,
    })
}

// Expose only stable error identifiers and public metadata.
fn issue(status: u16, body: &Value) -> Problem {
    match body["code"].as_str().unwrap_or("") {
        "SSH_TOOLS_ARCHIVE_PASSWORD_INVALID" => {
            Problem(status, "SSH_TOOLS_ARCHIVE_PASSWORD_INVALID")
        }
        "SSH_TOOLS_ARCHIVE_PASSWORD_REQUIRED" => {
            Problem(status, "SSH_TOOLS_ARCHIVE_PASSWORD_REQUIRED")
        }
        "SSH_TOOLS_ARCHIVE_UNSAFE" => Problem(status, "SSH_TOOLS_ARCHIVE_UNSAFE"),
        "SSH_TOOLS_ARCHIVE_TOOL_MISSING" => Problem(status, "SSH_TOOLS_ARCHIVE_TOOL_MISSING"),
        "OPERATION_OUTCOME_UNKNOWN" => UNKNOWN,
        // The adapter maps a lost SSH callback to this dependency error.
        "PLUGIN_DEPENDENCY_NOT_RUNNING" => REMOTE_UNAVAILABLE,
        "SSH_TOOLS_ARCHIVE_FAILED" => Problem(status, "SSH_TOOLS_ARCHIVE_FAILED"),
        "SSH_FILE_EXISTS" | "SSH_TOOLS_FILE_EXISTS" => EXISTS,
        "SSH_PERMISSION_DENIED" | "SSH_TOOLS_PERMISSION_DENIED" => {
            Problem(403, "WORKSPACE_FILE_PERMISSION_DENIED")
        }
        "SSH_FILE_NOT_FOUND" | "SSH_TOOLS_FILE_NOT_FOUND" if status == 404 => {
            Problem(404, "WORKSPACE_FILE_NOT_FOUND")
        }
        "SSH_ATOMIC_SAVE_UNAVAILABLE" | "SSH_TOOLS_ATOMIC_SAVE_UNAVAILABLE" => {
            Problem(501, "WORKSPACE_ATOMIC_SAVE_UNAVAILABLE")
        }
        "SSH_TRANSFER_SAME_PATH" => Problem(409, "WORKSPACE_TRANSFER_SAME_PATH"),
        "SSH_PRIVATE_KEY_REQUIRED" => Problem(status, "SSH_PRIVATE_KEY_REQUIRED"),
        "SSH_PRIVATE_KEY_INVALID" => Problem(status, "SSH_PRIVATE_KEY_INVALID"),
        "SSH_TRANSFER_SOURCE_CHANGED" => SOURCE_CHANGED,
        "SSH_TRANSFER_SIZE_MISMATCH" => SIZE_MISMATCH,
        "SSH_INVALID_OPTIONS" | "SSH_TOOLS_INVALID_REQUEST" => INVALID_FILE,
        "SSH_CONNECTION_CLOSED" => Problem(409, "WORKSPACE_SESSION_DISCONNECTED"),
        _ => FAILED,
    }
}

#[derive(Clone)]
pub struct Session {
    pub id: String,
    pub owner: String,
    pub name: String,
    pub connection: String,
    pub identity: String,
    pub handle: String,
    pub allow_direct_transfer: bool,
    pub socket: Option<String>,
    pub expires: u64,
}

pub struct Cursor {
    pub id: String,
    pub offset: usize,
}

pub enum Open {
    Ready(Session, Value),
    Trust(Value),
}

const TARGET_CHANGED: Problem = Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED");

pub(super) fn digest(value: &Value) -> Option<&str> {
    value.as_str().filter(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

// Connections owns the binding. Only the public origin crosses the browser boundary.
fn validated_origin(value: &Value) -> ResultValue {
    let host = text(&value["host"])?;
    let port = value["port"]
        .as_u64()
        .filter(|v| (1..=65535).contains(v))
        .ok_or(INVALID)?;
    let fingerprint = text(&value["fingerprint"])?;
    if !fingerprint.strip_prefix("SHA256:").is_some_and(|v| {
        v.len() == 43
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    }) {
        return Err(INVALID);
    }
    let binding = digest(&value["binding"]).ok_or(INVALID)?;
    Ok(json!({"host":host,"port":port,"fingerprint":fingerprint,"binding":binding}))
}

fn matches_terminal(endpoint: &Value, actual: &Value) -> bool {
    endpoint["host"].as_str().is_some_and(|old| {
        actual["host"]
            .as_str()
            .is_some_and(|host| old.eq_ignore_ascii_case(host))
    }) && endpoint["port"] == actual["port"]
        && endpoint["fingerprint"] == actual["fingerprint"]
        && endpoint["binding"] == actual["binding"]
}

pub fn dial(
    host: &dyn Host,
    owner: &str,
    input: &Value,
    cleanup_unconfirmed: &mut bool,
) -> Result<Open, Problem> {
    let connection = text(&input["connectionId"])?;
    valid_id(connection)?;
    let mut args = json!({"connectionId":connection});
    for field in ["hostKeyFingerprint", "jumpHostFingerprints"] {
        if let Some(v) = input.get(field) {
            args[field] = v.clone();
        }
    }
    let endpoint = input.get("endpoint");
    if let Some(revision) = input.get("expectedUpdatedAt") {
        if endpoint.is_some() {
            return Err(INVALID);
        }
        args["expectedUpdatedAt"] = json!(revision.as_i64().filter(|v| *v >= 0).ok_or(INVALID)?);
    }
    if let Some(old) = endpoint {
        // A target confirmation must never redirect an existing terminal.
        // Jump-host confirmations remain scoped to the checked route.
        if input.get("hostKeyFingerprint").is_some() {
            return Err(INVALID);
        }
        args["expectedOrigin"] = validated_origin(old)?;
        args["expectedOrigin"]["manual"] = json!(false);
    }
    let id = host.uuid()?;
    let (status, res) = rpc(host, REMOTE, "session.open", args)?;
    if status != 200 || res["kind"] == "confirmation" {
        match res["code"].as_str() {
            Some("CONNECTIONS_TARGET_CHANGED") => return Err(TARGET_CHANGED),
            Some("CONNECTIONS_TARGET_HOST_KEY_CHANGED" | "CONNECTIONS_TARGET_HOST_KEY_CONFIRM")
                if endpoint.is_some() =>
            {
                return Err(TARGET_CHANGED)
            }
            Some("CONNECTIONS_CREDENTIAL_CHANGED") if endpoint.is_some() => {
                return Err(Problem(409, "WORKSPACE_RECONNECT_CREDENTIAL_CHANGED"))
            }
            Some("CONNECTIONS_NOT_FOUND" | "CONNECTIONS_SSH_ROUTE_UNSUPPORTED") => {
                return Err(CONNECTION)
            }
            Some("CONNECTIONS_CREDENTIAL_REQUIRED") => {
                return Err(Problem(409, "WORKSPACE_CREDENTIAL_REQUIRED"))
            }
            _ => {}
        }
        if matches!(
            res["code"].as_str(),
            Some(
                "CONNECTIONS_TARGET_HOST_KEY_CONFIRM"
                    | "CONNECTIONS_TARGET_HOST_KEY_CHANGED"
                    | "CONNECTIONS_JUMP_HOST_KEY_CONFIRM"
                    | "CONNECTIONS_JUMP_HOST_KEY_CHANGED"
            )
        ) {
            let mut result =
                json!({"state":"confirm-host","fingerprint":text(&res["fingerprint"])?});
            if let Some(previous) = res["previousFingerprint"].as_str() {
                result["previousFingerprint"] = json!(previous)
            }
            if matches!(
                res["code"].as_str(),
                Some("CONNECTIONS_JUMP_HOST_KEY_CONFIRM" | "CONNECTIONS_JUMP_HOST_KEY_CHANGED")
            ) {
                result["jump"] = json!({"connectionId":res["connectionId"],"host":res["host"],"port":res["port"]});
            }
            return Ok(Open::Trust(result));
        }
        return Err(issue(status, &res));
    }
    // A successful dial transfers ownership. Use metadata from that exact
    // connection; a separate profile read can race a route or name change.
    let Ok(handle) = text(&res["sessionId"]) else {
        *cleanup_unconfirmed = true;
        return Err(FAILED);
    };
    let (Ok(name), Some(identity), Ok(origin), Some(allow_direct_transfer), true, false) = (
        text(&res["name"]),
        digest(&res["serverIdentity"]),
        validated_origin(&res["origin"]),
        res["allowDirectTransfer"].as_bool(),
        res["connectionId"] == connection,
        host.request().cancelled(),
    ) else {
        *cleanup_unconfirmed |= !close_handle(host, handle);
        return Err(FAILED);
    };
    if endpoint.is_some_and(|old| !matches_terminal(old, &origin)) {
        *cleanup_unconfirmed |= !close_handle(host, handle);
        return Err(TARGET_CHANGED);
    }
    Ok(Open::Ready(
        Session {
            id,
            identity: identity.into(),
            owner: owner.into(),
            name: name.into(),
            connection: connection.into(),
            handle: handle.into(),
            allow_direct_transfer,
            socket: None,
            expires: now() + 10000,
        },
        origin,
    ))
}

fn close_handle(host: &dyn Host, handle: &str) -> bool {
    matches!(
        rpc(host, REMOTE, "session.close", json!({"sessionId":handle})),
        Ok((200, _))
    )
}

fn entry_field(key: &str) -> bool {
    matches!(
        key,
        "name" | "path" | "kind" | "size" | "mode" | "modifiedAt"
    )
}

fn browser_page(mut page: Value, search: bool) -> ResultValue {
    page.as_object_mut()
        .ok_or(FAILED)?
        .retain(|k, _| matches!(k.as_str(), "entries" | "truncated") || !search && k == "path");
    for entry in page["entries"].as_array_mut().ok_or(FAILED)? {
        entry
            .as_object_mut()
            .ok_or(FAILED)?
            .retain(|k, _| entry_field(k) || search && k == "relativePath");
    }
    Ok(page)
}

impl Session {
    pub fn info(&self) -> Value {
        json!({"id":self.id,"connectionId":self.connection,"name":self.name,"serverIdentity":self.identity})
    }
    pub fn call(&self, host: &dyn Host, method: &str, mut input: Value) -> ResultValue {
        if !input.is_object() {
            return Err(INVALID_FILE);
        }
        input["sessionId"] = json!(self.handle);
        let (status, data) = rpc(host, REMOTE, method, input)?;
        if !(200..300).contains(&status) {
            return Err(issue(status, &data));
        }
        Ok(data)
    }
    pub fn close(&self, host: &dyn Host) -> bool {
        close_handle(host, &self.handle)
    }
    pub fn attrs(&self, host: &dyn Host, p: &str) -> ResultValue {
        self.stat(host, p, false)
    }

    pub fn file_attrs(&self, host: &dyn Host, p: &str) -> ResultValue {
        let attrs = self.stat(host, p, true)?;
        if attrs["kind"] != "file" {
            return Err(Problem(400, "WORKSPACE_NOT_A_FILE"));
        }
        Ok(attrs)
    }

    fn stat(&self, host: &dyn Host, p: &str, follow: bool) -> ResultValue {
        let mut attrs = self.call(host, "file.stat", json!({"path":path(p)?,"follow":follow}))?;
        if attrs["path"] != p
            || !matches!(
                attrs["kind"].as_str(),
                Some("file" | "link" | "directory" | "other")
            )
        {
            return Err(FAILED);
        }
        // Source checks compare file metadata. Provider extensions cannot
        // invalidate a move or be forwarded to the browser.
        attrs
            .as_object_mut()
            .ok_or(FAILED)?
            .retain(|key, _| entry_field(key) || matches!(key.as_str(), "uid" | "gid"));
        Ok(attrs)
    }
    pub fn optional(&self, host: &dyn Host, p: &str) -> Result<Option<Value>, Problem> {
        match self.attrs(host, p) {
            Ok(v) => Ok(Some(v)),
            Err(Problem(404, "WORKSPACE_FILE_NOT_FOUND")) => Ok(None),
            Err(e) => Err(e),
        }
    }
    pub fn resolved(&self, host: &dyn Host, p: &str) -> Result<String, Problem> {
        Ok(
            path_value(&self.call(host, "file.realpath", json!({"path":path(p)?}))?["path"])?
                .into(),
        )
    }
    pub fn stream(
        &self,
        host: &dyn Host,
        method: &str,
        mut args: Value,
        input: Input<'_>,
        forward: bool,
    ) -> Result<(Value, Vec<u8>), Problem> {
        args["sessionId"] = json!(self.handle);
        let (status, reply, bytes) = host.rpc().stream(REMOTE, method, args, input, forward)?;
        if !(200..300).contains(&status) {
            return Err(issue(status, &reply));
        }
        Ok((reply, bytes))
    }

    pub fn read(
        &self,
        host: &dyn Host,
        p: &str,
        offset: u64,
        size: u64,
    ) -> Result<Vec<u8>, Problem> {
        let (reply, chunk) = self.stream(
            host,
            "file.read",
            json!({"path":p,"offset":offset,"length":size}),
            Input::Bytes(&[]),
            false,
        )?;
        if reply["length"] != chunk.len() {
            return Err(SIZE_MISMATCH);
        }
        if chunk.len() as u64 > size || chunk.is_empty() && size > 0 {
            return Err(SIZE_MISMATCH);
        }
        Ok(chunk)
    }
    pub fn write(
        &self,
        host: &dyn Host,
        p: &str,
        offset: u64,
        data: &[u8],
        stage: bool,
    ) -> Result<(), Problem> {
        let (out, _) = self.stream(
            host,
            "file.write",
            json!({"path":p,"offset":offset,"exclusive":offset==0,"stage":stage && offset==0}),
            Input::Bytes(data),
            false,
        )?;
        if out["written"] != data.len() {
            return Err(SIZE_MISMATCH);
        }
        Ok(())
    }
    pub fn stage_path(&self, host: &dyn Host, dir: &str, kind: &str) -> Result<String, Problem> {
        let out = self.call(host, "file.stage.path", json!({"path":dir,"kind":kind}))?;
        let path = path_value(&out["path"])?;
        if !path.starts_with('/')
            || path[1..].split('/').any(|s| matches!(s, "" | "." | ".."))
            || parent(path) != dir
        {
            return Err(FAILED);
        }
        Ok(path.into())
    }
    pub fn close_stage(&self, host: &dyn Host, path: &str) -> Result<(), Problem> {
        let (status, data) = rpc(
            host,
            REMOTE,
            "file.stage.close",
            json!({"sessionId":self.handle,"path":path}),
        )?;
        if (200..300).contains(&status) || (status == 404 && data["code"] == "SSH_FILE_NOT_FOUND") {
            return Ok(());
        }
        Err(issue(status, &data))
    }
    pub fn rename(
        &self,
        host: &dyn Host,
        src: &str,
        dst: &str,
        overwrite: bool,
    ) -> Result<(), Problem> {
        self.call(
            host,
            "file.rename",
            json!({"path":src,"destination":dst,"overwrite":overwrite}),
        )
        .map(|_| ())
        .map_err(dispatch_error)
    }

    pub fn remove(&self, host: &dyn Host, p: &str, recursive: bool) -> Result<(), Problem> {
        if matches!(filename(p), "" | "." | "..") {
            return Err(INVALID_FILE);
        }
        self.call(host, "file.remove", json!({"path":p,"recursive":recursive}))
            .map(|_| ())
    }
    pub fn close_listing(&self, host: &dyn Host, id: &str) {
        let _ = self.call(host, "file.list.close", json!({"cursor":id}));
    }

    pub fn list_page(
        &self,
        host: &dyn Host,
        dir: &str,
        cursor: Option<Cursor>,
    ) -> Result<(Value, Option<Cursor>), Problem> {
        let mut cursor = match cursor {
            Some(cursor) => cursor,
            None => Cursor {
                id: host.uuid()?,
                offset: 0,
            },
        };
        // Allocate the id before dispatch so a lost first reply is closable.
        let (page, more) = self
            .call(
                host,
                "file.list",
                json!({"path":dir,"offset":cursor.offset,"cursor":cursor.id}),
            )
            .and_then(|page| {
                let more = page["truncated"].as_bool().ok_or(FAILED)?;
                let entries = page["entries"].as_array().ok_or(FAILED)?;
                if more && entries.is_empty() {
                    return Err(FAILED);
                }
                cursor.offset = cursor.offset.checked_add(entries.len()).ok_or(FAILED)?;
                Ok((page, more))
            })
            .inspect_err(|_| self.close_listing(host, &cursor.id))?;
        Ok((page, more.then_some(cursor)))
    }

    pub fn browser_directory(
        &self,
        host: &dyn Host,
        dir: &str,
        cursor: Option<Cursor>,
    ) -> ResultValue {
        let (page, next) = self.list_page(host, dir, cursor)?;
        let mut result = browser_page(page, false).inspect_err(|_| {
            if let Some(cursor) = &next {
                self.close_listing(host, &cursor.id);
            }
        })?;
        if let Some(cursor) = next {
            result["cursor"] = Value::String(cursor.id);
        }
        Ok(result)
    }
    pub fn query(&self, host: &dyn Host, req: &Request, route: &[&str]) -> ResultValue {
        let p = path(req.query.get("path").ok_or(INVALID_FILE)?)?;
        let data = match route {
            ["files", "resolve"] => {
                let resolved = self.resolved(host, p)?;
                let mut entry = self.attrs(host, &resolved)?;
                let fields = entry.as_object_mut().ok_or(FAILED)?;
                fields.remove("uid");
                fields.remove("gid");
                entry
            }
            ["files", "search"] => {
                let query = req.query.get("query").ok_or(INVALID_FILE)?.trim();
                if query.is_empty() || query.encode_utf16().count() > 255 {
                    return Err(INVALID_FILE);
                }
                browser_page(
                    self.call(host, "file.search", json!({"path":p,"query":query}))?,
                    true,
                )?
            }
            _ => return Err(NOT_FOUND),
        };
        Ok(reply(200, data))
    }
    pub fn mutate(&self, host: &dyn Host, body: &Value, route: &[&str]) -> ResultValue {
        match route {
            ["files"] => {
                let op = &body["mutation"];
                let p = path_value(&op["path"])?;
                match text(&op["operation"])? {
                    "file" => self.write(host, p, 0, &[], false)?,
                    "mkdir" => {
                        self.call(host, "file.mkdir", json!({"path":p}))?;
                    }
                    "rename" => {
                        let dst = path_value(&op["destination"])?;
                        if self.optional(host, dst)?.is_some() {
                            return Err(EXISTS);
                        }
                        self.rename(host, p, dst, false)?;
                    }
                    "remove" => self.remove(host, p, false)?,
                    _ => return Err(INVALID_FILE),
                }
            }
            ["files", "permissions"] => {
                let mode = body["mode"]
                    .as_u64()
                    .filter(|v| *v <= 0o7777)
                    .ok_or(INVALID_FILE)?;
                let mut targets = paths(body)?;
                targets.sort_by_key(|v| std::cmp::Reverse(v.matches('/').count()));
                for p in targets {
                    self.call(host, "file.chmod", json!({"path":p,"mode":mode}))?;
                }
            }
            ["files", "remove"] => {
                let targets = paths(body)?;
                let mut roots = std::collections::HashSet::new();
                for p in &targets {
                    if !p.starts_with('/')
                        || p[1..].split('/').any(|n| matches!(n, "" | "." | ".."))
                    {
                        return Err(INVALID_FILE);
                    }
                    roots.insert(p.as_str());
                }
                for p in &roots {
                    if !p
                        .match_indices('/')
                        .skip(1)
                        .any(|(at, _)| roots.contains(&p[..at]))
                    {
                        self.remove(host, p, true)?;
                    }
                }
            }
            _ => return Err(NOT_FOUND),
        }
        Ok(empty_reply())
    }
}
