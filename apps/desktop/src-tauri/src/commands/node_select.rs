//! `node_select`: opens another node in the window (`local`, or a remote node of `nodes_list`), kept for the next
//! start of the app. The window then checks the node and shows its screens.

use tauri::State;

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::error::CommandError;
use crate::node::Node;

#[tauri::command]
pub fn node_select(node: State<'_, Node>, id: String) -> Result<NodesAnswer, CommandError> {
    node.remotes().select(&id)?;
    Ok(answer(&node))
}
