//! The browser renders the terminal. Only control frames are JSON, remote
//! output always uses binary WebSocket frames, in order before an end event.
use crate::sessions::{call, string, Registry, Session, State, Terminal, DETACH, SSH, TOOLS};
use crate::Reply;
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::{Host, INVALID};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn control(body: Value) -> Value {
    json!({"data":STANDARD.encode(body.to_string())})
}

fn frame(body: Value) -> Value {
    json!({"frames":[control(body)]})
}

fn close(code: u16) -> Value {
    json!({"close":code})
}

pub(super) fn resize(host: &dyn Host, handle: &str, shell: &str, cols: u32, rows: u32) -> bool {
    call(
        host,
        SSH,
        "shell.resize",
        json!({"handle":handle,"shell":shell,"cols":cols,"rows":rows}),
    )["status"]
        == 200
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Message {
    Close,
    Latency {
        probe: u32,
    },
    Input {
        data: String,
        generation: u32,
    },
    #[serde(rename_all = "camelCase")]
    Checkpoint {
        attachment_id: String,
        generation: u32,
        offset: usize,
        cols: u32,
        rows: u32,
        data: String,
    },
    Resize {
        cols: u32,
        rows: u32,
        generation: u32,
    },
}

impl Registry {
    pub fn socket(&mut self, host: &dyn Host, req: Value) -> Reply {
        let socket = string(&req["id"]);
        if socket.is_empty() {
            return Err(INVALID);
        }
        let event = string(&req["event"]);
        if event == "open" {
            let Some(s) = self.items.get_mut(string(&req["query"]["sessionId"])) else {
                return Ok(close(1008));
            };
            return match string(&req["path"]) {
                "/terminal" => {
                    if !s.socket.is_empty()
                        || (s.info.state == State::Suspended
                            && (req["query"]["resume"] != "1"
                                || s.info.terminal != Terminal::Running))
                    {
                        return Ok(close(1008));
                    }
                    s.info.attachment_id = host.uuid()?;
                    s.socket = socket.to_owned();
                    s.info.state = State::Attached;
                    s.deadline = None;
                    self.dirty = true;
                    Ok(s.snapshot())
                }
                "/status"
                    if s.info.state == State::Attached
                        && s.status_socket.is_empty()
                        && !s.handle.is_empty() =>
                {
                    s.status_socket = socket.to_owned();
                    s.next_status = None;
                    Ok(json!({}))
                }
                _ => Ok(close(1008)),
            };
        }
        let Some(s) = self
            .items
            .values_mut()
            .find(|s| s.socket == socket || s.status_socket == socket)
        else {
            return Ok(close(1000));
        };
        if s.status_socket == socket {
            return Ok(s.status(host, &req));
        }
        match event {
            "close" if req["code"] != 1000 => {
                s.socket.clear();
                s.close_status(host);
                s.directory.input();
                s.info.state = State::Disconnected;
                s.deadline = Some(Instant::now() + DETACH);
                self.dirty = true;
                Ok(json!({}))
            }
            "close" => {
                let id = s.info.id.clone();
                self.release(host, &id);
                Ok(json!({}))
            }
            "poll" if s.send_snapshot => Ok(s.snapshot()),
            "poll" if s.info.terminal == Terminal::Running => Ok(s.poll(host, &mut self.dirty)),
            "poll" => Ok(json!({})),
            "message" => {
                let Ok(data) = STANDARD.decode(string(&req["data"])) else {
                    return Ok(close(1008));
                };
                if data.len() > 512 << 10 {
                    return Ok(close(1009));
                }
                if req["binary"] == true {
                    return Ok(close(1008));
                }
                let Ok(message) = serde_json::from_slice::<Message>(&data) else {
                    return Ok(close(1008));
                };
                if data.len() > 65536 && !matches!(message, Message::Checkpoint { .. }) {
                    return Ok(close(1009));
                }
                let active = s.info.terminal == Terminal::Running && !s.send_snapshot;
                match message {
                    Message::Checkpoint {
                        attachment_id,
                        generation,
                        offset,
                        cols,
                        rows,
                        data,
                    } => {
                        if active
                            && generation == s.generation
                            && attachment_id == s.info.attachment_id
                            && (cols, rows) == (s.cols, s.rows)
                        {
                            s.output.checkpoint(offset, cols, rows, data);
                        }
                        Ok(json!({}))
                    }
                    Message::Close => {
                        let id = s.info.id.clone();
                        self.release(host, &id);
                        Ok(close(1000))
                    }
                    Message::Latency { probe } => {
                        let mut latency = Value::Null;
                        if !s.handle.is_empty() {
                            let state = call(host, SSH, "ssh.state", json!({"handle":s.handle}));
                            if state["body"]["state"] == "connected" {
                                if let Some(n) =
                                    state["body"]["latencyMs"].as_f64().filter(|n| *n >= 0.)
                                {
                                    latency = json!(n.round() as u64);
                                }
                            }
                        }
                        Ok(frame(
                            json!({"type":"latency","probe":probe,"sshMs":latency}),
                        ))
                    }
                    Message::Input { data, generation } => {
                        if data.encode_utf16().count() > 32768 {
                            return Ok(close(1008));
                        }
                        if active && generation == s.generation && !data.is_empty() {
                            s.directory.input();
                            if !s.write_input(host, &data) {
                                return Ok(s.write_failed(host, &mut self.dirty));
                            }
                        }
                        Ok(json!({}))
                    }
                    Message::Resize {
                        cols,
                        rows,
                        generation,
                    } => {
                        if !(2..=500).contains(&cols) || !(1..=200).contains(&rows) {
                            return Ok(close(1008));
                        }
                        if generation == s.generation
                            && (active || s.info.terminal == Terminal::Lost)
                        {
                            if active && !resize(host, &s.handle, &s.shell, cols, rows) {
                                return Ok(s.write_failed(host, &mut self.dirty));
                            }
                            if (cols, rows) != (s.cols, s.rows) {
                                s.output.resized((s.cols, s.rows), cols, rows);
                            }
                            s.cols = cols;
                            s.rows = rows;
                        }
                        Ok(json!({}))
                    }
                }
            }
            _ => Ok(close(1008)),
        }
    }
}

impl Session {
    fn snapshot(&mut self) -> Value {
        self.send_snapshot = false;
        let mut snapshot = self.output.restore(self.cols, self.rows);
        snapshot["type"] = json!("snapshot");
        snapshot["attachmentId"] = json!(self.info.attachment_id);
        snapshot["generation"] = json!(self.generation);
        snapshot["closed"] = json!(self.info.terminal != Terminal::Running);
        snapshot["lost"] = json!(self.info.terminal == Terminal::Lost);
        frame(snapshot)
    }

    pub fn write_input(&self, host: &dyn Host, text: &str) -> bool {
        call(
            host,
            SSH,
            "shell.input",
            json!({"handle":self.handle,"shell":self.shell,"data":STANDARD.encode(text)}),
        )["status"]
            == 200
    }

    // Never publish a partial UTF-8 character. An invalid completed run is
    // rendered as a replacement character, an incomplete suffix waits.
    fn decode(&mut self, mut bytes: Vec<u8>, done: bool) -> String {
        if !self.partial.is_empty() {
            self.partial.extend_from_slice(&bytes);
            bytes = std::mem::take(&mut self.partial);
        }
        if !done && !bytes.is_empty() {
            let first = bytes.len().saturating_sub(4);
            if let Some(index) = bytes[first..].iter().rposition(|b| b & 0xc0 != 0x80) {
                let pos = first + index;
                if std::str::from_utf8(&bytes[pos..]).is_err_and(|e| e.error_len().is_none()) {
                    self.partial.extend_from_slice(&bytes[pos..]);
                    bytes.truncate(pos);
                }
            }
        }
        String::from_utf8(bytes)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
    }

    pub fn poll(&mut self, host: &dyn Host, dirty: &mut bool) -> Value {
        let response = call(
            host,
            SSH,
            "shell.poll",
            json!({"handle":self.handle,"shell":self.shell}),
        );
        // A paused tick may lose its reply while the SSH handle remains valid.
        if response["status"] != 200 && host.cancelled() {
            return json!({});
        }
        let body = &response["body"];
        let mut frames = Vec::new();
        let Some(data) = body["data"].as_str().filter(|_| response["status"] == 200) else {
            return self.lost(host, dirty, frames);
        };
        let Some(bytes) = STANDARD
            .decode(data)
            .ok()
            .filter(|bytes| bytes.len() <= 288 << 10)
        else {
            return self.lost(host, dirty, frames);
        };
        let done = body["done"] == true;
        let raw = self.decode(bytes, done);
        let text = self.directory.filter(raw, done);
        if !text.is_empty() {
            self.directory.observe(&text);
            if !done {
                self.setup_prompt(host, &text);
            }
            self.output.append(&text, self.info.marked_for_suspend);
            if !self.socket.is_empty() {
                frames.push(json!({"binary":true,"data":STANDARD.encode(&text)}));
            }
        }
        if done {
            let state = call(host, SSH, "ssh.state", json!({"handle":self.handle}));
            if state["status"] != 200
                || state["body"]["state"] != "connected"
                || body["code"] == -1
                || self.info.marked_for_suspend
            {
                return self.lost(host, dirty, frames);
            }
            self.info.terminal = Terminal::Closed;
            *dirty = true;
            frames.push(control(json!({"type":"closed"})));
        }
        json!({"frames":frames})
    }

    fn write_failed(&mut self, host: &dyn Host, dirty: &mut bool) -> Value {
        // A socket pause can cancel the RPC before SSH sees it. Keep the
        // session for reattachment without replaying input or changing size.
        if host.cancelled() {
            return json!({});
        }
        self.lost(host, dirty, Vec::new())
    }

    fn lost(&mut self, host: &dyn Host, dirty: &mut bool, mut frames: Vec<Value>) -> Value {
        self.close(host);
        self.info.terminal = Terminal::Lost;
        self.partial.clear();
        *dirty = true;
        if self.info.marked_for_suspend {
            self.suspend(host);
            json!({"frames":frames,"close":1001})
        } else {
            frames.push(control(json!({"type":"ssh-lost"})));
            json!({"frames":frames})
        }
    }

    pub(super) fn close_status(&mut self, host: &dyn Host) {
        if self.status_socket.is_empty() {
            return;
        }
        self.status_socket.clear();
        self.next_status = None;
        self.cleanup_unconfirmed |=
            call(host, TOOLS, "status.close", json!({"handle":self.handle}))["status"] != 200;
    }

    fn status(&mut self, host: &dyn Host, req: &Value) -> Value {
        match string(&req["event"]) {
            "close" => {
                self.close_status(host);
            }
            "message" => {
                if STANDARD
                    .decode(string(&req["data"]))
                    .is_ok_and(|v| v.len() > 1024)
                {
                    return close(1009);
                }
                return close(1008);
            }
            "poll" => {
                let now = Instant::now();
                if let Some(next) = self.next_status.filter(|t| *t > now) {
                    // Round up to avoid an extra poll just before the sample is due.
                    let ms = (next - now).as_nanos().div_ceil(1_000_000).min(1000);
                    return json!({"pollAfterMs":ms});
                }
                let mut response = call(host, TOOLS, "status.poll", json!({"handle":self.handle}));
                if response["status"] == 202 {
                    const RETRY: Duration = Duration::from_millis(100);
                    self.next_status = Some(Instant::now() + RETRY);
                    return json!({"pollAfterMs":RETRY.as_millis()});
                }
                self.next_status = Some(Instant::now() + Duration::from_secs(3));
                let mut sample = response["body"].take();
                if response["status"] != 200 || !sample["timestamp"].is_number() {
                    return frame(
                        json!({"type":"error","error":{"source":"remote-tools","operation":"status","code":"WORKSPACE_STATUS_UNAVAILABLE"}}),
                    );
                }
                if let Some(map) = sample.as_object_mut() {
                    map.retain(|name, _| {
                        matches!(
                            name.as_str(),
                            "timestamp"
                                | "cpuPercent"
                                | "memPercent"
                                | "swapPercent"
                                | "diskPercent"
                                | "memUsed"
                                | "memTotal"
                                | "swapUsed"
                                | "swapTotal"
                                | "diskUsed"
                                | "diskTotal"
                                | "netRxRate"
                                | "netTxRate"
                                | "osName"
                                | "cpuModel"
                                | "netInterface"
                                | "loadAvg"
                        )
                    });
                }
                return frame(json!({"type":"sample","sample":sample}));
            }
            _ => {}
        }
        json!({})
    }
}
