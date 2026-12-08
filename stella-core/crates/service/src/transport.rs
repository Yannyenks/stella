//! Transports locaux : tube nommé (Windows), socket Unix (macOS, Linux), TCP local (tests).

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_stream::Stream;

pub const DEFAULT_PIPE: &str = r"\\.\pipe\stella-core";

/// Connexion d'un client sur le tube nommé.
#[cfg(windows)]
pub struct PipeConnection(tokio::net::windows::named_pipe::NamedPipeServer);

#[cfg(windows)]
impl tonic::transport::server::Connected for PipeConnection {
    type ConnectInfo = ();
    fn connect_info(&self) -> Self::ConnectInfo {}
}

#[cfg(windows)]
impl AsyncRead for PipeConnection {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

#[cfg(windows)]
impl AsyncWrite for PipeConnection {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

/// Flux des connexions entrantes sur le tube nommé.
///
/// La première instance est créée avec `first_pipe_instance` : si un autre processus possède déjà
/// ce nom (un autre stella-core, ou un programme qui tenterait de l'usurper), le démarrage échoue.
/// Les clients distants sont refusés (valeur par défaut de tokio).
#[cfg(windows)]
pub fn pipe_incoming(name: String) -> io::Result<impl Stream<Item = io::Result<PipeConnection>>> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let first = ServerOptions::new().first_pipe_instance(true).create(&name)?;
    Ok(async_stream::try_stream! {
        let mut server = first;
        loop {
            server.connect().await?;
            let connected = server;
            server = ServerOptions::new().create(&name)?;
            yield PipeConnection(connected);
        }
    })
}
