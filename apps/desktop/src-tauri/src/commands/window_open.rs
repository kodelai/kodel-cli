//! `window_open`: a window of its own for a node (`docs/desktop.md`, "Windows"). One window per node: a node another
//! window shows brings that window forward instead. Without a node the window asks which node to open. The windows
//! are built from the main window's configuration and kept in `nodes.json`, so the app opens them again at its next
//! start, where they lay.

use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Runtime, State, WebviewWindow};

use crate::error::{CommandError, NODE_UNKNOWN, WINDOW_FAILED};
use crate::node::Node;
use crate::node::remotes::LOCAL_ID;
use crate::node::windows::{Bounds, MAIN, on_a_screen};

/// Brings window `label` forward: shown, not minimized, focused.
pub fn focus<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The name of node `id` as the list says it, for a window's title.
fn name_of(node: &Node, id: &str) -> Option<String> {
    if id == LOCAL_ID {
        return Some("This node".to_owned());
    }
    node.remotes().get(id).ok().map(|r| r.name)
}

/// Titles window `label` after the node it shows: "Kodel — kodel-box" (the Window menu, Mission Control), or "Kodel"
/// for one that shows none. The page cannot set it (no `set-title` permission).
pub fn retitle<R: Runtime>(app: &AppHandle<R>, node: &Node, label: &str) {
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    let title = node
        .windows()
        .node_of(label, node.remotes())
        .and_then(|id| name_of(node, &id))
        .map(|name| format!("Kodel — {name}"))
        .unwrap_or_else(|| "Kodel".to_owned());
    let _ = window.set_title(&title);
}

/// Window `label` shows node `id` from now on, kept for the next start.
pub fn open_in<R: Runtime>(
    app: &AppHandle<R>,
    node: &Node,
    label: &str,
    id: &str,
) -> Result<(), CommandError> {
    if label == MAIN {
        node.remotes().select(id)?;
    } else {
        known(node, id)?;
        node.windows().set(label, Some(id.to_owned()));
        node.windows().save(node.remotes())?;
    }
    retitle(app, node, label);
    Ok(())
}

fn known(node: &Node, id: &str) -> Result<(), CommandError> {
    if id == LOCAL_ID {
        return Ok(());
    }
    node.remotes().get(id).map(|_| ()).map_err(|_| {
        let shown: String = id.chars().take(70).collect();
        CommandError::new(NODE_UNKNOWN, format!("the app knows no node {shown:?}"))
    })
}

/// The screens of this machine, for [`on_a_screen`].
fn screens<R: Runtime>(app: &AppHandle<R>) -> Vec<Bounds> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| Bounds {
            x: m.position().x,
            y: m.position().y,
            width: m.size().width,
            height: m.size().height,
        })
        .collect()
}

/// Puts `window` where `bounds` say, if that is on a screen now; else it opens where the system puts it.
pub fn place<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>, bounds: Option<Bounds>) {
    let Some(bounds) = bounds else {
        return;
    };
    if !on_a_screen(&bounds, &screens(app)) {
        return;
    }
    let _ = window.set_size(PhysicalSize::new(bounds.width, bounds.height));
    let _ = window.set_position(PhysicalPosition::new(bounds.x, bounds.y));
}

/// Where `window` lies now.
pub fn bounds_of<R: Runtime>(window: &tauri::Window<R>) -> Option<Bounds> {
    let at = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    Some(Bounds {
        x: at.x,
        y: at.y,
        width: size.width,
        height: size.height,
    })
}

/// Builds window `label` as the main one is configured (its title bar, its sizes), on the same page.
fn build<R: Runtime>(app: &AppHandle<R>, label: &str) -> Result<WebviewWindow<R>, CommandError> {
    let failed =
        |e: tauri::Error| CommandError::new(WINDOW_FAILED, format!("could not open a window: {e}"));
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN)
        .cloned()
        .unwrap_or_default();
    config.label = label.to_owned();
    config.title = "Kodel".to_owned();
    tauri::WebviewWindowBuilder::from_config(app, &config)
        .map_err(failed)?
        .build()
        .map_err(failed)
}

/// Opens a window for `node` (none: it asks which), or brings forward the one that shows it. The label of the window.
pub fn open_window<R: Runtime>(
    app: &AppHandle<R>,
    node: &Node,
    id: Option<&str>,
    bounds: Option<crate::node::windows::Bounds>,
) -> Result<String, CommandError> {
    if let Some(id) = id {
        known(node, id)?;
        if let Some(holder) = node.windows().holder(id, node.remotes()) {
            focus(app, &holder);
            return Ok(holder);
        }
    }
    let label = node.windows().add(id.map(str::to_owned), bounds);
    match build(app, &label) {
        Ok(window) => {
            place(app, &window, bounds);
            retitle(app, node, &label);
        }
        Err(e) => {
            node.windows().remove(&label);
            return Err(e);
        }
    }
    if let Err(e) = node.windows().save(node.remotes()) {
        eprintln!("kodel-desktop: {}", e.message);
    }
    Ok(label)
}

/// Opens the windows of the last run again, where they lay: the main one's place, and every other window with its
/// node (a node no longer known leaves its window asking which to open). Called once, from the app's setup.
pub fn restore<R: Runtime>(app: &AppHandle<R>) {
    let node = app.state::<Node>();
    let (main, windows) = node.remotes().windows();
    node.windows().set_main_bounds(main);
    if let Some(window) = app.get_webview_window(MAIN) {
        place(app, &window, main);
    }
    retitle(app, &node, MAIN);
    for stored in windows {
        let id = stored.node.filter(|id| known(&node, id).is_ok());
        // A node the main window shows already is not opened twice.
        let id = id.filter(|id| node.windows().holder(id, node.remotes()).is_none());
        if let Err(e) = open_window(app, &node, id.as_deref(), stored.bounds) {
            eprintln!("kodel-desktop: {}", e.message);
        }
    }
}

/// The answer of `window_open`: the label of the window that shows the node now.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Opened {
    pub window: String,
}

#[tauri::command]
pub fn window_open<R: Runtime>(
    app: AppHandle<R>,
    node: State<'_, Node>,
    id: Option<String>,
) -> Result<Opened, CommandError> {
    let window = open_window(&app, &node, id.as_deref(), None)?;
    Ok(Opened { window })
}
