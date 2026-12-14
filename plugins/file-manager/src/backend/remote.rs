use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};

const CONNECTIONS: &str = "@nexus-terminal/connections";
const REMOTE: &str = "@nexus-terminal/remote-tools";
const CONNECTION: Problem = Problem(409, "WORKSPACE_CONNECTION_REQUIRED");

fn rpc(host: &dyn Host, id: &str, method: &str, input: Value) -> Result<(u16, Value), Problem> {
    let mut res = host.invoke(
        c"plugin.call",
        json!({"pluginId":id,"method":method,"input":input}),
    )?;
    let status = res["status"]
        .as_u64()
        .filter(|v| (200..600).contains(v))
        .ok_or(FAILED)?;
    Ok((status as u16, res["body"].take()))
}

// Expose only stable error identifiers and public metadata.
fn issue(status: u16, body: &Value) -> Problem {
    match body["code"].as_str().unwrap_or("") {
        "REMOTE_TOOLS_ARCHIVE_PASSWORD_INVALID" => {
            Problem(status, "REMOTE_TOOLS_ARCHIVE_PASSWORD_INVALID")
        }
        "REMOTE_TOOLS_ARCHIVE_PASSWORD_REQUIRED" => {
            Problem(status, "REMOTE_TOOLS_ARCHIVE_PASSWORD_REQUIRED")
        }
        "REMOTE_TOOLS_ARCHIVE_UNSAFE" => Problem(status, "REMOTE_TOOLS_ARCHIVE_UNSAFE"),
        "REMOTE_TOOLS_ARCHIVE_TOOL_MISSING" => Problem(status, "REMOTE_TOOLS_ARCHIVE_TOOL_MISSING"),
        "OPERATION_OUTCOME_UNKNOWN" => UNKNOWN,
        // The adapter maps a lost SSH callback to this dependency error.
        "PLUGIN_DEPENDENCY_NOT_RUNNING" => REMOTE_UNAVAILABLE,
        "REMOTE_TOOLS_ARCHIVE_FAILED" => Problem(status, "REMOTE_TOOLS_ARCHIVE_FAILED"),
        "WORKSPACE_FILE_EXISTS" => EXISTS,
        "WORKSPACE_PERMISSION_DENIED" => Problem(403, "WORKSPACE_PERMISSION_DENIED"),
        "WORKSPACE_FILE_NOT_FOUND" => Problem(404, "WORKSPACE_FILE_NOT_FOUND"),
        "WORKSPACE_NOT_A_FILE" => Problem(400, "WORKSPACE_NOT_A_FILE"),
        "WORKSPACE_NOT_A_DIRECTORY" => Problem(400, "WORKSPACE_NOT_A_DIRECTORY"),
        "WORKSPACE_ATOMIC_SAVE_UNAVAILABLE" => Problem(501, "WORKSPACE_ATOMIC_SAVE_UNAVAILABLE"),
        "WORKSPACE_TRANSFER_UNKNOWN" => UNKNOWN,
        "WORKSPACE_TRANSFER_SAME_PATH" => Problem(409, "WORKSPACE_TRANSFER_SAME_PATH"),
        "WORKSPACE_TRANSFER_SOURCE_CHANGED" => SOURCE_CHANGED,
        "WORKSPACE_TRANSFER_SIZE_MISMATCH" => SIZE_MISMATCH,
        "WORKSPACE_TRANSFER_METHOD_UNAVAILABLE" => METHOD_UNAVAILABLE,
        "WORKSPACE_CONFLICT" => CONFLICT,
        "WORKSPACE_INVALID_REQUEST" => INVALID_FILE,
        "WORKSPACE_SESSION_DISCONNECTED" | "SSH_CONNECTION_CLOSED" => {
            Problem(409, "WORKSPACE_SESSION_DISCONNECTED")
        }
        _ if status == 404 => Problem(404, "WORKSPACE_FILE_NOT_FOUND"),
        _ if status == 403 => Problem(403, "WORKSPACE_PERMISSION_DENIED"),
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
    pub routed: bool,
    pub socket: Option<String>,
    pub expires: u64,
}

pub enum Open {
    Ready(Session, Value),
    Trust(Value),
}

const TARGET_CHANGED: Problem = Problem(409, "WORKSPACE_RECONNECT_TARGET_CHANGED");

// Match Workspace's authenticated origin without returning the username,
// credential reference, route or any connection handle to the browser.
fn authenticated_origin(connection: &str, actual: &Value) -> ResultValue {
    let host = text(&actual["host"])?;
    text(&actual["credentialId"])?;
    actual["credentialUpdatedAt"]
        .as_i64()
        .filter(|n| *n >= 0)
        .ok_or(FAILED)?;
    let binding = json!([
        connection,
        host.to_ascii_lowercase(),
        actual["port"],
        actual["username"],
        actual["credentialId"],
        actual["credentialUpdatedAt"],
        actual["route"],
        actual["fingerprint"]
    ]);
    Ok(
        json!({"host":host,"port":actual["port"],"fingerprint":actual["fingerprint"],
               "binding":format!("{:x}", Sha256::digest(binding.to_string()))}),
    )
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

fn terminal_expectation(host: &dyn Host, connection: &str, endpoint: &Value) -> ResultValue {
    if !endpoint.is_object() || endpoint["fingerprint"].as_str().is_none_or(str::is_empty) {
        return Err(INVALID);
    }
    let (status, profile) = rpc(host, CONNECTIONS, "get", json!({"id":connection}))?;
    if status != 200
        || profile["id"] != connection
        || profile["type"] != "ssh"
        || !profile["credentialId"].is_string()
    {
        return Err(TARGET_CHANGED);
    }
    // Metadata only. Connections checks these same values again inside its
    // own dial snapshot, before starting any hop and when resolving login.
    let (status, login) = rpc(
        host,
        "@nexus-terminal/credentials",
        "get",
        json!({"id":profile["credentialId"]}),
    )?;
    if status != 200
        || login["id"] != profile["credentialId"]
        || !login["username"].is_string()
        || !login["updatedAt"].is_i64()
    {
        return Err(TARGET_CHANGED);
    }
    let mut expected = json!({"host":profile["host"],"port":profile["port"],"route":profile["route"],
      "username":login["username"],"credentialId":profile["credentialId"],
      "credentialUpdatedAt":login["updatedAt"],"fingerprint":endpoint["fingerprint"]});
    if !matches_terminal(endpoint, &authenticated_origin(connection, &expected)?) {
        return Err(TARGET_CHANGED);
    }
    expected
        .as_object_mut()
        .ok_or(FAILED)?
        .remove("fingerprint");
    expected["manual"] = json!(false);
    Ok(expected)
}

pub fn dial(
    host: &dyn Host,
    owner: &str,
    input: &Value,
    cleanup_unconfirmed: &mut bool,
) -> Result<Open, Problem> {
    let connection = text(&input["connectionId"])?;
    valid_id(connection)?;
    let mut args = json!({"id":connection});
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
        args["expected"] = terminal_expectation(host, connection, old)?;
        args["previousFingerprint"] = old["fingerprint"].clone();
    }
    let id = host.uuid()?;
    let (status, res) = rpc(host, CONNECTIONS, "dial", args)?;
    if status != 200 {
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
            if res["code"].as_str().is_some_and(|c| c.contains("_JUMP_")) {
                result["jump"] = json!({"connectionId":res["connectionId"],"host":res["host"],"port":res["port"]});
            }
            return Ok(Open::Trust(result));
        }
        return Err(issue(status, &res));
    }
    // A successful dial transfers ownership. Use metadata from that exact
    // connection; a separate profile read can race a route or name change.
    let Ok(handle) = text(&res["handle"]) else {
        *cleanup_unconfirmed = true;
        return Err(FAILED);
    };
    let (Ok(name), Ok(identity), Ok(origin), false) = (
        text(&res["name"]),
        server_identity(connection, &res),
        authenticated_origin(connection, &res),
        host.cancelled(),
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
            identity,
            owner: owner.into(),
            name: name.into(),
            connection: connection.into(),
            handle: handle.into(),
            routed: !res["route"].is_null(),
            socket: None,
            expires: now() + 10000,
        },
        origin,
    ))
}

