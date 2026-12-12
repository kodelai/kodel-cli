//! `update_check` and `update_install`: whether a newer release of the app is out, and installing it on the
//! person's click (`src/update.rs`, `docs/desktop.md`, "Releases and updates"). The window names no address and no
//! file: the check reads the manifest of this build's channel, and the install takes the update that check found,
//! whose signature the updater verifies against the public key the build carries.

use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::error::{CommandError, UPDATE_BUSY, UPDATE_FAILED, UPDATE_NONE, UPDATE_UNAVAILABLE};
use crate::node::Node;
use crate::node::start;
use crate::update::{
    Bundle, Install, NodeRestart, Updates, install_for, node_restart, release_page,
};

/// How long the manifest and the download may take.
const TIMEOUT: Duration = Duration::from_secs(300);
/// How long the app waits for its node to stop: the node gives the calls in hand 10 minutes (`docs/daemon.md`).
const NODE_STOP: Duration = Duration::from_secs(11 * 60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    /// How this app takes an update: `replace` (it installs it), `download` (a deb: the person does), `none`.
    pub install: Install,
    /// The app's own version.
    pub current: String,
    /// The newer release, when there is one.
    pub available: Option<Available>,
    /// Which local node an install restarts.
    pub node: NodeRestart,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    pub version: String,
    pub notes: Option<String>,
    /// When it was published (RFC 3339), when the manifest says.
    pub date: Option<String>,
    /// The release's page: where a deb is downloaded.
    pub page: Option<String>,
}

/// What `update_install` says while it works; the last message before the app restarts is `restarting`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "step", rename_all = "snake_case")]
pub enum Progress {
    Downloading {
        done: u64,
        total: Option<u64>,
    },
    Installing,
    /// The node the app started is asked to stop; it finishes the calls in hand first.
    StoppingNode {
        pid: u32,
    },
    /// It did not stop in time: the app restarts all the same, and the node goes on with the old kodel.
    NodeLeft {
        pid: u32,
    },
    Restarting,
}

pub type AppUpdates = Updates<Update>;

/// The live local node the app started, when there is one.
fn app_node(node: &Node) -> Option<u32> {
    node.base().and_then(start::started_by_app)
}

#[tauri::command]
pub async fn update_check<R: Runtime>(
    app: AppHandle<R>,
    updates: State<'_, AppUpdates>,
    node: State<'_, Node>,
) -> Result<UpdateCheck, CommandError> {
    let install = install_for(updates.configured(), Bundle::current());
    let current = app.package_info().version.to_string();
    let app_started = app_node(&node);
    let running = match node.socket() {
        Ok(socket) => start::answers(socket, Duration::from_secs(1)).await,
        Err(_) => false,
    };
    let node_restart = node_restart(app_started.is_some(), running);
    if install == Install::None {
        return Ok(UpdateCheck {
            install,
            current,
            available: None,
            node: node_restart,
        });
    }
    let found = app
        .updater_builder()
        .timeout(TIMEOUT)
        .build()
        .map_err(failed)?
        .check()
        .await
        .map_err(failed)?;
    updates.keep(found.clone());
    Ok(UpdateCheck {
        install,
        current,
        available: found.map(|u| Available {
            page: release_page(&u.version),
            notes: u.body.clone(),
            date: u.date.map(|d| d.to_string()),
            version: u.version,
        }),
        node: node_restart,
    })
}

#[tauri::command]
pub async fn update_install<R: Runtime>(
    app: AppHandle<R>,
    updates: State<'_, AppUpdates>,
    node: State<'_, Node>,
    on_progress: Channel<Progress>,
) -> Result<(), CommandError> {
    if install_for(updates.configured(), Bundle::current()) != Install::Replace {
        return Err(CommandError::new(
            UPDATE_UNAVAILABLE,
            "this app does not install updates itself: install the new package",
        ));
    }
    let Some(_one) = updates.try_busy() else {
        return Err(CommandError::new(
            UPDATE_BUSY,
            "an update is already being installed",
        ));
    };
    let update = updates.found().ok_or_else(|| {
        CommandError::new(UPDATE_NONE, "no update was found: check for one first")
    })?;
    let mut done: u64 = 0;
    let bytes = update
        .download(
            |chunk, total| {
                done += chunk as u64;
                let _ = on_progress.send(Progress::Downloading { done, total });
            },
            || {},
        )
        .await
        .map_err(failed)?;
    let _ = on_progress.send(Progress::Installing);
    update.install(bytes).map_err(failed)?;
    // Installed: from here on the app restarts whatever happens to the node.
    if let Some(pid) = app_node(&node) {
        let _ = on_progress.send(Progress::StoppingNode { pid });
        if !start::stop_node(pid, NODE_STOP).await {
            let _ = on_progress.send(Progress::NodeLeft { pid });
        }
    }
    let _ = on_progress.send(Progress::Restarting);
    app.restart()
}

fn failed(e: tauri_plugin_updater::Error) -> CommandError {
    CommandError::new(UPDATE_FAILED, e.to_string())
}
