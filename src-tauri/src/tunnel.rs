//! Port forwarding, as `ssh -L`, `ssh -D` and `ssh -R`.
//!
//! Each tunnel has an SSH connection of its own, so it does not depend on any terminal tab.
//! Ports of this machine are bound to the loopback address only: other machines cannot use the tunnel.

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use crate::ssh::{self, ConnectError, Connection, Target};

pub enum Kind {
    /// `-L`: a port of this machine leads to `host:port`, reached from the server.
    Local { host: String, port: u16 },
    /// `-D`: a port of this machine is a SOCKS5 proxy; each connection names where the server must go.
    Dynamic,
    /// `-R`: `port` of the server leads to a port of this machine.
    Remote { port: u16 },
}

pub struct Tunnel {
    connection: Connection,
    /// Absent for `-R`: the server listens, and the connection itself receives what it forwards.
    listener: Option<TcpListener>,
    kind: Kind,
}

/// Takes the port and connects to the server. `local_port` is on this machine: the one that listens (`-L`, `-D`),
/// or the one that receives what the server forwards (`-R`). Nothing is forwarded to the server before `run`.
pub async fn open(mut target: Target, known_hosts_file: PathBuf, local_port: u16, mut kind: Kind) -> Result<Tunnel, ConnectError> {
    if let Kind::Remote { port } = &mut kind {
        target.reverse = Some(local_port);
        let connection = ssh::open(target, known_hosts_file).await?;
        // Limitation: bound to the loopback address of the server, like `ssh -R` without `GatewayPorts`.
        let asked = connection.tcpip_forward("localhost", (*port).into()).await;
        let given = asked
            .map_err(|_| ConnectError::other(format!("The server refused to listen on its port {port}: taken, or forwarding is disabled there")))?;
        // Port 0 lets the server pick: it then tells which one.
        *port = u16::try_from(given).ok().filter(|given| *given != 0).unwrap_or(*port);
        return Ok(Tunnel { connection, listener: None, kind });
    }
    // Bound first: a port already taken is reported without a round trip to the server.
    let listener = TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|error| ConnectError::other(format!("Cannot listen on local port {local_port}: {error}")))?;
    let connection = ssh::open(target, known_hosts_file).await?;
    Ok(Tunnel { connection, listener: Some(listener), kind })
}

