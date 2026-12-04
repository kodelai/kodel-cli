//! `node_forget`: takes a remote node out of the app, and its credential out of the keychain. The app's device stays
//! paired on that node until a person there runs `kodel web revoke <device>` (the answer names it). This machine's
//! node cannot be forgotten.

use tauri::State;

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::error::{CommandError, NODE_UNKNOWN};
use crate::node::Node;
use crate::node::remotes::LOCAL_ID;

#[tauri::command]
pub async fn node_forget(node: State<'_, Node>, id: String) -> Result<NodesAnswer, CommandError> {
    if id == LOCAL_ID {
        return Err(CommandError::new(
            NODE_UNKNOWN,
            "this machine's node is not one the app forgets",
        ));
    }
    node.remotes().forget(&id).await?;
    Ok(answer(&node))
}
