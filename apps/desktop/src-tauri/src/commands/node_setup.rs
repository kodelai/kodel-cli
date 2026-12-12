//! `node_setup`: whether this machine's node is set up in the app, as the person said on the first run (or later, in
//! the node switch). The app starts this machine's node on its own only when it is on (`docs/desktop.md`, "The first
//! run"). Turned on, it is the open node.

use tauri::State;

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::error::CommandError;
use crate::node::Node;
use crate::node::remotes::LocalSetup;

#[tauri::command]
pub fn node_setup(node: State<'_, Node>, local: LocalSetup) -> Result<NodesAnswer, CommandError> {
    node.remotes().set_local(local)?;
    Ok(answer(&node))
}
