//! The owner can interrupt a pending handshake even after russh has spawned
//! its transport task, without a deadline on the lifetime of a login.
use crate::{Client, Problem, INVALID};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::{
    future::Future,
    io,
    net::Ipv6Addr,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf},
    net::{lookup_host, TcpStream},
};
use tokio_socks::tcp::Socks5Stream;
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};
use zeroize::{Zeroize, Zeroizing};

pub(super) const FAILED: Problem = Problem(502, "SSH_CONNECTION_FAILED");

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ProxyKind {
    HttpConnect,
    Socks5,
}

#[derive(Deserialize)]
pub(super) struct Proxy {
    #[serde(rename = "type")]
    kind: ProxyKind,
    host: String,
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
}
impl Drop for Proxy {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
type Socket = Box<dyn Stream>;

pub(super) struct Wire {
    socket: Socket,
    closed: Pin<Box<WaitForCancellationFutureOwned>>,
}
impl Wire {
    fn check(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if self.closed.as_mut().poll(cx).is_ready() {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        Ok(())
    }
}

impl AsyncRead for Wire {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        self.check(cx)?;
        Pin::new(&mut self.socket).poll_read(cx, buf)
    }
}
impl AsyncWrite for Wire {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.check(cx)?;
        Pin::new(&mut self.socket).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.check(cx)?;
        Pin::new(&mut self.socket).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(cx)
    }
}

pub(super) fn hostname(name: &str, port: u16) -> Result<&str, Problem> {
    let name = name
        .strip_prefix('[')
        .and_then(|n| n.strip_suffix(']'))
        .unwrap_or(name);
    if port == 0
        || name.is_empty()
        || name.len() > 253
        || name.contains(['/', '\\', '?', '#', '@', '[', ']'])
        || name.chars().any(|c| c.is_whitespace() || c.is_control())
        || name.contains(':') && name.parse::<Ipv6Addr>().is_err()
    {
        return Err(INVALID);
    }
    Ok(name)
}

pub(super) fn io_error(err: io::Error) -> Problem {
    use io::ErrorKind::*;
    match err.kind() {
        ConnectionRefused => Problem(502, "SSH_CONNECTION_REFUSED"),
        ConnectionReset => Problem(502, "SSH_CONNECTION_RESET"),
        HostUnreachable | NetworkUnreachable => Problem(502, "SSH_HOST_UNREACHABLE"),
        TimedOut => Problem(502, "SSH_CONNECTION_TIMEOUT"),
        _ => FAILED,
    }
}

async fn tcp(name: &str, port: u16) -> Result<TcpStream, Problem> {
    let addrs: Vec<_> = lookup_host((name, port))
        .await
        .map_err(|_| Problem(502, "SSH_HOST_LOOKUP_FAILED"))?
        .collect();
    let stream = TcpStream::connect(addrs.as_slice())
        .await
        .map_err(io_error)?;
    stream.set_nodelay(true).map_err(io_error)?;
    Ok(stream)
}

// Preserve any bytes following the CONNECT headers: the SSH banner can be
// delivered by the proxy in the same packet as its HTTP response.
async fn tunnel(
    mut stream: TcpStream,
    proxy: &Proxy,
    host: &str,
    port: u16,
) -> Result<Socket, Problem> {
    let addr = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let mut request = Zeroizing::new(format!("CONNECT {addr} HTTP/1.1\r\nHost: {addr}\r\n"));
    if !proxy.username.is_empty() {
        let credentials = Zeroizing::new(format!("{}:{}", proxy.username, proxy.password));
        request.push_str("Proxy-Authorization: Basic ");
        STANDARD.encode_string(credentials.as_bytes(), &mut request);
        request.push_str("\r\n");
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(io_error)?;
    let mut reader = BufReader::new(stream);
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= 32768 {
            return Err(FAILED);
        }
        head.push(reader.read_u8().await.map_err(io_error)?);
    }
    let mut fields = head.split(|b| *b == b' ').take(2);
    if !matches!(fields.next(), Some(b"HTTP/1.0" | b"HTTP/1.1"))
        || !fields
            .next()
            .is_some_and(|v| v == b"200" || v.starts_with(b"200\r\n"))
    {
        return Err(FAILED);
    }
    Ok(Box::new(reader))
}

pub(super) async fn dial(
    jump: Option<&Client>,
    host: &str,
    port: u16,
    proxy: Option<&Proxy>,
    token: CancellationToken,
) -> Result<Wire, Problem> {
    let socket: Socket = if let Some(client) = jump {
        let ch = client
            .channel_open_direct_tcpip(host, port.into(), "127.0.0.1", 0)
            .await
            .map_err(|_| FAILED)?;
        Box::new(ch.into_stream())
    } else if let Some(proxy) = proxy {
        if proxy.username.len() > 512 || proxy.password.len() > 65536 {
            return Err(INVALID);
        }
        let stream = tcp(hostname(&proxy.host, proxy.port)?, proxy.port).await?;
        if matches!(proxy.kind, ProxyKind::HttpConnect) {
            tunnel(stream, proxy, host, port).await?
        } else {
            let stream = if proxy.username.is_empty() {
                Socks5Stream::connect_with_socket(stream, (host, port)).await
            } else {
                Socks5Stream::connect_with_password_and_socket(
                    stream,
                    (host, port),
                    &proxy.username,
                    &proxy.password,
                )
                .await
            }
            .map_err(|_| FAILED)?;
            Box::new(stream.into_inner())
        }
    } else {
        Box::new(tcp(host, port).await?)
    };
    Ok(Wire {
        socket,
        closed: Box::pin(token.cancelled_owned()),
    })
}
