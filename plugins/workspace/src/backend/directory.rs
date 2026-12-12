//! Observe OSC 7 and OSC 133. Never request a directory change until the
//! shell has explicitly reported a prompt since the most recent input.
use crate::{
    history::plain,
    sessions::{call, cancelled, ok, string, Session, State, Terminal, DISCONNECTED, TOOLS},
    Reply,
};
use nexus_plugin::{Host, Problem, Request, INVALID};
use percent_encoding::percent_decode_str;
use serde_json::json;
use std::time::{Duration, Instant};

const ECHO: &str = "__nexus_workspace_prompt()";
const PROBE_LIMIT: usize = 16 << 10;

#[derive(Default)]
pub struct Directory {
    path: String,
    prompt: bool,
    tail: String,
    tried: bool,
    probe: String,
    marker: String,
    hold: String,
    echo_until: Option<Instant>,
}

fn valid(path: &str) -> bool {
    path.starts_with('/')
        && path.encode_utf16().count() <= 4096
        && !path.chars().any(char::is_control)
}

fn file_path(value: &str) -> Option<String> {
    let rest = value.strip_prefix("file:")?;
    let raw = match rest.strip_prefix("//") {
        Some(rest) => &rest[rest.find('/')?..],
        None => rest,
    };
    let path = raw.split(['?', '#']).next()?;
    let decoded = percent_decode_str(path).decode_utf8().ok()?;
    valid(&decoded).then(|| decoded.into_owned())
}

fn partial_marker(data: &str, marker: &str) -> usize {
    (1..=data.len().min(marker.len() - 1))
        .rev()
        .find(|n| {
            marker
                .as_bytes()
                .starts_with(&data.as_bytes()[data.len() - n..])
        })
        .unwrap_or(0)
}

fn prompt_hook(token: &str) -> String {
    concat!(
        r#"__nexus_workspace_prompt() { printf '\033]777;@token@;%s\007' "$PWD"; }; "#,
        r#"if [ -n "${BASH_VERSION-}" ]; then "#,
        r#"PROMPT_COMMAND[0]="__nexus_workspace_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"; "#,
        r#"elif [ -n "${ZSH_VERSION-}" ]; then autoload -Uz add-zsh-hook && add-zsh-hook precmd __nexus_workspace_prompt; fi"#
    ).replace("@token@",token)
}

impl Directory {
    pub fn input(&mut self) {
        self.tried = true;
        self.probe = String::new();
        self.prompt = false;
    }

    pub fn observe(&mut self, data: &str) {
        if self.tail.is_empty() && !data.contains('\x1b') {
            return;
        }
        let mut text = std::mem::take(&mut self.tail);
        text.push_str(data);
        let mut rest = &text[..];
        loop {
            let Some((_, value)) = rest.split_once("\x1b]") else {
                if rest.ends_with('\x1b') {
                    self.tail.push('\x1b');
                }
                break;
            };
            let Some(end) = value
                .find(['\x07', '\x1b'])
                .filter(|n| &value[*n..] != "\x1b")
            else {
                if value.len() <= PROBE_LIMIT {
                    self.tail = "\x1b]".to_owned() + value;
                }
                break;
            };
            let suffix = &value[end..];
            let Some(next) = suffix
                .strip_prefix('\x07')
                .or_else(|| suffix.strip_prefix("\x1b\\"))
            else {
                rest = suffix;
                continue;
            };
            rest = next;
            match value[..end].split_once(';') {
                Some(("7", url)) => {
                    if let Some(path) = file_path(url) {
                        self.path = path;
                    }
                }
                Some(("133", state)) => self.prompt = state.split(';').next() == Some("B"),
                _ => {}
            }
        }
    }

    // Consume just our private directory frame and the echoed initial line.
    // Save a partial marker across polls without holding ordinary output.
    pub fn filter(&mut self, mut raw: String, done: bool) -> String {
        if self.marker.is_empty() {
            return raw;
        }
        if done || self.echo_until.is_some_and(|t| t <= Instant::now()) {
            self.echo_until = None;
        }
        if !self.hold.is_empty() {
            raw = std::mem::take(&mut self.hold) + &raw;
        }
        if self.echo_until.is_some() {
            if let Some(start) = raw.find(ECHO) {
                if let Some(end) = raw[start..].find('\n') {
                    raw.replace_range(start..=start + end, "");
                } else if raw.len() - start < 8192 {
                    self.hold = raw.split_off(start);
                    return raw;
                }
                self.echo_until = None;
            }
        }
        let mut pos = 0;
        while let Some(index) = raw[pos..].find(&self.marker) {
            pos += index;
            let start = pos + self.marker.len();
            let Some(end) = raw[start..].find('\x07').map(|n| start + n) else {
                if !done && raw.len() - pos < PROBE_LIMIT {
                    self.hold = raw.split_off(pos);
                } else {
                    raw.truncate(pos);
                }
                return raw;
            };
            self.echo_until = None;
            let path = &raw[start..end];
            if valid(path) {
                self.path = path.to_owned();
                self.prompt = true;
            }
            raw.replace_range(pos..=end, "");
        }
        if !done {
            let mut n = partial_marker(&raw, &self.marker);
            if self.echo_until.is_some() {
                n = n.max(partial_marker(&raw, ECHO));
            }
            if n > 0 {
                self.hold = raw.split_off(raw.len() - n);
            }
        }
        raw
    }
}