impl Tunnel {
    /// Forwards until the SSH connection ends.
    /// Dropping the future frees the port and closes the forwarded connections.
    pub async fn run(self) {
        let connection = Arc::new(self.connection);
        let destination = match self.kind {
            Kind::Local { host, port } => Some((host, port)),
            Kind::Dynamic | Kind::Remote { .. } => None,
        };
        let mut links = JoinSet::new();
        let mut check = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                accepted = accept(self.listener.as_ref()) => {
                    if let Ok((socket, origin)) = accepted {
                        links.spawn(forward(Arc::clone(&connection), socket, origin, destination.clone()));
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

/// Without a listener (`-R`), nothing ever comes in on this side.
async fn accept(listener: Option<&TcpListener>) -> std::io::Result<(TcpStream, SocketAddr)> {
    match listener {
        Some(listener) => listener.accept().await,
        None => std::future::pending().await,
    }
}

/// One forwarded connection, to `destination` or to what the SOCKS client asks for.
/// A destination the server cannot reach simply closes the local socket.
async fn forward(connection: Arc<Connection>, mut socket: TcpStream, origin: SocketAddr, destination: Option<(String, u16)>) {
    let asked = destination.is_none();
    let wanted = match destination {
        Some(fixed) => Some(fixed),
        None => socks_request(&mut socket).await.ok(),
    };
    let Some((host, port)) = wanted else { return };
    let opened = connection.channel_open_direct_tcpip(host, port.into(), origin.ip().to_string(), origin.port().into()).await;
    if asked {
        // SOCKS5 reply: succeeded (0) or connection refused (5), with an empty bound address.
        let status = if opened.is_ok() { 0 } else { 5 };
        if socket.write_all(&[5, status, 0, 1, 0, 0, 0, 0, 0, 0]).await.is_err() {
            return;
        }
    }
    if let Ok(channel) = opened {
        let _ = tokio::io::copy_bidirectional(&mut socket, &mut channel.into_stream()).await;
    }
}

/// Reads a SOCKS5 greeting and its CONNECT request (RFC 1928); returns where the client wants to go.
/// Limitation: no authentication (the port is on the loopback address), no BIND, no UDP, no SOCKS4.
async fn socks_request(socket: &mut TcpStream) -> std::io::Result<(String, u16)> {
    let refuse = |reason: &str| std::io::Error::other(reason.to_string());
    let mut greeting = [0u8; 2];
    socket.read_exact(&mut greeting).await?;
    if greeting[0] != 5 {
        return Err(refuse("not SOCKS5"));
    }
    let mut methods = vec![0u8; greeting[1].into()];
    socket.read_exact(&mut methods).await?;
    socket.write_all(&[5, 0]).await?;

    let mut request = [0u8; 4];
    socket.read_exact(&mut request).await?;
    let host = match (request[1], request[3]) {
        (1, 1) => {
            let mut address = [0u8; 4];
            socket.read_exact(&mut address).await?;
            Ipv4Addr::from(address).to_string()
        }
        (1, 3) => {
            let length = socket.read_u8().await?;
            let mut name = vec![0u8; length.into()];
            socket.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| refuse("invalid host name"))?
        }
        (1, 4) => {
            let mut address = [0u8; 16];
            socket.read_exact(&mut address).await?;
            Ipv6Addr::from(address).to_string()
        }
        (command, _) => {
            // Command not supported (7) or address type not supported (8).
            socket.write_all(&[5, if command == 1 { 8 } else { 7 }, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            return Err(refuse("unsupported request"));
        }
    };
    Ok((host, socket.read_u16().await?))
}

#[cfg(test)]
mod tests {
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
            reverse: None,
        }
    }

    /// A known_hosts file that already trusts the test server on `port`.
    fn trusting(port: u16, test: &str) -> PathBuf {
        let file = std::env::temp_dir().join(format!("amarre-{}-tunnel-{test}", std::process::id()));
        let _ = std::fs::remove_file(&file);
        russh::keys::known_hosts::learn_known_hosts_path("127.0.0.1", port, testserver::host_key().public_key(), &file).unwrap();
        file
    }

    async fn read(socket: &mut TcpStream, length: usize) -> Vec<u8> {
        let mut bytes = vec![0; length];
        socket.read_exact(&mut bytes).await.unwrap();
        bytes
    }

    #[tokio::test]
    async fn a_local_port_reaches_the_destination_through_the_server() {
        let server = testserver::start(0, testserver::tree(&[])).await;
        let file = std::env::temp_dir().join(format!("amarre-{}-tunnel", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let local = || Kind::Local { host: "db.internal".into(), port: 5432 };

        // Port 0: the system picks a free one. An unknown host key is refused, as for a terminal.
        let Err(ConnectError::UnknownHost { fingerprint, .. }) = open(target(server, None), file.clone(), 0, local()).await else {
            panic!("an unknown host must be refused");
        };
        let tunnel = open(target(server, Some(fingerprint)), file.clone(), 0, local()).await.expect("trusted host");
        let port = tunnel.listener.as_ref().unwrap().local_addr().unwrap().port();

        // The port is taken for as long as the tunnel lives.
        assert!(matches!(open(target(server, None), file.clone(), port, local()).await, Err(ConnectError::Other { .. })));

        let running = tokio::spawn(tunnel.run());
        // The test server names the destination it was asked for, then echoes.
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"ping").await.unwrap();
        assert_eq!(read(&mut client, "db.internal:5432\nping".len()).await, b"db.internal:5432\nping");

        // Stopping the tunnel frees the port.
        running.abort();
        let _ = running.await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        let _ = std::fs::remove_file(&file);
    }

    #[tokio::test]
    async fn a_socks_client_chooses_where_the_server_goes() {
        let server = testserver::start(0, testserver::tree(&[])).await;
        let tunnel = open(target(server, None), trusting(server, "socks"), 0, Kind::Dynamic).await.unwrap();
        let port = tunnel.listener.as_ref().unwrap().local_addr().unwrap().port();
        tokio::spawn(tunnel.run());

        // Greeting without authentication, then CONNECT to a host name.
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(&[5, 1, 0]).await.unwrap();
        assert_eq!(read(&mut client, 2).await, [5, 0]);
        client.write_all(&[5, 1, 0, 3, 11]).await.unwrap();
        client.write_all(b"db.internal").await.unwrap();
        client.write_all(&5432u16.to_be_bytes()).await.unwrap();
        assert_eq!(read(&mut client, 10).await, [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
        client.write_all(b"ping").await.unwrap();
        assert_eq!(read(&mut client, "db.internal:5432\nping".len()).await, b"db.internal:5432\nping");

        // BIND is not offered: the reply says so.
        let mut other = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        other.write_all(&[5, 1, 0, 5, 2, 0, 1]).await.unwrap();
        assert_eq!(read(&mut other, 4).await, [5, 0, 5, 7]);
    }

    #[tokio::test]
    async fn a_port_of_the_server_reaches_this_machine() {
        // What the tunnel must lead to: a service of this machine that answers and echoes.
        let service = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let local_port = service.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut socket, _) = service.accept().await.unwrap();
            socket.write_all(b"local:").await.unwrap();
            let (mut incoming, mut outgoing) = socket.split();
            let _ = tokio::io::copy(&mut incoming, &mut outgoing).await;
        });

        let server = testserver::start(0, testserver::tree(&[])).await;
        let tunnel = open(target(server, None), trusting(server, "remote"), local_port, Kind::Remote { port: 0 }).await.unwrap();
        let Kind::Remote { port } = tunnel.kind else { panic!("remote tunnel expected") };
        assert_ne!(port, 0, "the server tells which port it picked");
        tokio::spawn(tunnel.run());

        // The test server listens on this machine too: its port stands for the one of a real server.
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(b"ping").await.unwrap();
        assert_eq!(read(&mut client, 10).await, b"local:ping");
    }
}
