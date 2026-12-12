//! `node_forget`: takes a remote node out of the app, and its credential out of the keychain. The app's device stays
//! paired on that node until a person there runs `kodel web revoke <device>` (the answer names it). This machine's
//! node cannot be forgotten.

use tauri::{AppHandle, Runtime, State, Webview};

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::error::{CommandError, NODE_UNKNOWN};
use crate::node::Node;
use crate::node::remotes::LOCAL_ID;

#[tauri::command]
pub async fn node_forget<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    id: String,
) -> Result<NodesAnswer, CommandError> {
    if id == LOCAL_ID {
        return Err(CommandError::new(
            NODE_UNKNOWN,
            "this machine's node is not one the app forgets",
        ));
    }
    node.remotes().forget(&id).await?;
    node.ssh_tunnels().stop(&id).await;
    // The windows that showed it ask which node to open; the main window opens this machine's.
    for label in node.windows().drop_node(&id) {
        crate::commands::window_open::retitle(&app, &node, &label);
    }
    crate::commands::window_open::retitle(&app, &node, crate::node::windows::MAIN);
    if let Err(e) = node.windows().save(node.remotes()) {
        eprintln!("kodel-desktop: {}", e.message);
    }
    crate::node::watch::nodes_changed(&app);
    Ok(answer(&node, webview.label()))
}
