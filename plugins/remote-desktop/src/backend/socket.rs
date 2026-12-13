use crate::{connection, gateway, rdp, resolve, Grant, Identity, Service, MAX_PEERS};
use base64::{engine::general_purpose::STANDARD, Engine};
use nexus_plugin::Host;
use serde_json::{json, Value};
use std::{
    io::{self, ErrorKind::InvalidData},
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
    runtime::Handle,
    sync::{mpsc, OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
    time::timeout,
};

pub const MAX_FRAME: usize = 2 << 20;
const MAX_QUEUE: usize = 4 << 20;
const MAX_POLL: usize = 1 << 20;
const MAX_OUTPUT_FRAMES: usize = 512;

// A cancelled lookup can outlive its runtime. Keep its permit in the
// blocking call itself so repeated stops cannot accumulate resolver threads.
static LOOKUPS: Semaphore = Semaphore::const_new(MAX_PEERS);

pub(super) async fn addresses(
    endpoint: impl ToSocketAddrs + Send + 'static,
) -> io::Result<Vec<SocketAddr>> {
    let permit = LOOKUPS.acquire().await.map_err(io::Error::other)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        endpoint.to_socket_addrs().map(Iterator::collect)
    })
    .await?
}

pub async fn connect(host: &str, port: u16) -> io::Result<TcpStream> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return TcpStream::connect((ip, port)).await;
    }
    let targets = addresses((host.to_owned(), port)).await?;
    TcpStream::connect(targets.as_slice()).await
}

struct Packet {
    bytes: Vec<u8>,
    _permit: OwnedSemaphorePermit,
}

struct Output {
    queue: mpsc::Sender<Packet>,
    budget: Arc<Semaphore>,
}

impl Output {
    async fn send(&self, bytes: Vec<u8>) -> io::Result<()> {
        if bytes.len() > MAX_FRAME {
            return Err(InvalidData.into());
        }
        let permit = self
            .budget
            .clone()
            .acquire_many_owned(bytes.len() as u32)
            .await
            .map_err(io::Error::other)?;
        self.queue
            .send(Packet {
                bytes,
                _permit: permit,
            })
            .await
            .map_err(io::Error::other)
    }
}

pub struct Peer {
    pub last_contact: Instant,
    session: String,
    gateway: bool,
    ready: bool,
    ping: Option<Vec<u8>>,
    input: mpsc::Sender<Packet>,
    budget: Arc<Semaphore>,
    output: mpsc::Receiver<Packet>,
    pending: Option<Packet>,
    task: JoinHandle<io::Result<()>>,
}

impl Service {
    pub fn socket(&mut self, host: &dyn Host, req: Value) -> Value {
        let id = req["id"].as_str().unwrap_or_default();
        if req["event"] == "open" {
            return match self.attach(host, id, &req) {
                Ok(()) => json!({}),
                Err(code) => json!({"close":code}),
            };
        }
        let Some(peer) = self
            .peers
            .get_mut(id)
            .filter(|p| req["session"] == p.session)
        else {
            return json!({"close":1008});
        };
        peer.last_contact = Instant::now();
        let mut result = match req["event"].as_str() {
            Some("message") => peer.message(&req),
            Some("poll") => peer.poll(),
            Some("close") => json!({}),
            _ => json!({"close":1008}),
        };
        let finished = req["event"] == "poll"
            && result.get("frames").is_none()
            && peer.task.is_finished()
            && peer.output.is_empty();
        if finished || req["event"] == "close" || result.get("close").is_some() {
            let clean = peer.stop(&self.runtime);
            if finished {
                result = json!({"close":if clean {1000} else {1011}});
            }
            self.peers.remove(id);
        }
        result
    }

    fn attach(&mut self, host: &dyn Host, id: &str, req: &Value) -> Result<(), u16> {
        let token = req["query"]["ticket"].as_str().ok_or(1008u16)?;
        let grant = self.grants.get(token).ok_or(1008u16)?;
        if id.is_empty()
            || self.peers.contains_key(id)
            || req["path"] != "/desktop"
            || req["query"].as_object().map(|m| m.len()) != Some(1)
            || req["session"] != grant.session
            || req["origin"] != grant.origin
        {
            return Err(1008);
        }
        let grant = self.grants.remove(token).ok_or(1008u16)?;
        if grant.expires <= Instant::now() {
            return Err(1008);
        }
        if self.peers.len() >= MAX_PEERS {
            return Err(1013);
        }
        let current = connection(host, &grant.profile.id).ok_or(1011u16)?;
        if current != grant.profile {
            return Err(1011);
        }
        let gateway = grant.gateway.is_some();
        let login = if gateway {
            resolve(host, &current).ok_or(1011u16)?
        } else {
            Identity::default()
        };
        // Profile and gateway lookups may outlive the WebSocket open.
        if host.cancelled() || grant.expires <= Instant::now() {
            return Err(1008);
        }
        let (input, rx) = mpsc::channel(128);
        let (queue, output) = mpsc::channel(MAX_OUTPUT_FRAMES);
        let tx = Output {
            queue,
            budget: Arc::new(Semaphore::new(MAX_QUEUE)),
        };
        let session = grant.session.clone();
        let task = self.runtime.spawn(bridge(grant, login, rx, tx));
        self.peers.insert(
            id.to_owned(),
            Peer {
                last_contact: Instant::now(),
                session,
                gateway,
                ready: !gateway,
                ping: None,
                input,
                output,
                pending: None,
                task,
                budget: Arc::new(Semaphore::new(if gateway { 1 << 20 } else { MAX_QUEUE })),
            },
        );
        Ok(())
    }
}

