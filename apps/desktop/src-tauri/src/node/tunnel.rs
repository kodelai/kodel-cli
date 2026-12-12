//! The tunnel to a forwarded port of a workspace on a node on another machine (TASK-WS, `docs/workspaces.md`,
//! "Ports"). A forward is reached at `ws-<id>.localhost:<port>`, a name of the node's own machine; from here the app
//! listens on a port of this machine's loopback, and each connection a browser opens to it is carried, byte for
//! byte, through an upgrade of `GET /v1/projects/{id}/forwards/{forward}/tunnel` with the device's credential. The
//! browser still logs in to the forward with its one-time link: the tunnel only carries the bytes, and only to that
//! one forward.

use std::collections::HashMap;
use std::sync::Mutex;

use reqwest::header::{AUTHORIZATION, CONNECTION, HeaderValue, UPGRADE};
use tokio::net::TcpListener;

use crate::error::{CommandError, NODE_REQUEST_INVALID, NODE_UNREACHABLE};
use crate::node::remote::{Address, describe, http};

/// The word of the upgrade, as the node takes it.
pub const TUNNEL_PROTOCOL: &str = "kodel-tunnel";

/// The open tunnels, by node, project and forward: the port each listens on and the task that accepts.
#[derive(Default)]
pub struct Tunnels {
    open: Mutex<HashMap<String, (u16, tokio::task::AbortHandle)>>,
}

/// A project's id on a node and a forward's id, as the node makes them: nothing that could change the path.
pub fn check_ids(project: &str, forward: &str) -> Result<(), CommandError> {
    let project_ok = !project.is_empty()
        && project.len() <= 80
        && project.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_' || b == b'.'
        })
        && !project.starts_with('.');
    let forward_ok = forward.len() == 32
        && forward
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if project_ok && forward_ok {
        Ok(())
    } else {
        Err(CommandError::new(
            NODE_REQUEST_INVALID,
            "not the id of a project and of a forwarded port",
        ))
    }
}

impl Tunnels {
    /// The port of this machine's loopback that leads to the forward, opened the first time it is asked for.
    pub async fn open(
        &self,
        address: Address,
        credential: String,
        project: &str,
        forward: &str,
    ) -> Result<u16, CommandError> {
        check_ids(project, forward)?;
        let key = format!("{}/{project}/{forward}", address.origin());
        if let Some((port, task)) = self.open.lock().map_err(poisoned)?.get(&key)
            && !task.is_finished()
        {
            return Ok(*port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| {
            CommandError::new(
                NODE_UNREACHABLE,
                format!("no local port for the tunnel: {e}"),
            )
        })?;
        let port = listener
            .local_addr()
            .map_err(|e| CommandError::new(NODE_UNREACHABLE, e.to_string()))?
            .port();
        let target = address.url(&format!("/v1/projects/{project}/forwards/{forward}/tunnel"));
        let task = tokio::spawn(async move {
            while let Ok((mut browser, _)) = listener.accept().await {
                let target = target.clone();
                let credential = credential.clone();
                tokio::spawn(async move {
                    if let Ok(mut node) = connect(&target, &credential).await {
                        let _ = tokio::io::copy_bidirectional(&mut browser, &mut node).await;
                    }
                });
            }
        })
        .abort_handle();
        self.open
            .lock()
            .map_err(poisoned)?
            .insert(key, (port, task));
        Ok(port)
    }

    /// The port of this machine's loopback that leads to the forward of a node reached at a unix socket of this
    /// machine (a node on a server reached through SSH, `ssh_tunnel.rs`): the same upgrade, over the socket, with no
    /// credential (the socket signs in its user as the person, as the node's own socket does).
    pub async fn open_socket(
        &self,
        socket: std::path::PathBuf,
        project: &str,
        forward: &str,
    ) -> Result<u16, CommandError> {
        check_ids(project, forward)?;
        let key = format!("{}/{project}/{forward}", socket.display());
        if let Some((port, task)) = self.open.lock().map_err(poisoned)?.get(&key)
            && !task.is_finished()
        {
            return Ok(*port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| {
            CommandError::new(
                NODE_UNREACHABLE,
                format!("no local port for the tunnel: {e}"),
            )
        })?;
        let port = listener
            .local_addr()
            .map_err(|e| CommandError::new(NODE_UNREACHABLE, e.to_string()))?
            .port();
        let path = format!("/v1/projects/{project}/forwards/{forward}/tunnel");
        let task = tokio::spawn(async move {
            while let Ok((mut browser, _)) = listener.accept().await {
                let (socket, path) = (socket.clone(), path.clone());
                tokio::spawn(async move {
                    if let Ok(mut node) = connect_socket(&socket, &path).await {
                        let _ = tokio::io::copy_bidirectional(&mut browser, &mut node).await;
                    }
                });
            }
        })
        .abort_handle();
        self.open
            .lock()
            .map_err(poisoned)?
            .insert(key, (port, task));
        Ok(port)
    }

    /// Ends every tunnel (the app quits, or the node is forgotten).
    pub fn close_all(&self) {
        if let Ok(mut open) = self.open.lock() {
            for (_, (_, task)) in open.drain() {
                task.abort();
            }
        }
    }
}

fn poisoned<T>(_: T) -> CommandError {
    CommandError::new(NODE_UNREACHABLE, "the tunnels are unreadable")
}

/// One connection through the node: the upgrade of the tunnel's route, with the device's credential.
async fn connect(target: &str, credential: &str) -> Result<reqwest::Upgraded, CommandError> {
    let mut bearer = HeaderValue::from_str(&format!("Bearer {credential}")).map_err(|_| {
        CommandError::new(
            NODE_REQUEST_INVALID,
            "the stored credential is not a header value",
        )
    })?;
    bearer.set_sensitive(true);
    let response = http()?
        .get(target)
        .header(AUTHORIZATION, bearer)
        .header(CONNECTION, "Upgrade")
        .header(UPGRADE, TUNNEL_PROTOCOL)
        .send()
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, describe(&e)))?;
    if response.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS {
        return Err(CommandError::new(
            NODE_UNREACHABLE,
            format!("the node refused the tunnel ({})", response.status()),
        ));
    }
    response
        .upgrade()
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, describe(&e)))
}

