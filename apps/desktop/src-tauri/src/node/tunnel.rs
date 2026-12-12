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

/// One open tunnel: the node's address it leads to, the credential it carries, the port it listens on, and the task
/// that accepts. That task owns the connections it carries, so stopping it ends them too.
struct Tunnel {
    origin: String,
    credential: String,
    port: u16,
    task: tokio::task::AbortHandle,
}

/// The open tunnels, by node, project and forward.
#[derive(Default)]
pub struct Tunnels {
    open: Mutex<HashMap<String, Tunnel>>,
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
    /// The port of this machine's loopback that leads to the forward with `credential`, opened the first time it is
    /// asked for. A tunnel of the forward that carries another credential (the node was paired again) is replaced.
    pub async fn open(
        &self,
        address: Address,
        credential: String,
        project: &str,
        forward: &str,
    ) -> Result<u16, CommandError> {
        check_ids(project, forward)?;
        let key = format!("{}/{project}/{forward}", address.origin());
        if let Some(tunnel) = self.open.lock().map_err(poisoned)?.get(&key)
            && !tunnel.task.is_finished()
            && tunnel.credential == credential
        {
            return Ok(tunnel.port);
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
        let kept = credential.clone();
        let task = tokio::spawn(async move {
            // Dropped with this task, the set aborts every connection still carried: a closed tunnel carries nothing
            // more with the credential it was opened with.
            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => {
                        let Ok((mut browser, _)) = accepted else { return };
                        let target = target.clone();
                        let credential = credential.clone();
                        connections.spawn(async move {
                            if let Ok(mut node) = connect(&target, &credential).await {
                                let _ = tokio::io::copy_bidirectional(&mut browser, &mut node).await;
                            }
                        });
                    }
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        })
        .abort_handle();
        let tunnel = Tunnel {
            origin: address.origin().to_owned(),
            credential: kept,
            port,
            task,
        };
        let mut open = match self.open.lock() {
            Ok(open) => open,
            Err(e) => {
                tunnel.task.abort();
                return Err(poisoned(e));
            }
        };
        // Two calls at once for one forward with one credential: the first tunnel kept is the one both get.
        if let Some(other) = open.get(&key)
            && !other.task.is_finished()
            && other.credential == tunnel.credential
        {
            tunnel.task.abort();
            return Ok(other.port);
        }
        if let Some(replaced) = open.insert(key, tunnel) {
            replaced.task.abort();
        }
        Ok(port)
    }

    /// Ends the tunnels to the node at `origin` that carry a credential other than `credential`, the one the app
    /// holds for it now.
    pub fn close_stale(&self, origin: &str, credential: &str) {
        if let Ok(mut open) = self.open.lock() {
            open.retain(|_, tunnel| {
                let keep = tunnel.origin != origin || tunnel.credential == credential;
                if !keep {
                    tunnel.task.abort();
                }
                keep
            });
        }
    }

    /// Ends the tunnels to the node at `origin` (it is forgotten, or paired again with a new credential), and the
    /// connections they carry.
    pub fn close_for(&self, origin: &str) {
        if let Ok(mut open) = self.open.lock() {
            open.retain(|_, tunnel| {
                let keep = tunnel.origin != origin;
                if !keep {
                    tunnel.task.abort();
                }
                keep
            });
        }
    }

    /// Ends every tunnel (the app quits).
    pub fn close_all(&self) {
        if let Ok(mut open) = self.open.lock() {
            for (_, tunnel) in open.drain() {
                tunnel.task.abort();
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

    /// Whether nothing listens on `port` any more, within a moment.
    async fn closed(port: u16) -> bool {
        for _ in 0..50 {
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_err()
            {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        false
    }

    #[tokio::test]
    async fn review_a_tunnel_is_kept_only_for_the_credential_it_carries() {
        let address = Address::parse("http://127.0.0.1:9").unwrap();
        let tunnels = Tunnels::default();
        let forward = "b".repeat(32);
        let old = tunnels
            .open(address.clone(), "old".into(), "etude", &forward)
            .await
            .unwrap();
        // Asked again with the node's new credential, the forward gets a tunnel of its own, and the old one ends.
        let new = tunnels
            .open(address.clone(), "new".into(), "etude", &forward)
            .await
            .unwrap();
        assert_ne!(old, new);
        assert!(
            closed(old).await,
            "the tunnel with the old credential still listens"
        );
        // Ending what carries another credential than the current one keeps the current tunnel.
        tunnels.close_stale(address.origin(), "new");
        assert_eq!(
            tunnels
                .open(address.clone(), "new".into(), "etude", &forward)
                .await
                .unwrap(),
            new
        );
        tunnels.close_stale(address.origin(), "newer");
        assert!(closed(new).await, "a stale tunnel still listens");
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
