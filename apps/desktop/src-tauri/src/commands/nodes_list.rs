//! `nodes_list`: the nodes the window can open, this machine's first, and the one that is open. A remote node is
//! named by its address; its credential never leaves Rust.

use serde::Serialize;
use tauri::{Manager, State};

use std::time::Duration;

use crate::error::CommandError;
use crate::node::remotes::{LOCAL_ID, LocalSetup, RemoteNode};
use crate::node::{Node, start};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeEntry {
    pub id: String,
    /// `local` (this machine's, over its socket), `remote` (paired at an address) or `ssh` (reached through SSH).
    pub kind: &'static str,
    pub name: String,
    /// The socket of this machine's node, or the address of a remote one.
    pub address: String,
    /// On a remote node, the id of the app's device there (`kodel web revoke <device>` unpairs it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// Another window of the app shows it: choosing it here brings that window forward.
    pub open_elsewhere: bool,
}

impl From<RemoteNode> for NodeEntry {
    fn from(node: RemoteNode) -> Self {
        let ssh = node.ssh.is_some();
        Self {
            id: node.id,
            kind: if ssh { "ssh" } else { "remote" },
            name: node.name,
            address: node.address,
            device: (!ssh).then_some(node.device),
            open_elsewhere: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodesAnswer {
    /// The node of the window that asked; empty for a window that asks which node to open.
    pub current: String,
    pub nodes: Vec<NodeEntry>,
    pub setup: Setup,
}

/// Whether this machine's node is set up in the app, and whether the window asks where tasks run (the first run).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    /// `on`, `off`, or `unknown` until the person says.
    pub local: &'static str,
    /// The window shows the first run's choice: nothing is set up and no node answers here.
    pub onboarding: bool,
    /// Whether the app may start this machine's node (`node_config`'s `canStart`).
    pub can_start: bool,
}

/// How long the first run waits for a node already running on this machine.
const PROBE: Duration = Duration::from_millis(800);

/// Settles what the person has not said, where the machine says it (TASK-NSHZ, plan PR 2): a node that answers on
/// this machine's socket is set up (the person started it themselves); with remote nodes and no answer, the node is
/// set up if the app started it before (its mark, `node.pid`), else it is off. With nothing at all it stays unknown,
/// and the window asks.
pub async fn settle(node: &Node) {
    let remotes = node.remotes();
    if remotes.local().is_some() {
        return;
    }
    let answers = match node.socket() {
        Ok(socket) => start::answers(socket, PROBE).await,
        Err(_) => false,
    };
    let said = if answers {
        Some(LocalSetup::On)
    } else if !remotes.list().is_empty() {
        let started = node
            .base()
            .is_some_and(|base| start::mark_path(base).exists());
        Some(if started {
            LocalSetup::On
        } else {
            LocalSetup::Off
        })
    } else {
        None
    };
    if let Some(local) = said
        && let Err(e) = remotes.set_local(local)
    {
        eprintln!("kodel-desktop: {}", e.message);
    }
}

/// The list as the window `window` is shown it: its own node open, and which nodes other windows show.
pub fn answer(node: &Node, window: &str) -> NodesAnswer {
    let local = NodeEntry {
        id: LOCAL_ID.to_owned(),
        kind: "local",
        name: "This node".to_owned(),
        address: node
            .socket()
            .map(|s| s.display().to_string())
            .unwrap_or_else(|e| e.message),
        device: None,
        open_elsewhere: false,
    };
    let mut nodes = vec![local];
    nodes.extend(node.remotes().list().into_iter().map(NodeEntry::from));
    for entry in &mut nodes {
        entry.open_elsewhere = node
            .windows()
            .holder(&entry.id, node.remotes())
            .is_some_and(|label| label != window);
    }
    let local = node.remotes().local();
    NodesAnswer {
        current: node
            .windows()
            .node_of(window, node.remotes())
            .unwrap_or_default(),
        nodes,
        setup: Setup {
            local: match local {
                Some(LocalSetup::On) => "on",
                Some(LocalSetup::Off) => "off",
                None => "unknown",
            },
            onboarding: local.is_none() && node.remotes().list().is_empty(),
            can_start: node.can_start(),
        },
    }
}

#[tauri::command]
pub async fn nodes_list<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    node: State<'_, Node>,
) -> Result<NodesAnswer, CommandError> {
    let before = node.remotes().local();
    settle(&node).await;
    if node.remotes().local() != before {
        crate::node::watch::sync(webview.app_handle());
    }
    Ok(answer(&node, webview.label()))
}
