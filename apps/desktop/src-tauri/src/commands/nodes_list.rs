//! `nodes_list`: the nodes the window can open, this machine's first, and the one that is open. A remote node is
//! named by its address; its credential never leaves Rust.

use serde::Serialize;
use tauri::State;

use crate::node::Node;
use crate::node::remotes::{LOCAL_ID, RemoteNode};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeEntry {
    pub id: String,
    /// `local` (this machine's, over its socket) or `remote`.
    pub kind: &'static str,
    pub name: String,
    /// The socket of this machine's node, or the address of a remote one.
    pub address: String,
    /// On a remote node, the id of the app's device there (`kodel web revoke <device>` unpairs it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
}

impl From<RemoteNode> for NodeEntry {
    fn from(node: RemoteNode) -> Self {
        Self {
            id: node.id,
            kind: "remote",
            name: node.name,
            address: node.address,
            device: Some(node.device),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodesAnswer {
    pub current: String,
    pub nodes: Vec<NodeEntry>,
}

/// The list as the window is shown it.
pub fn answer(node: &Node) -> NodesAnswer {
    let local = NodeEntry {
        id: LOCAL_ID.to_owned(),
        kind: "local",
        name: "This node".to_owned(),
        address: node
            .socket()
            .map(|s| s.display().to_string())
            .unwrap_or_else(|e| e.message),
        device: None,
    };
    let mut nodes = vec![local];
    nodes.extend(node.remotes().list().into_iter().map(NodeEntry::from));
    NodesAnswer {
        current: node.remotes().current(),
        nodes,
    }
}

#[tauri::command]
pub fn nodes_list(node: State<'_, Node>) -> NodesAnswer {
    answer(&node)
}
