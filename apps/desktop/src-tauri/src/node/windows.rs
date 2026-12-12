//! The windows of the app and the node each shows (`docs/desktop.md`, "Windows"): one window per node. The main
//! window's node is the remote list's `current` ([`Remotes::current`]); every other window (`node-<n>`) is kept here,
//! with the node it shows (none: it asks which, "Which node should this window open?") and where it lies, and written
//! to `nodes.json` so the app opens the same windows at its next start.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::error::CommandError;
use crate::node::remotes::Remotes;

/// The label of the window the app opens first: it hides to the tray rather than closing.
pub const MAIN: &str = "main";
/// The labels of the other windows: `node-<n>`. The capability grants `main` and `node-*`.
pub const PREFIX: &str = "node-";

/// Where a window lies on the screen, in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// A window other than the main one, as `nodes.json` keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredWindow {
    /// The node it shows; none: it asks which.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
}

#[derive(Debug, Clone)]
struct Open {
    label: String,
    node: Option<String>,
    bounds: Option<Bounds>,
}

#[derive(Default)]
struct Inner {
    open: Vec<Open>,
    next: u32,
    main_bounds: Option<Bounds>,
}

/// The windows other than the main one, and where the main one lies.
#[derive(Default)]
pub struct Windows {
    inner: Mutex<Inner>,
}

impl Windows {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The node window `label` shows: the main window's is `current` of the list; `None` for a window that asks which
    /// node to open, or one the app does not know.
    pub fn node_of(&self, label: &str, remotes: &Remotes) -> Option<String> {
        if label == MAIN {
            return Some(remotes.current());
        }
        self.lock()
            .open
            .iter()
            .find(|w| w.label == label)
            .and_then(|w| w.node.clone())
    }

    /// The window that shows `node`, if one does: the main window first.
    pub fn holder(&self, node: &str, remotes: &Remotes) -> Option<String> {
        if remotes.current() == node {
            return Some(MAIN.to_owned());
        }
        self.lock()
            .open
            .iter()
            .find(|w| w.node.as_deref() == Some(node))
            .map(|w| w.label.clone())
    }

    /// A label for a new window, kept with the node it will show.
    pub fn add(&self, node: Option<String>, bounds: Option<Bounds>) -> String {
        let mut inner = self.lock();
        inner.next += 1;
        let label = format!("{PREFIX}{}", inner.next);
        inner.open.push(Open {
            label: label.clone(),
            node,
            bounds,
        });
        label
    }

    /// The node window `label` shows from now on. The main window's goes through [`Remotes::select`] instead.
    pub fn set(&self, label: &str, node: Option<String>) {
        if let Some(open) = self.lock().open.iter_mut().find(|w| w.label == label) {
            open.node = node;
        }
    }

    /// Forgets a window that closed.
    pub fn remove(&self, label: &str) {
        self.lock().open.retain(|w| w.label != label);
    }

    /// Where window `label` lies now.
    pub fn moved(&self, label: &str, bounds: Bounds) {
        let mut inner = self.lock();
        if label == MAIN {
            inner.main_bounds = Some(bounds);
        } else if let Some(open) = inner.open.iter_mut().find(|w| w.label == label) {
            open.bounds = Some(bounds);
        }
    }

    /// Every window that shows `node` asks which node to open instead (the node was forgotten).
    pub fn drop_node(&self, node: &str) -> Vec<String> {
        let mut dropped = Vec::new();
        for open in self.lock().open.iter_mut() {
            if open.node.as_deref() == Some(node) {
                open.node = None;
                dropped.push(open.label.clone());
            }
        }
        dropped
    }

    /// The labels of the windows other than the main one.
    pub fn labels(&self) -> Vec<String> {
        self.lock().open.iter().map(|w| w.label.clone()).collect()
    }

    /// What `nodes.json` keeps: where the main window lies, and the other windows.
    pub fn stored(&self) -> (Option<Bounds>, Vec<StoredWindow>) {
        let inner = self.lock();
        let windows = inner
            .open
            .iter()
            .map(|w| StoredWindow {
                node: w.node.clone(),
                bounds: w.bounds,
            })
            .collect();
        (inner.main_bounds, windows)
    }

    /// Writes the windows to `nodes.json`.
    pub fn save(&self, remotes: &Remotes) -> Result<(), CommandError> {
        let (main, windows) = self.stored();
        remotes.set_windows(main, windows)
    }

    /// Where the main window lay at the last run (set once, when the app starts).
    pub fn set_main_bounds(&self, bounds: Option<Bounds>) {
        self.lock().main_bounds = bounds;
    }
}

/// Whether `bounds` lie, at least in part, on one of `screens` (their bounds): a window restored where no screen is
/// any more (a display unplugged) would open out of sight.
pub fn on_a_screen(bounds: &Bounds, screens: &[Bounds]) -> bool {
    let (left, top) = (i64::from(bounds.x), i64::from(bounds.y));
    let right = left + i64::from(bounds.width);
    screens.iter().any(|s| {
        let (sl, st) = (i64::from(s.x), i64::from(s.y));
        let (sr, sb) = (sl + i64::from(s.width), st + i64::from(s.height));
        // At least 40 pixels of the window's top band are on the screen, so it can be grabbed.
        left < sr - 40 && right > sl + 40 && top >= st && top < sb - 40
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node::remotes::LOCAL_ID;

    #[test]
    fn tasknshz_one_window_per_node_and_the_main_one_is_the_lists() {
        let remotes = Remotes::default();
        let windows = Windows::default();
        assert_eq!(windows.node_of(MAIN, &remotes).as_deref(), Some(LOCAL_ID));
        assert_eq!(windows.holder(LOCAL_ID, &remotes).as_deref(), Some(MAIN));
        let a = windows.add(Some("box".into()), None);
        let b = windows.add(None, None);
        assert_eq!(a, "node-1");
        assert_eq!(b, "node-2");
        assert_eq!(windows.holder("box", &remotes).as_deref(), Some("node-1"));
        assert_eq!(windows.node_of(&b, &remotes), None);
        windows.set(&b, Some("build".into()));
        assert_eq!(windows.node_of(&b, &remotes).as_deref(), Some("build"));
        assert_eq!(windows.drop_node("box"), vec!["node-1".to_owned()]);
        assert_eq!(windows.holder("box", &remotes), None);
        windows.remove(&a);
        assert_eq!(windows.labels(), vec!["node-2".to_owned()]);
    }

    #[test]
    fn tasknshz_where_windows_lie_is_kept() {
        let windows = Windows::default();
        let label = windows.add(Some("box".into()), None);
        let at = Bounds {
            x: 10,
            y: 20,
            width: 900,
            height: 700,
        };
        windows.moved(&label, at);
        windows.moved(MAIN, Bounds { x: 0, ..at });
        let (main, stored) = windows.stored();
        assert_eq!(main.map(|b| b.x), Some(0));
        assert_eq!(
            stored,
            vec![StoredWindow {
                node: Some("box".into()),
                bounds: Some(at),
            }]
        );
    }

    #[test]
    fn tasknshz_a_window_where_no_screen_is_is_not_restored_there() {
        let screen = Bounds {
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
        };
        let on = Bounds {
            x: 100,
            y: 100,
            width: 800,
            height: 600,
        };
        assert!(on_a_screen(&on, &[screen]));
        assert!(!on_a_screen(&Bounds { x: 3000, ..on }, &[screen]));
        assert!(!on_a_screen(&Bounds { y: -500, ..on }, &[screen]));
        assert!(!on_a_screen(&on, &[]));
    }
}