fn server_identity(connection: &str, res: &Value) -> Result<String, Problem> {
    if res["connectionId"] != connection
        || !res["port"]
            .as_u64()
            .is_some_and(|port| (1..=65535).contains(&port))
        || !res.get("route").is_some_and(|route| {
            route.is_null() || matches!(route["kind"].as_str(), Some("jump" | "proxy"))
        })
    {
        return Err(FAILED);
    }
    let endpoint = json!([
        text(&res["host"])?.to_lowercase(),
        res["port"],
        text(&res["fingerprint"])?,
        text(&res["username"])?,
        res["route"]
    ]);
    Ok(format!(
        "{:x}",
        Sha256::digest(endpoint.to_string().as_bytes())
    ))
}

fn close_handle(host: &dyn Host, handle: &str) -> bool {
    matches!(
        rpc(host, REMOTE, "ssh.close", json!({"handle":handle})),
        Ok((200, _))
    )
}

impl Session {
    pub fn info(&self) -> Value {
        json!({"id":self.id,"connectionId":self.connection,"name":self.name,"serverIdentity":self.identity})
    }
    pub fn call(&self, host: &dyn Host, method: &str, mut input: Value) -> ResultValue {
        if !input.is_object() {
            return Err(INVALID_FILE);
        }
        input["handle"] = json!(self.handle);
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
        self.call(host, "sftp.stat", json!({"path":path(p)?}))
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
            path_value(&self.call(host, "sftp.realpath", json!({"path":path(p)?}))?["path"])?
                .into(),
        )
    }
    pub fn read(
        &self,
        host: &dyn Host,
        p: &str,
        offset: u64,
        size: u64,
    ) -> Result<Vec<u8>, Problem> {
        let data = self.call(
            host,
            "sftp.read",
            json!({"path":p,"offset":offset,"length":size}),
        )?;
        let chunk = STANDARD
            .decode(data["data"].as_str().ok_or(FAILED)?)
            .map_err(|_| FAILED)?;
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
        let out = self.call(
            host,
            "sftp.write",
            json!({"path":p,"offset":offset,"data":STANDARD.encode(data),"exclusive":offset==0,"stage":stage && offset==0}),
        )?;
        if out["written"] != data.len() {
            return Err(SIZE_MISMATCH);
        }
        Ok(())
    }
    pub fn close_stage(&self, host: &dyn Host, path: &str) -> Result<(), Problem> {
        let (status, data) = rpc(
            host,
            REMOTE,
            "sftp.stage.close",
            json!({"handle":self.handle,"path":path}),
        )?;
        if (200..300).contains(&status)
            || (status == 404 && data["code"] == "WORKSPACE_FILE_NOT_FOUND")
        {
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
            "sftp.rename",
            json!({"path":src,"destination":dst,"overwrite":overwrite}),
        )
        .map(|_| ())
        .map_err(dispatch_error)
    }

    pub fn remove(&self, host: &dyn Host, p: &str, recursive: bool) -> Result<(), Problem> {
        if matches!(filename(p), "" | "." | "..") {
            return Err(INVALID_FILE);
        }
        self.call(host, "sftp.remove", json!({"path":p,"recursive":recursive}))
            .map(|_| ())
    }
    pub fn list_page(&self, host: &dyn Host, dir: &str, offset: usize) -> ResultValue {
        let page = self.call(host, "sftp.list", json!({"path":dir,"offset":offset}))?;
        let more = page["truncated"].as_bool().ok_or(FAILED)?;
        if more && page["entries"].as_array().ok_or(FAILED)?.is_empty() {
            return Err(FAILED);
        }
        Ok(page)
    }
    pub fn query(&self, host: &dyn Host, req: &Request, route: &[&str]) -> ResultValue {
        let p = path(req.query.get("path").ok_or(INVALID_FILE)?)?;
        let data = match route {
            ["directory"] => {
                let offset = req
                    .query
                    .get("offset")
                    .map(|v| v.parse::<usize>())
                    .transpose()
                    .map_err(|_| INVALID_FILE)?
                    .unwrap_or_default();
                self.list_page(host, p, offset)?
            }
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
                self.call(host, "sftp.search", json!({"path":p,"query":query}))?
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
                        self.call(host, "sftp.mkdir", json!({"path":p}))?;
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
                    self.call(host, "sftp.chmod", json!({"path":p,"mode":mode}))?;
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
