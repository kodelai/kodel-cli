//! Updates of the app (`docs/desktop.md`, "Releases and updates"). A release build carries the updater's
//! configuration (its public key and the address of `latest.json` on the releases domain); a build without it (a
//! development build, the bundles of CI) has no updates. The `.app` and the AppImage replace themselves; a deb is the
//! system's package, so the app only says that a new version is out and where to get it.
//!
//! After an update the local node still runs the old kodel. The app restarts only a node it started itself
//! (`node::start::started_by_app`): it asks it to stop (the node finishes the calls in hand, its agents go on and the
//! node picks their runs up where they were when it starts again), and the app that opens after the update starts it
//! again from its new bundle. A node the person runs is theirs: the window tells them to restart it.

use std::sync::Mutex;

use serde::Serialize;

/// Where a release's page is: what a deb's "download" opens. Built here from a checked version, never taken from the
/// update's manifest.
pub const RELEASES_PAGE: &str = "https://github.com/kodelai/kodel/releases/tag/v";

/// How the running app is installed, as far as updates go.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Install {
    /// The app replaces itself: a macOS `.app`, an AppImage.
    Replace,
    /// A deb: the person installs the new package.
    Download,
    /// A build that has no updates (no updater configuration, or a bundle kind it does not know).
    None,
}

/// The kind of bundle the binary is in, as the bundler stamped it (`tauri::utils::platform::bundle_type`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bundle {
    App,
    AppImage,
    Deb,
    Other,
}

impl Bundle {
    pub fn current() -> Self {
        use tauri::utils::config::BundleType;
        match tauri::utils::platform::bundle_type() {
            Some(BundleType::App) => Self::App,
            Some(BundleType::AppImage) => Self::AppImage,
            Some(BundleType::Deb) => Self::Deb,
            _ => Self::Other,
        }
    }
}

pub fn install_for(configured: bool, bundle: Bundle) -> Install {
    match (configured, bundle) {
        (false, _) | (_, Bundle::Other) => Install::None,
        (true, Bundle::App | Bundle::AppImage) => Install::Replace,
        (true, Bundle::Deb) => Install::Download,
    }
}

/// The page of the release `version`, when it is a plain semantic version.
pub fn release_page(version: &str) -> Option<String> {
    let version = version.strip_prefix('v').unwrap_or(version);
    let (core, pre) = match version.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (version, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    let core_ok = parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    let pre_ok = pre.is_none_or(|p| {
        !p.is_empty()
            && p.split('.').all(|id| {
                !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
    });
    (core_ok && pre_ok && version.len() <= 64).then(|| format!("{RELEASES_PAGE}{version}"))
}

/// The app's state for updates: whether this build has the updater, and the update the last check found (the one
/// `update_install` installs, so the window never names what is downloaded).
pub struct Updates<U> {
    configured: bool,
    found: Mutex<Option<U>>,
    busy: tokio::sync::Mutex<()>,
}

impl<U: Clone> Updates<U> {
    pub fn new(configured: bool) -> Self {
        Self {
            configured,
            found: Mutex::new(None),
            busy: tokio::sync::Mutex::new(()),
        }
    }

    pub fn configured(&self) -> bool {
        self.configured
    }

    pub fn keep(&self, update: Option<U>) {
        *self.found.lock().unwrap_or_else(|e| e.into_inner()) = update;
    }

    pub fn found(&self) -> Option<U> {
        self.found.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// One install at a time; `None` while one runs.
    pub fn try_busy(&self) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        self.busy.try_lock().ok()
    }
}

/// Which node an update restarts, as the window tells the person before they install.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeRestart {
    /// The local node is one the app started: it is stopped before the app restarts and started again after.
    App,
    /// A local node runs that the person started (by hand, as a service): they restart it to take the new kodel.
    Theirs,
    /// No local node runs, or the app does not start one here (a socket it was pointed at).
    None,
}

pub fn node_restart(app_started: bool, running: bool) -> NodeRestart {
    match (app_started, running) {
        (true, _) => NodeRestart::App,
        (false, true) => NodeRestart::Theirs,
        (false, false) => NodeRestart::None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_configured_app_or_appimage_replaces_itself() {
        assert_eq!(install_for(true, Bundle::App), Install::Replace);
        assert_eq!(install_for(true, Bundle::AppImage), Install::Replace);
        assert_eq!(install_for(true, Bundle::Deb), Install::Download);
        assert_eq!(install_for(true, Bundle::Other), Install::None);
        for bundle in [Bundle::App, Bundle::AppImage, Bundle::Deb, Bundle::Other] {
            assert_eq!(install_for(false, bundle), Install::None, "{bundle:?}");
        }
    }

    #[test]
    fn a_release_page_is_built_only_from_a_plain_version() {
        assert_eq!(
            release_page("0.1.0-beta.2").as_deref(),
            Some("https://github.com/kodelai/kodel/releases/tag/v0.1.0-beta.2")
        );
        assert_eq!(
            release_page("v1.2.3").as_deref(),
            Some("https://github.com/kodelai/kodel/releases/tag/v1.2.3")
        );
        for bad in [
            "",
            "1.2",
            "1.2.3.4",
            "1.2.x",
            "1.2.3-",
            "1.2.3-a..b",
            "1.2.3/../../evil",
            "1.2.3-a b",
            "1.2.3?x=1",
            "1.2.3#x",
        ] {
            assert_eq!(release_page(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn the_found_update_is_kept_until_the_next_check() {
        let updates = Updates::<String>::new(true);
        assert!(updates.configured());
        assert_eq!(updates.found(), None);
        updates.keep(Some("1.0.0".into()));
        assert_eq!(updates.found().as_deref(), Some("1.0.0"));
        updates.keep(None);
        assert_eq!(updates.found(), None);
        let one = updates.try_busy();
        assert!(one.is_some());
        assert!(updates.try_busy().is_none(), "one install at a time");
    }

    #[test]
    fn an_update_restarts_only_the_node_the_app_started() {
        assert_eq!(node_restart(true, true), NodeRestart::App);
        assert_eq!(node_restart(false, true), NodeRestart::Theirs);
        assert_eq!(node_restart(false, false), NodeRestart::None);
    }
}
