//! Direct jobs use opaque live handles only. Neither endpoint's credentials
//! nor the remote tool's raw diagnostics enter the transfer task.
use super::*;
use crate::remote::Session;

#[derive(Clone, Copy, PartialEq)]
pub enum Method {
    Auto,
    Local,
    Rsync,
    Scp,
    Sftp,
}

impl Method {
    pub fn parse(input: Option<&Value>) -> Result<Self, Problem> {
        match input {
            None => Ok(Self::Auto),
            Some(v) => match v.as_str() {
                Some("auto") => Ok(Self::Auto),
                Some("rsync") => Ok(Self::Rsync),
                Some("scp") => Ok(Self::Scp),
                Some("sftp") => Ok(Self::Sftp),
                _ => Err(METHOD_UNAVAILABLE),
            },
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Local => "local",
            Self::Rsync => "rsync",
            Self::Scp => "scp",
            Self::Sftp => "sftp",
        }
    }
}

// A direct tool writes to a fresh staging file on the destination. The
// final rename belongs to the file manager. A close may race completion.
#[derive(Default)]
pub struct Direct {
    id: Option<String>,
    selected: Option<Method>,
    close_unconfirmed: bool,
}

pub enum Outcome {
    Running { bytes: u64, method: Option<Method> },
    Copied { method: Method, bytes: u64 },
    Unavailable,
}

impl Direct {
    pub fn active(&self) -> bool {
        self.id.is_some()
    }

    pub fn close(&mut self, host: &dyn Host, src: &Session) -> Result<bool, Problem> {
        // A second close cannot recover a lost handoff. The SSH job may
        // already be gone, so preserve the uncertainty for task cleanup.
        if self.close_unconfirmed {
            return Err(UNKNOWN);
        }
        let Some(id) = self.id.take() else {
            return Ok(false);
        };
        self.close_unconfirmed = true;
        let copied = match src
            .call(host, "operation.close", json!({"operationId":id}))
            .map_err(|_| UNKNOWN)?["state"]
            .as_str()
        {
            Some("copied") => true,
            Some("closed") => false,
            _ => return Err(UNKNOWN),
        };
        self.close_unconfirmed = false;
        Ok(copied)
    }

    pub fn step(
        &mut self,
        host: &dyn Host,
        src: &Session,
        dst: &Session,
        method: Method,
        path: &str,
        tmp: &str,
    ) -> Result<Outcome, Problem> {
        let Some(id) = self.id.as_ref() else {
            let args = json!({
                "targetSessionId":if method == Method::Local { &src.handle } else { &dst.handle },
                "method":method.name(),
                "path":path,
                "destination":tmp
            });
            let result = src
                .call(host, "transfer.start", args)
                .map_err(dispatch_error)?;
            return match result["state"].as_str() {
                Some("unavailable") => Ok(Outcome::Unavailable),
                Some("running") => {
                    self.id = Some(text(&result["operationId"]).map_err(|_| UNKNOWN)?.into());
                    Ok(Outcome::Running {
                        bytes: 0,
                        method: None,
                    })
                }
                _ => Err(UNKNOWN),
            };
        };
        let result = src
            .call(host, "operation.poll", json!({"operationId":id}))
            .map_err(dispatch_error)?;
        let selected = match result.get("method").and_then(Value::as_str) {
            Some("local") if method == Method::Local => Some(Method::Local),
            Some("scp") => Some(Method::Scp),
            Some("rsync") => Some(Method::Rsync),
            None if result.get("method").is_none() => None,
            _ => return Err(UNKNOWN),
        };
        if (method != Method::Auto && selected.is_some_and(|m| m != method))
            || (self.selected.is_some() && selected != self.selected)
        {
            return Err(UNKNOWN);
        }
        self.selected = selected;
        match result["state"].as_str() {
            Some("running") => Ok(Outcome::Running {
                method: selected,
                bytes: result["bytes"].as_u64().unwrap_or(0),
            }),
            Some("unavailable") if self.selected.is_none() => Ok(Outcome::Unavailable),
            Some("copied") => Ok(Outcome::Copied {
                method: selected.ok_or(UNKNOWN)?,
                bytes: result["bytes"].as_u64().unwrap_or(0),
            }),
            _ => Err(UNKNOWN),
        }
    }
}
