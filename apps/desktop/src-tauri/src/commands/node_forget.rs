//! `node_forget`: takes a remote node out of the app, and its credential out of the keychain. The app's device stays
//! paired on that node until a person there runs `kodel web revoke <device>` (the answer names it). This machine's
//! node cannot be forgotten.

use tauri::State;

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::error::{CommandError, NODE_UNKNOWN};
use crate::node::Node;
use crate::node::remotes::LOCAL_ID;
use crate::node::tunnel::Tunnels;
use crate::node::voice::Voices;

/// Ends what the window holds open to the remote node `id` at `origin`: its tunnels, voices and streams. They carry
/// the credential the node had until now, which is gone (forgotten) or replaced (paired again).
pub fn end_connections(node: &Node, tunnels: &Tunnels, voices: &Voices, id: &str, origin: &str) {
    tunnels.close_for(origin);
    voices.close_for(id);
    node.streams().close_for(id);
}

#[tauri::command]
pub async fn node_forget(
    node: State<'_, Node>,
    tunnels: State<'_, Tunnels>,
    voices: State<'_, Voices>,
    id: String,
) -> Result<NodesAnswer, CommandError> {
    if id == LOCAL_ID {
        return Err(CommandError::new(
            NODE_UNKNOWN,
            "this machine's node is not one the app forgets",
        ));
    }
    let forgotten = node.remotes().forget(&id).await?;
    end_connections(&node, &tunnels, &voices, &forgotten.id, &forgotten.address);
    Ok(answer(&node))
}
