use super::{Client, Config, FileResult, SftpSession, CHANNEL, IDLE};
use std::{
    future::Future,
    io,
    ops::Deref,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::oneshot,
    time::timeout,
};

pub(in crate::protocol) struct Session {
    _interrupt: oneshot::Sender<()>,
    fs: SftpSession,
}

impl Deref for Session {
    type Target = SftpSession;
    fn deref(&self) -> &Self::Target {
        &self.fs
    }
}

// The SFTP client queues its close behind pending writes. A peer that stops
// accepting data can block this queue indefinitely. Dropping Session wakes
// that write, which also stops the library's read loop and drops ChannelStream.
struct Interruptible<S> {
    io: S,
    stop: oneshot::Receiver<()>,
}

impl<S: AsyncRead + Unpin> AsyncRead for Interruptible<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Interruptible<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.stop.is_terminated() || Pin::new(&mut self.stop).poll(cx).is_ready() {
            return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
        }
        Pin::new(&mut self.io).poll_write(cx, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.stop.is_terminated() || Pin::new(&mut self.stop).poll(cx).is_ready() {
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

impl Session {
    pub(super) async fn start<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        io: S,
    ) -> FileResult<Self> {
        let (interrupt, stop) = oneshot::channel();
        // Each RPC opens a range and closes it afterwards. Avoid fetching a
        // speculative queue of subsequent ranges on every short request.
        let config = Config {
            request_timeout_secs: IDLE.as_secs(),
            max_concurrent_reads: 1,
            ..Config::default()
        };
        let fs = timeout(
            IDLE,
            SftpSession::new_with_config(Interruptible { io, stop }, config),
        )
        .await
        .map_err(|_| CHANNEL)?
        .map_err(|_| CHANNEL)?;
        Ok(Self {
            _interrupt: interrupt,
            fs,
        })
    }
}

// Until into_stream() takes ownership, a canceled subsystem request also
// needs to close its SSH channel. No other channel on this client is touched.
struct Opening(Option<crate::protocol::Session>);

impl Drop for Opening {
    fn drop(&mut self) {
        if let Some(channel) = self.0.take() {
            drop(channel.into_stream());
        }
    }
}

pub(in crate::protocol) async fn open(client: &Client) -> FileResult<Session> {
    let mut pending = Opening(Some(client.session(crate::protocol::Purpose::Files).await?));
    let channel = pending.0.as_ref().ok_or(CHANNEL)?;
    timeout(IDLE, channel.request_subsystem(true, "sftp"))
        .await
        .map_err(|_| CHANNEL)?
        .map_err(|_| CHANNEL)?;
    Session::start(pending.0.take().ok_or(CHANNEL)?.into_stream()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn stalled_writer_is_interrupted_before_channel_shutdown() {
        let (io, _peer) = tokio::io::duplex(1);
        let (sender, stop) = oneshot::channel();
        let mut writer = Interruptible { io, stop };
        writer.write_all(b"x").await.unwrap();
        let pending = writer.write_all(b"y");
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending=>panic!("write should be blocked by the full pipe"),
            _ = std::future::ready(())=>{}
        }
        drop(sender);
        let error = timeout(IDLE, pending).await.unwrap().unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    }
}
