//! `node_select`: opens another node in the window that asks (`local`, or a remote node of `nodes_list`), kept for the
//! next start of the app. One window per node: a node another window shows brings that window forward instead, and a
//! window that showed no node yet (it asked which) closes then. The window then checks the node and shows its screens.

use tauri::{AppHandle, Manager, Runtime, State, Webview};

use crate::commands::nodes_list::{NodesAnswer, answer};
use crate::commands::window_open::{focus, open_in};
use crate::error::CommandError;
use crate::node::Node;
use crate::node::windows::MAIN;

#[tauri::command]
pub fn node_select<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    node: State<'_, Node>,
    id: String,
) -> Result<NodesAnswer, CommandError> {
    let window = webview.label().to_owned();
    if let Some(holder) = node.windows().holder(&id, node.remotes())
        && holder != window
    {
        focus(&app, &holder);
        // A window that showed nothing yet was opened to show this node, which another window shows already.
        if window != MAIN
            && node.windows().node_of(&window, node.remotes()).is_none()
            && let Some(empty) = app.get_webview_window(&window)
        {
            let _ = empty.close();
        }
        return Ok(answer(&node, &window));
    }
    open_in(&app, &node, &window, &id)?;
    Ok(answer(&node, &window))
}