impl Session {
    pub fn setup_prompt(&mut self, host: &dyn Host, raw: &str) {
        let d = &mut self.directory;
        if d.tried || raw.is_empty() {
            return;
        }
        if d.probe.len() + raw.len() > PROBE_LIMIT {
            d.tried = true;
            d.probe = String::new();
            return;
        }
        d.probe.push_str(raw);
        if !d.probe.contains("\x1b[?2004h") && !d.prompt {
            return;
        }
        let visible = plain(&d.probe);
        if !["$ ", "# ", "% "].iter().any(|p| visible.ends_with(p)) {
            return;
        }
        d.tried = true;
        d.probe = String::new();
        if !d.path.is_empty() && d.prompt {
            return;
        }
        let Ok(id) = host.uuid() else { return };
        let token = format!("NEXUS_CWD_{id}");
        if self.write_input(host, &(prompt_hook(&token) + "\r")) {
            self.directory.marker = format!("\x1b]777;{token};");
            self.directory.echo_until = Some(Instant::now() + Duration::from_secs(5));
            self.directory.prompt = false;
        }
    }

    pub fn terminal_directory(&mut self, host: &dyn Host, req: &Request) -> Reply {
        if self.info.state == State::Suspended {
            return Err(Problem(409, "WORKSPACE_SESSION_SUSPENDED"));
        }
        if self.handle.is_empty() || self.info.terminal != Terminal::Running {
            return Err(DISCONNECTED);
        }
        if req.method == "GET" {
            if self.directory.path.is_empty() {
                return Err(Problem(409, "REMOTE_TOOLS_SHELL_UNAVAILABLE"));
            }
            return Ok(ok(json!({"path":self.directory.path})));
        }
        let path = string(&req.body["path"]);
        if !valid(path) || !req.body.as_object().is_some_and(|m| m.len() == 1) {
            return Err(INVALID);
        }
        if !self.directory.prompt || self.info.state != State::Attached {
            return Err(Problem(409, "WORKSPACE_DIRECTORY_PROMPT_TIMEOUT"));
        }
        let check = call(
            host,
            TOOLS,
            "sftp.stat",
            json!({"handle":self.handle,"path":path,"follow":true}),
        );
        if check["status"] != 200 || check["body"]["kind"] != "directory" {
            return Err(Problem(409, "WORKSPACE_NOT_A_DIRECTORY"));
        }
        if cancelled(host) {
            return Err(Problem(409, "WORKSPACE_DIRECTORY_CANCELED"));
        }
        self.directory.input();
        let quoted = path.replace('\'', "\'\\\'\'");
        if !self.write_input(host, &format!("cd '{quoted}'\r")) {
            return Err(Problem(409, "WORKSPACE_DIRECTORY_UNCHANGED"));
        }
        self.directory.path.clear();
        Ok(ok(json!({"path":path})))
    }
}

#[cfg(test)]
mod tests {
    use super::prompt_hook;
    use std::process::Command;

    #[test]
    fn shell_hook_preserves_existing_callbacks() {
        for (shell, options, program) in [
            (
                "bash",
                vec!["--norc", "--noprofile", "-c"],
                r#"PROMPT_COMMAND=('printf previous' 'printf second'); @hook@; eval "${PROMPT_COMMAND[0]}"; eval "${PROMPT_COMMAND[1]}""#,
            ),
            (
                "zsh",
                vec!["-f", "-c"],
                r#"@hook@; for callback in "${precmd_functions[@]}"; do "$callback"; done; printf previoussecond"#,
            ),
        ] {
            let output = Command::new(shell)
                .args(options)
                .arg(program.replace("@hook@", &prompt_hook("test")))
                .current_dir("/")
                .env_clear()
                .env("HOME", "/")
                .env("PATH", "/bin:/usr/bin")
                .output();
            match output {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Ok(out) => {
                    assert!(out.status.success());
                    assert_eq!(out.stdout, b"\x1b]777;test;/\x07previoussecond");
                }
                Err(err) => panic!("{err}"),
            }
        }
    }
}
