//! `node_start`: makes sure the local node runs, starting `kodel daemon run` when nothing answers on its socket and
//! its record names no live node (`src/node/start.rs`). The window calls it once when it opens on no node, and when
//! the person asks; it takes no argument, so the window decides nothing of what runs.

use tauri::State;

use crate::error::CommandError;
use crate::kodel::Kodel;
use crate::node::Node;
use crate::node::start::Started;

#[tauri::command]
pub async fn node_start(
    node: State<'_, Node>,
    kodel: State<'_, Kodel>,
) -> Result<Started, CommandError> {
    node.start(kodel.daemon_command()).await
}