impl Peer {
    #[cfg(test)]
    pub fn finished(&self) -> bool {
        self.task.is_finished()
    }

    #[cfg(test)]
    pub fn queued(&self) -> usize {
        self.output.len()
    }

    pub fn stop(&mut self, rt: &Handle) -> bool {
        self.task.abort();
        matches!(rt.block_on(&mut self.task), Ok(Ok(())))
    }

    fn message(&mut self, req: &Value) -> Value {
        // An EOF can race the last input. Let polls drain the remaining
        // output and report the actual worker result.
        if self.input.is_closed() {
            return json!({});
        }
        let Ok(data) = STANDARD.decode(req["data"].as_str().unwrap_or_default()) else {
            return json!({"close":1003});
        };
        if data.len() > MAX_FRAME {
            return json!({"close":1009});
        }
        if req["binary"].as_bool().unwrap_or(false) == self.gateway
            || self.gateway && std::str::from_utf8(&data).is_err()
        {
            return json!({"close":1003});
        }
        if data.is_empty() || !self.ready {
            return json!({});
        }
        if self.gateway && data.starts_with(b"0.,") {
            // Coalesce heartbeats without competing with display traffic.
            if gateway::is_ping(&data) {
                self.ping = Some(data);
            }
            return json!({});
        }
        let Ok(permit) = self
            .budget
            .clone()
            .try_acquire_many_owned(data.len() as u32)
        else {
            return if self.input.is_closed() {
                json!({})
            } else {
                json!({"close":1013})
            };
        };
        match self.input.try_send(Packet {
            bytes: data,
            _permit: permit,
        }) {
            Err(mpsc::error::TrySendError::Full(_)) if !self.input.is_closed() => {
                json!({"close":1013})
            }
            Ok(())
            | Err(mpsc::error::TrySendError::Closed(_) | mpsc::error::TrySendError::Full(_)) => {
                json!({})
            }
        }
    }

    // Backpressure stays on the network reader. Poll hands off whole messages,
    // draining all output before reporting EOF or the final protocol error.
    fn poll(&mut self) -> Value {
        let mut size = 0;
        let mut frames = Vec::new();
        while let Some(packet) = self.pending.take().or_else(|| self.output.try_recv().ok()) {
            if !frames.is_empty() && size + packet.bytes.len() > MAX_POLL {
                self.pending = Some(packet);
                break;
            }
            size += packet.bytes.len();
            frames.push(json!({"data":STANDARD.encode(packet.bytes),"binary":!self.gateway}));
            // Bound JSON envelope overhead even if a fast reader keeps
            // refilling the channel with tiny PDUs while this call drains it.
            if frames.len() == MAX_OUTPUT_FRAMES {
                break;
            }
        }
        if let Some(ping) = self.ping.take() {
            frames.push(json!({"data":STANDARD.encode(ping),"binary":false}));
        }
        if !frames.is_empty() {
            // The first gateway frame delivers the tunnel ID.
            self.ready = true;
            return json!({"frames":frames});
        }
        json!({})
    }
}

async fn bridge(
    g: Grant,
    login: Identity,
    mut input: mpsc::Receiver<Packet>,
    output: Output,
) -> io::Result<()> {
    let mut early = false;
    let is_gateway = g.gateway.is_some();
    let is_rdp = !is_gateway && g.profile.protocol == "rdp";
    let stream = timeout(Duration::from_secs(20), async {
        let (host, port) = match &g.gateway {
            Some((host, port)) => (host, *port),
            None => (&g.profile.host, g.profile.port),
        };
        let raw = connect(host, port).await?;
        let stream: Box<dyn Stream> = if is_gateway {
            let mut stream = BufReader::with_capacity(64 << 10, raw);
            let id = gateway::handshake(&mut stream, &g, login).await?;
            output.send(id).await?;
            Box::new(stream)
        } else if is_rdp {
            let first = input.recv().await.ok_or(InvalidData)?;
            let (stream, reply, hybrid_ex) = rdp::open(raw, &g, &first.bytes).await?;
            early = hybrid_ex;
            output.send(reply).await?;
            Box::new(stream)
        } else {
            Box::new(raw)
        };
        Ok::<_, io::Error>(stream)
    })
    .await??;
    let (mut reader, mut writer) = tokio::io::split(stream);
    let transmit = async {
        while let Some(packet) = input.recv().await {
            timeout(Duration::from_secs(30), async {
                writer.write_all(&packet.bytes).await?;
                writer.flush().await
            })
            .await??;
        }
        Ok(())
    };
    let receive = async {
        if is_rdp {
            let mut reader = BufReader::with_capacity(64 << 10, reader);
            while let Some(frame) = rdp::frame(&mut reader, &mut early).await? {
                output.send(frame).await?;
            }
            Ok(())
        } else {
            forward(&mut reader, &output, is_gateway).await
        }
    };
    // Both halves belong to this one task. Returning or aborting drops both.
    tokio::select! { res=transmit=>res,res=receive=>res }
}

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

async fn forward(
    reader: &mut (impl AsyncRead + Unpin),
    output: &Output,
    text: bool,
) -> io::Result<()> {
    let mut buffer = vec![0; 64 << 10];
    let mut instructions = gateway::Instructions::default();
    loop {
        let limit = buffer.len().min(instructions.capacity());
        let n = reader.read(&mut buffer[..limit]).await?;
        if n == 0 {
            return instructions.finish();
        }
        if !text {
            output.send(buffer[..n].to_vec()).await?;
        } else if let Some(bytes) = instructions.push(&buffer[..n])? {
            output.send(bytes).await?;
        }
    }
}
