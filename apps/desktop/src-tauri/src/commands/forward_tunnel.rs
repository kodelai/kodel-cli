//! `forward_tunnel`: the port of this machine's loopback that leads to a forwarded port of a workspace on a remote
//! node ([`crate::node::tunnel`]). The window opens `ws-<id>.localhost:<port>` with the forward's one-time link; the
//! credential of the device stays in Rust.

use serde::Serialize;
use tauri::State;

use crate::error::{CommandError, NODE_REQUEST_INVALID, NODE_UNREACHABLE};
use crate::node::tunnel::Tunnels;
use crate::node::{Node, Target};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TunnelAnswer {
    pub port: u16,
}

#[tauri::command]
pub async fn forward_tunnel(
    node: State<'_, Node>,
    tunnels: State<'_, Tunnels>,
    id: String,
    project: String,
    forward: String,
) -> Result<TunnelAnswer, CommandError> {
    match node.target(Some(&id)).await? {
        Target::Remote {
            address,
            credential,
        } => {
            let origin = address.origin().to_owned();
            let port = tunnels
                .open(address, credential.clone(), &project, &forward)
                .await?;
            // Forgotten or paired again while the tunnel opened: it would carry a credential the app no longer has.
            // Only such tunnels end; one opened meanwhile with the new credential stays.
            match node.remotes().credential(&id).await {
                Ok((_, now)) if now == credential => Ok(TunnelAnswer { port }),
                Ok((_, now)) => {
                    tunnels.close_stale(&origin, &now);
                    Err(CommandError::new(
                        NODE_UNREACHABLE,
                        "the node was paired again while its tunnel opened: open it again",
                    ))
                }
                Err(e) => {
                    tunnels.close_for(&origin);
                    Err(e)
                }
            }
        }
        Target::Local(_) => Err(CommandError::new(
            NODE_REQUEST_INVALID,
            "this machine's node needs no tunnel: open the port's link as it is",
        )),
    }
}
