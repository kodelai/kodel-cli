//! `forward_tunnel`: the port of this machine's loopback that leads to a forwarded port of a workspace on a remote
//! node ([`crate::node::tunnel`]). The window opens `ws-<id>.localhost:<port>` with the forward's one-time link; the
//! credential of the device stays in Rust.

use serde::Serialize;
use tauri::State;

use crate::error::{CommandError, NODE_REQUEST_INVALID};
use crate::node::remotes::LOCAL_ID;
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
        } => Ok(TunnelAnswer {
            port: tunnels
                .open(address, credential, &project, &forward)
                .await?,
        }),
        // A node on a server reached through SSH: the same upgrade, over the socket the app forwards to it.
        Target::Local(socket) if id != LOCAL_ID => Ok(TunnelAnswer {
            port: tunnels.open_socket(socket, &project, &forward).await?,
        }),
        Target::Local(_) => Err(CommandError::new(
            NODE_REQUEST_INVALID,
            "this machine's node needs no tunnel: open the port's link as it is",
        )),
    }
}