/// One connection through a node at a unix socket: the upgrade of the tunnel's route, written by hand.
#[cfg(unix)]
async fn connect_socket(
    socket: &std::path::Path,
    path: &str,
) -> Result<tokio::net::UnixStream, CommandError> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::UnixStream::connect(socket)
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, format!("the node's socket: {e}")))?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: {TUNNEL_PROTOCOL}\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, e.to_string()))?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 16 * 1024
            || stream
                .read(&mut byte)
                .await
                .map_err(|e| CommandError::new(NODE_UNREACHABLE, e.to_string()))?
                == 0
        {
            return Err(CommandError::new(
                NODE_UNREACHABLE,
                "the node ended the tunnel before it answered",
            ));
        }
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head);
    if !status.starts_with("HTTP/1.1 101") {
        let line = status.lines().next().unwrap_or_default().to_owned();
        return Err(CommandError::new(
            NODE_UNREACHABLE,
            format!("the node refused the tunnel ({line})"),
        ));
    }
    Ok(stream)
}

#[cfg(not(unix))]
async fn connect_socket(
    _socket: &std::path::Path,
    _path: &str,
) -> Result<tokio::net::TcpStream, CommandError> {
    Err(CommandError::new(NODE_UNREACHABLE, "no unix sockets here"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A node that takes the tunnel's upgrade when it carries the device's credential, then echoes the bytes.
    async fn fake_node() -> (u16, tokio::sync::mpsc::UnboundedReceiver<String>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (seen, heads) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let seen = seen.clone();
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    let mut byte = [0u8; 1];
                    while !head.ends_with(b"\r\n\r\n") {
                        if socket.read(&mut byte).await.unwrap_or(0) == 0 {
                            return;
                        }
                        head.push(byte[0]);
                    }
                    let text = String::from_utf8_lossy(&head).to_lowercase();
                    let _ = seen.send(text.clone());
                    if !text.contains("authorization: bearer cred")
                        || !text.contains("upgrade: kodel-tunnel")
                    {
                        let _ = socket
                            .write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n")
                            .await;
                        return;
                    }
                    let _ = socket
                        .write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: kodel-tunnel\r\n\r\n")
                        .await;
                    let (mut read, mut write) = socket.split();
                    let _ = tokio::io::copy(&mut read, &mut write).await;
                });
            }
        });
        (port, heads)
    }

    #[tokio::test]
    async fn tws_the_tunnel_carries_bytes_to_the_node_with_the_credential() {
        let (port, mut heads) = fake_node().await;
        let address = Address::parse(&format!("http://127.0.0.1:{port}")).unwrap();
        let tunnels = Tunnels::default();
        let forward = "a".repeat(32);
        let local = tunnels
            .open(address.clone(), "cred".into(), "etude", &forward)
            .await
            .unwrap();
        // The same forward is one tunnel.
        assert_eq!(
            tunnels
                .open(address, "cred".into(), "etude", &forward)
                .await
                .unwrap(),
            local
        );
        let mut browser = tokio::net::TcpStream::connect(("127.0.0.1", local))
            .await
            .unwrap();
        browser.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
        let mut back = vec![0u8; 18];
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            browser.read_exact(&mut back),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&back, b"GET / HTTP/1.1\r\n\r\n");
        let head = heads.recv().await.unwrap();
        assert!(head.starts_with(&format!(
            "get /v1/projects/etude/forwards/{forward}/tunnel "
        )));
        tunnels.close_all();
    }

    #[test]
    fn tws_a_tunnel_takes_only_the_ids_the_node_makes() {
        assert!(check_ids("etude", &"a".repeat(32)).is_ok());
        for (project, forward) in [
            ("etude", "A".repeat(32)),
            ("etude", "a".repeat(31)),
            ("../x", "a".repeat(32)),
            ("etude/forwards", "a".repeat(32)),
            ("", "a".repeat(32)),
            (".hidden", "a".repeat(32)),
            ("etude", format!("{}?x", "a".repeat(30))),
        ] {
            assert!(check_ids(project, &forward).is_err(), "{project} {forward}");
        }
    }
}
