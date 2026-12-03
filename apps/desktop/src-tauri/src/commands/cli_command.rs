//! `cli_command_status` and `install_cli_command`: the `kodel` command in the PATH (`crate::cli_link`).

use tauri::State;

use crate::cli_link::LinkStatus;
use crate::error::CommandError;
use crate::kodel::Kodel;

/// Where the `kodel` command is, whether it is this app's, and whether a shell finds it.
#[tauri::command]
pub fn cli_command_status(kodel: State<'_, Kodel>) -> LinkStatus {
    kodel.link().status()
}

/// Installs the `kodel` command. A `kodel` that is not this app's is replaced only with `replace`, which the UI
/// passes only after the person said so; without it the answer is `CLI_CONFLICT` and nothing changes.
#[tauri::command]
pub async fn install_cli_command(
    kodel: State<'_, Kodel>,
    replace: Option<bool>,
) -> Result<LinkStatus, CommandError> {
    let link = kodel.link().clone();
    // The password dialog of macOS can stay open for a long time: not on the async runtime's threads.
    tauri::async_runtime::spawn_blocking(move || link.install(replace.unwrap_or(false)))
        .await
        .map_err(|e| CommandError::new(crate::cli_link::CLI_INSTALL_FAILED, e.to_string()))?
}
