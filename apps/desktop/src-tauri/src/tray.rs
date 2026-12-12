//! The tray icon: a menu (open the window, quit) and how many things wait for the person. Closing the main window
//! hides it to the tray where there is one, so the app stays to tell the person when something waits.
//!
//! macOS: the icon is in the menu bar; the count is shown beside it. A click on the Dock icon opens the window
//! again (`RunEvent::Reopen`, in `lib.rs`).
//! Linux: the icon is an AppIndicator (libayatana-appindicator, StatusNotifierItem). It has only its menu: a click
//! on the icon itself is not reported there. A session without a tray host (GNOME without the AppIndicator
//! extension) shows no icon at all, so closing the window quits the app there: a hidden window could not be reached
//! again, and a minimized one would leave the person no way to quit.

use std::sync::atomic::{AtomicU32, Ordering};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Runtime};

use crate::error::{CommandError, TRAY_FAILED};

pub const TRAY_ID: &str = "main";
const MENU_OPEN: &str = "open";
const MENU_QUIT: &str = "quit";
/// "New window" in the tray's menu and File → New Window on macOS.
pub const MENU_NEW_WINDOW: &str = "new-window";

/// How many things wait for the person, as the app's watch of its nodes last counted (`node/watch.rs`).
#[derive(Default)]
pub struct Waiting(AtomicU32);

impl Waiting {
    pub fn set(&self, count: u32) {
        self.0.store(count, Ordering::Relaxed);
    }

    pub fn get(&self) -> u32 {
        self.0.load(Ordering::Relaxed)
    }
}

/// The tooltip of the icon for `count` waiting things.
pub fn tooltip(count: u32) -> String {
    match count {
        0 => "Kodel".to_owned(),
        n => format!("Kodel: {n} waiting for you"),
    }
}

/// The text beside the icon: none when nothing waits, at most three characters otherwise.
pub fn title(count: u32) -> Option<String> {
    match count {
        0 => None,
        1..=99 => Some(count.to_string()),
        _ => Some("99+".to_owned()),
    }
}

/// What closing the main window does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Hide it: the tray icon brings it back.
    Hide,
    /// Quit the app: without a tray, a hidden window could not be reached again and there is no Quit to choose.
    /// The node is a process of its own and keeps running.
    Quit,
}

pub fn close_action(tray_shown: bool) -> CloseAction {
    if tray_shown {
        CloseAction::Hide
    } else {
        CloseAction::Quit
    }
}

/// Whether the person can see the app's tray icon now: it was created, and (on Linux) a tray host is running.
pub fn tray_shown<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.tray_by_id(TRAY_ID).is_some() && session_has_tray_host()
}

#[cfg(target_os = "linux")]
fn session_has_tray_host() -> bool {
    // An AppIndicator is shown by the StatusNotifierWatcher of the session (KDE, the AppIndicator extension of
    // GNOME, most panels). Without one the icon is nowhere.
    let has = || -> zbus::Result<bool> {
        let connection = zbus::blocking::Connection::session()?;
        let bus = zbus::blocking::fdo::DBusProxy::new(&connection)?;
        let name = zbus::names::BusName::try_from("org.kde.StatusNotifierWatcher")?;
        Ok(bus.name_has_owner(name)?)
    };
    has().unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
fn session_has_tray_host() -> bool {
    true
}

/// Creates the tray icon. Called once, from the app's setup; an error leaves the app without a tray, not without a
/// window. (On Linux a missing AppIndicator library is not an error but a panic of `libappindicator`: the packages
/// carry the library.)
pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, MENU_OPEN, "Open Kodel", true, None::<&str>)?;
    let another = MenuItem::with_id(app, MENU_NEW_WINDOW, "New window", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "Quit Kodel", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &another, &quit])?;
    let count = app.state::<Waiting>().get();
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(tooltip(count))
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => show_main_window(app),
            MENU_NEW_WINDOW => new_window(app),
            MENU_QUIT => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    if let Some(text) = title(count) {
        builder = builder.title(text);
    }
    builder.build(app)?;
    Ok(())
}

/// Shows `count` on the tray icon, if there is one.
pub fn show_waiting<R: Runtime>(app: &AppHandle<R>, count: u32) -> Result<(), CommandError> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };
    let failed =
        |e: tauri::Error| CommandError::new(TRAY_FAILED, format!("could not update the tray: {e}"));
    tray.set_tooltip(Some(tooltip(count))).map_err(failed)?;
    tray.set_title(title(count)).map_err(failed)
}

/// Opens a window that asks which node to show (File → New Window, the tray's "New window").
pub fn new_window<R: Runtime>(app: &AppHandle<R>) {
    let node = app.state::<crate::node::Node>();
    if let Err(e) = crate::commands::window_open::open_window(app, &node, None, None) {
        eprintln!("kodel-desktop: {}", e.message);
    }
}

/// Brings the main window back: shown, not minimized, focused.
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tooltip_says_how_many_wait() {
        assert_eq!(tooltip(0), "Kodel");
        assert_eq!(tooltip(1), "Kodel: 1 waiting for you");
        assert_eq!(tooltip(250), "Kodel: 250 waiting for you");
    }

    #[test]
    fn the_title_is_short_and_empty_when_nothing_waits() {
        assert_eq!(title(0), None);
        assert_eq!(title(7).as_deref(), Some("7"));
        assert_eq!(title(99).as_deref(), Some("99"));
        assert_eq!(title(100).as_deref(), Some("99+"));
        assert_eq!(title(u32::MAX).as_deref(), Some("99+"));
    }

    #[test]
    fn closing_hides_where_the_tray_brings_the_window_back_and_quits_elsewhere() {
        assert_eq!(close_action(true), CloseAction::Hide);
        assert_eq!(close_action(false), CloseAction::Quit);
    }

    #[test]
    fn waiting_keeps_the_last_count() {
        let waiting = Waiting::default();
        assert_eq!(waiting.get(), 0);
        waiting.set(3);
        assert_eq!(waiting.get(), 3);
    }
}
