//! `node_setup`: whether this machine's node is set up in the app, as the person said on the first run (or later, in
//! the node switch). The app starts this machine's node on its own only when it is on (`docs/desktop.md`, "The first
//! run"). Turned on, the window that asked opens it (or the window that shows it comes forward).

use tauri::{AppHandle, Runtime, State, Webview};

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::commands::window_open::{focus, open_in};
use crate::error::CommandError;
use crate::node::Node;
use crate::node::remotes::{LOCAL_ID, LocalSetup};

#[tauri::command]
pub fn node_setup<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    local: LocalSetup,
) -> Result<NodesAnswer, CommandError> {
    node.remotes().set_local(local)?;
    let window = webview.label().to_owned();
    if local == LocalSetup::On {
        match node.windows().holder(LOCAL_ID, node.remotes()) {
            Some(holder) if holder != window => focus(&app, &holder),
            _ => open_in(&app, &node, &window, LOCAL_ID)?,
        }
    }
    crate::node::watch::nodes_changed(&app);
    Ok(answer(&node, &window))
}
