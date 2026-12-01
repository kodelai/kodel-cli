//! `node_config`: which node the window talks to. One local node for now, reached over its unix socket
//! (`src/node/`); the window shows where it looked when nothing answers there.

use serde::Serialize;
use tauri::State;

use crate::error::CommandError;
use crate::node::Node;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NodeConfig {
    /// The node's socket, `<state base>/run/node.sock` unless `KODEL_DESKTOP_NODE_SOCKET` names another.
    pub socket: String,
}

#[tauri::command]
pub fn node_config(node: State<'_, Node>) -> Result<NodeConfig, CommandError> {
    Ok(NodeConfig {
        socket: node.socket()?.display().to_string(),
    })
}
