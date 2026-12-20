use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use std::time::SystemTime;
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::Instant,
};
use tokio_util::task::AbortOnDropHandle;

const EXPIRED: Problem = Problem(504, "SSH_STATUS_UNAVAILABLE");

#[derive(Default)]
pub(super) struct Terminals {
    shells: HashMap<String, Shell>,
    sample: Option<Sampling>,
}

// A sent channel-open request cannot be withdrawn. Keep one worker per
// connection until the peer confirms or the connection itself is closed.
// Dropping the receiver immediately cancels collection and discards any data.
struct Sampling {
    deadline: Instant,
    reply: Option<oneshot::Receiver<Response>>,
    task: JoinHandle<()>,
}

struct Shell {
    writer: ChannelWriteHalf<client::Msg>,
    output: mpsc::Receiver<Vec<u8>>,
    reader: Option<AbortOnDropHandle<i64>>,
    code: Option<i64>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Pty {
    term: String,
    rows: u32,
    cols: u32,
}

impl Pty {
    pub(crate) fn validate(&self) -> Result<(), Problem> {
        if self.term.is_empty()
            || self.term.len() > 128
            || self.term.contains(['\r', '\n', '\0'])
            || !valid_size(self.rows, self.cols)
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

fn valid_size(rows: u32, cols: u32) -> bool {
    (1..=4096).contains(&rows) && (1..=4096).contains(&cols)
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Request {
    shell: String,
    term: String,
    data: Option<String>,
    rows: u32,
    cols: u32,
}

impl Terminals {
    pub(super) async fn close(&mut self) {
        if let Some(job) = self.sample.take() {
            job.task.abort();
            let _ = job.task.await;
        }
        for (_, shell) in self.shells.drain() {
            shell.close().await
        }
    }

    // Both an independent shell.open and an optional shell on a fresh
    // connection wait for both replies before publishing a terminal ID.
    pub(super) async fn open(&mut self, client: &Client, request: &Pty) -> Result<String, Problem> {
        let mut ch = client.session(Purpose::Terminal).await?;
        let mut prelude = Vec::new();
        let open = async {
            ch.request_pty(true, &request.term, request.cols, request.rows, 0, 0, &[])
                .await
                .map_err(|_| CHANNEL)?;
            acknowledge(&mut ch, &mut prelude).await?;
            ch.request_shell(true).await.map_err(|_| CHANNEL)?;
            acknowledge(&mut ch, &mut prelude).await
        };
        if let Err(problem) = timeout(CHANNEL_WAIT, open).await.unwrap_or(Err(TIMEOUT)) {
            let _ = timeout(Duration::from_secs(1), ch.close()).await;
            return Err(problem);
        }
        let (read, writer) = ch.split();
        let (sender, output) = mpsc::channel(32);
        // A successful but unclaimed connection can expire without shell.close.
        let reader = AbortOnDropHandle::new(tokio::spawn(read_pty(read, sender, prelude)));
        let id = token();
        self.shells.insert(
            id.clone(),
            Shell {
                writer,
                output,
                reader: Some(reader),
                code: None,
            },
        );
        Ok(id)
    }

    pub(super) async fn call(
        &mut self,
        client: &Arc<Client>,
        method: &str,
        input: Value,
        host: &dyn Host,
    ) -> Response {
        if method == "status.close" {
            if let Some(job) = &mut self.sample {
                job.reply = None;
            }
            return Ok((200, json!({})));
        }
        if method == "status.poll" {
            if let Some(job) = &mut self.sample {
                if !job.task.is_finished() {
                    if Instant::now() >= job.deadline {
                        job.reply = None;
                        return Err(EXPIRED);
                    }
                    return Ok((202, json!({})));
                }
                let job = self.sample.take().ok_or(INTERNAL)?;
                job.task.await.map_err(|_| CHANNEL)?;
                if let Some(reply) = job.reply {
                    return reply.await.map_err(|_| CHANNEL)?;
                }
            }
            let deadline = Instant::now() + Duration::from_secs(3);
            let (mut sender, reply) = oneshot::channel();
            let client = client.clone();
            let task = tokio::spawn(async move {
                let response = sample(client, deadline, &mut sender).await;
                let _ = sender.send(response);
            });
            self.sample = Some(Sampling {
                deadline,
                reply: Some(reply),
                task,
            });
            return Ok((202, json!({})));
        }
        let request: Request = serde_json::from_value(input).map_err(|_| INVALID)?;
        if method == "shell.resize" && !valid_size(request.rows, request.cols) {
            return Err(INVALID);
        }
        if method == "shell.open" {
            let pty = Pty {
                term: if request.term.is_empty() {
                    "xterm-256color".into()
                } else {
                    request.term
                },
                rows: request.rows,
                cols: request.cols,
            };
            pty.validate()?;
            let id = self.open(client, &pty).await?;
            if host.request().cancelled() {
                if let Some(shell) = self.shells.remove(&id) {
                    shell.close().await;
                }
                return Err(CANCELLED);
            }
            return Ok((200, json!({"shell":id})));
        }
        if method == "shell.close" {
            if let Some(shell) = self.shells.remove(&request.shell) {
                shell.close().await
            }
            return Ok((200, json!({})));
        }
        let shell = self
            .shells
            .get_mut(&request.shell)
            .ok_or(Problem(404, "SSH_CHANNEL_FAILED"))?;
        let sent = match method {
            "shell.poll" => return shell.poll().await,
            "shell.input" => {
                let data = STANDARD
                    .decode(request.data.ok_or(INVALID)?)
                    .map_err(|_| INVALID)?;
                if data.len() > 1 << 20 {
                    return Err(INVALID);
                }
                timeout(CHANNEL_WAIT, shell.writer.data_bytes(data)).await
            }
            "shell.resize" => {
                timeout(
                    CHANNEL_WAIT,
                    shell.writer.window_change(request.cols, request.rows, 0, 0),
                )
                .await
            }
            _ => return Err(INVALID),
        };
        match sent {
            Ok(Ok(())) => Ok((200, json!({}))),
            Ok(Err(_)) => Err(CHANNEL),
            Err(_) => {
                if let Some(shell) = self.shells.remove(&request.shell) {
                    shell.close().await
                }
                Err(TIMEOUT)
            }
        }
    }
}

// russh sends channel requests asynchronously. Wait for both server replies
// so a rejected PTY or shell never produces a live handle.
async fn acknowledge(ch: &mut Session, prelude: &mut Vec<u8>) -> Result<(), Problem> {
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Success => return Ok(()),
            ChannelMsg::WindowAdjusted { .. } => {}
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }
                if prelude.len() + data.len() <= 128 << 10 =>
            {
                prelude.extend_from_slice(&data)
            }
            _ => return Err(CHANNEL),
        }
    }
    Err(CHANNEL)
}

// Bound unread output. Closing the shell always stops the reader even when
// a consumer has stopped polling a full queue.
async fn read_pty(mut read: ChannelReadHalf, send: mpsc::Sender<Vec<u8>>, prelude: Vec<u8>) -> i64 {
    if !prelude.is_empty() && send.send(prelude).await.is_err() {
        return -1;
    }
    let mut code = -1;
    while let Some(msg) = read.wait().await {
        match msg {
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                for bytes in data.chunks(32768) {
                    if send.send(bytes.to_vec()).await.is_err() {
                        return -1;
                    }
                }
            }
            ChannelMsg::ExitStatus { exit_status } => code = i64::from(exit_status),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    code
}

impl Shell {
    async fn close(mut self) {
        if let Some(task) = self.reader.take() {
            task.abort();
            let _ = task.await;
        }
        let _ = timeout(Duration::from_secs(1), self.writer.close()).await;
    }

    async fn poll(&mut self) -> Response {
        let mut data = Vec::new();
        while data.len() < 256 << 10 {
            let Ok(chunk) = self.output.try_recv() else {
                break;
            };
            data.extend_from_slice(&chunk);
        }
        if self
            .reader
            .as_ref()
            .is_some_and(AbortOnDropHandle::is_finished)
            && self.output.is_empty()
        {
            if let Some(task) = self.reader.take() {
                self.code = Some(task.await.unwrap_or(-1))
            }
        }
        let mut result = json!({"data":STANDARD.encode(data),"done":self.code.is_some()});
        if let Some(code) = self.code {
            result["code"] = json!(code)
        }
        Ok((200, result))
    }
}

const STATUS: &str = r#"export LC_ALL=C
printf '__OS__\n'; cat /etc/os-release
printf '__MODEL__\n'; awk -F: '/model name|Hardware|Processor/{print $2; exit}' /proc/cpuinfo
printf '__MEMORY__\n'; cat /proc/meminfo
printf '__DISK__\n'; df -kP /
printf '__CPU__\n'; head -n 1 /proc/stat
printf '__LOAD__\n'; cat /proc/loadavg
printf '__ROUTE__\n'; cat /proc/net/route
printf '__NET__\n'; cat /proc/net/dev"#;

async fn sample(
    client: Arc<Client>,
    deadline: Instant,
    sender: &mut oneshot::Sender<Response>,
) -> Response {
    const FAILED: Problem = Problem(502, "SSH_STATUS_UNAVAILABLE");
    if sender.is_closed() || Instant::now() >= deadline {
        return Err(EXPIRED);
    }
    // Do not race this future with cancellation or a timer: russh may have
    // sent OPEN already. A late confirmation still needs a matching CLOSE.
    let mut ch = client
        .handle
        .channel_open_session()
        .await
        .map_err(|_| CHANNEL)?;
    let collect = async {
        if Instant::now() >= deadline {
            return Err(EXPIRED);
        }
        ch.exec(true, STATUS).await.map_err(|_| FAILED)?;
        let mut stdout = Vec::new();
        let mut success = false;
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    if stdout.len() + data.len() > 128 << 10 {
                        return Err(FAILED);
                    }
                    stdout.extend_from_slice(&data)
                }
                ChannelMsg::ExitStatus { exit_status } => success = exit_status == 0,
                ChannelMsg::Close => break,
                ChannelMsg::Failure | ChannelMsg::ExitSignal { .. } => return Err(FAILED),
                _ => {}
            }
        }
        if !success {
            return Err(FAILED);
        }
        // A subscriber can retrieve this result much later than collection.
        let at = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| FAILED)?
            .as_millis() as u64;
        Ok((
            200,
            json!({"timestamp":at,"sample":String::from_utf8_lossy(&stdout)}),
        ))
    };
    let reply = tokio::select! {
        biased;
        _ = sender.closed() => Err(CANCELLED),
        result = tokio::time::timeout_at(deadline, collect) => result.unwrap_or(Err(EXPIRED)),
    };
    let _ = ch.close().await;
    reply
}
