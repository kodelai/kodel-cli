//! `node_pair`: adds a remote node. The window gives its address and a pairing code that `kodel web pair` showed
//! a person on that machine; Rust redeems the code there (`POST /v1/pair`), keeps the device's credential in the
//! keychain and the node in the list, and opens it. The credential never reaches the window.

use std::time::Duration;

use tauri::{AppHandle, Runtime, State, Webview};

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::commands::window_open::{focus, open_in};
use crate::error::CommandError;
use crate::node::Node;
use crate::node::remote::{self, Address};

/// How long the pairing waits for the node.
pub const PAIR_TIMEOUT: Duration = Duration::from_secs(20);

/// The name of the app's device on the node when the window gives none: the app and this machine.
pub(crate) fn default_device_name() -> String {
    let host = std::env::var("HOSTNAME")
        .ok()
        .filter(|h| !h.is_empty())
        .or_else(hostname);
    match host {
        Some(host) => format!("Kodel desktop on {host}"),
        None => "Kodel desktop".to_owned(),
    }
}

#[cfg(unix)]
fn hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is valid for its length, and gethostname writes at most that much.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    if !ok {
        return None;
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    let name = String::from_utf8_lossy(&buf[..end]).trim().to_owned();
    (!name.is_empty()).then(|| name.trim_end_matches(".local").to_owned())
}

#[cfg(not(unix))]
fn hostname() -> Option<String> {
    None
}

#[tauri::command]
pub async fn node_pair<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    address: String,
    code: String,
    name: Option<String>,
) -> Result<NodesAnswer, CommandError> {
    let address = Address::parse(&address)?;
    let paired = remote::pair(&address, &code, &default_device_name(), PAIR_TIMEOUT).await?;
    let added = node
        .remotes()
        .add(&address, name.as_deref(), paired)
        .await?;
    // With a remote node, whether this machine's node is set up is settled by what the machine says.
    crate::commands::nodes_list::settle(&node).await;
    let window = webview.label().to_owned();
    // A node paired again that another window shows stays there; this window opens it otherwise.
    match node.windows().holder(&added.id, node.remotes()) {
        Some(holder) if holder != window => focus(&app, &holder),
        _ => open_in(&app, &node, &window, &added.id)?,
    }
    crate::node::watch::nodes_changed(&app);
    Ok(answer(&node, &window))
}
