//! Local port forwarding, as `ssh -L`: a port of this machine leads to an address reached from the server.
//!
//! Each tunnel has an SSH connection of its own, so it does not depend on any terminal tab.
//! The port is bound to the loopback address only: other machines cannot use the tunnel.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use crate::ssh::{self, ConnectError, Connection, Target};

pub struct Tunnel {
    connection: Connection,
    listener: TcpListener,
}

/// Takes the local port, then connects to the server. Nothing is forwarded before `run`.
pub async fn open(target: Target, known_hosts_file: PathBuf, local_port: u16) -> Result<Tunnel, ConnectError> {
    // Bound first: a port already taken is reported without a round trip to the server.
    let listener = TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|error| ConnectError::other(format!("Cannot listen on local port {local_port}: {error}")))?;
    let connection = ssh::open(target, known_hosts_file).await?;
    Ok(Tunnel { connection, listener })
}

impl Tunnel {
    /// Forwards every connection made to the local port, until the SSH connection ends.
    /// Dropping the future frees the port and closes the forwarded connections.
    pub async fn run(self, remote_host: String, remote_port: u16) {
        let connection = Arc::new(self.connection);
        let mut links = JoinSet::new();
        let mut check = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                accepted = self.listener.accept() => {
                    if let Ok((socket, origin)) = accepted {
                        links.spawn(forward(Arc::clone(&connection), socket, origin, remote_host.clone(), remote_port));
                    }
                }
                _ = check.tick() => {
                    if connection.is_closed() {
                        return;
                    }
                    while links.try_join_next().is_some() {}
                }
            }
        }
    }
}

/// One forwarded connection. A destination the server cannot reach simply closes the local socket.
async fn forward(connection: Arc<Connection>, mut socket: TcpStream, origin: SocketAddr, host: String, port: u16) {
    let opened = connection.channel_open_direct_tcpip(host, port.into(), origin.ip().to_string(), origin.port().into()).await;
    if let Ok(channel) = opened {
        let _ = tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await;
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::ssh::Auth;
    use crate::testserver;

    fn target(port: u16, trust_fingerprint: Option<String>) -> Target {
        Target {
            host: "127.0.0.1".into(),
            port,
            user: "test".into(),
            auth: Auth::Password { password: testserver::PASSWORD.into() },
            trust_fingerprint,
            answers: Vec::new(),
            via: None,
        }
    }

    #[tokio::test]
    async fn a_local_port_reaches_the_destination_through_the_server() {
        let server = testserver::start(0, testserver::tree(&[])).await;
        let file = std::env::temp_dir().join(format!("amarre-{}-tunnel", std::process::id()));
        let _ = std::fs::remove_file(&file);

        // Port 0: the system picks a free one. An unknown host key is refused, as for a terminal.
        let Err(ConnectError::UnknownHost { fingerprint, .. }) = open(target(server, None), file.clone(), 0).await else {
            panic!("an unknown host must be refused");
        };
        let tunnel = open(target(server, Some(fingerprint)), file.clone(), 0).await.expect("trusted host");
        let port = tunnel.listener.local_addr().unwrap().port();

        // The port is taken for as long as the tunnel lives.
        assert!(matches!(open(target(server, None), file.clone(), port).await, Err(ConnectError::Other { .. })));

        let running = tokio::spawn(tunnel.run("db.internal".into(), 5432));
        // The test server names the destination it was asked for, then echoes.
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"ping").await.unwrap();
        let mut answer = vec![0; "db.internal:5432\nping".len()];
        client.read_exact(&mut answer).await.unwrap();
        assert_eq!(answer, b"db.internal:5432\nping");

        // Stopping the tunnel frees the port.
        running.abort();
        let _ = running.await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        let _ = std::fs::remove_file(&file);
    }
}
