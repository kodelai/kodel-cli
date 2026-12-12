//! `nodes_watch_listen`: the window's channel for the app's watch of its nodes (`node/watch.rs`): what waits on each
//! node and whether it answers, and a word when the list of nodes changed. A page that loads calls it once.

use tauri::ipc::Channel;
use tauri::{Runtime, State, Webview};

use crate::node::Node;
use crate::node::remotes::{LOCAL_ID, LocalSetup};
use crate::node::watch::{Watch, WatchMessage};

#[tauri::command]
pub fn nodes_watch_listen<R: Runtime>(
    webview: Webview<R>,
    node: State<'_, Node>,
    watch: State<'_, Watch>,
    channel: Channel<WatchMessage>,
) {
    let mut order = Vec::new();
    if node.remotes().local() == Some(LocalSetup::On) {
        order.push(LOCAL_ID.to_owned());
    }
    order.extend(node.remotes().list().into_iter().map(|r| r.id));
    watch.listen(webview.label(), channel, &order);
}
