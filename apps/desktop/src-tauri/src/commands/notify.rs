//! `notify`: a system notification with a title, a body and, optionally, the run it is about. The window is granted
//! no permission of the notification plugin, whose `notify` takes every option (an icon path, a sound, actions)
//! unchecked; this command takes two strings and a run, and checks them.
//!
//! A click on a notification brings the main window back; when the notification named a run, the window is told
//! which (`notify_listen`) and opens it. The run never leaves the app: the system is handed only a number, which
//! Rust maps back to the run it kept.

use std::collections::VecDeque;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_notification::NotificationExt;

use crate::error::{CommandError, NOTIFY_FAILED, NOTIFY_INVALID};

/// The longest title, in characters. A notification centre cuts far shorter; this only bounds what is sent.
pub const TITLE_MAX: usize = 120;
/// The longest body, in characters.
pub const BODY_MAX: usize = 1000;

/// The longest id of a node or a run in a target, in characters.
pub const TARGET_ID_MAX: usize = 256;
/// How many notifications are remembered for a click: an older one only brings the window back.
pub const REMEMBERED: usize = 256;

/// What a notification is about: a run of a node (`local`, or the id of a remote node of `nodes_list`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub node: String,
    pub run: String,
}

/// A notification as a test reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Told {
    pub id: i32,
    pub title: String,
    pub body: String,
    pub target: Option<Target>,
}

/// The runs of the last [`REMEMBERED`] notifications, by the number the system was given.
#[derive(Default)]
struct Shown {
    last: i32,
    targets: VecDeque<(i32, Target)>,
}

/// Who opens a clicked notification's run: the window's channel, and the run clicked while it had none (a page
/// that is loading) to hand it once it listens.
#[derive(Default)]
struct Opener {
    channel: Option<Channel<Target>>,
    pending: Option<Target>,
}

/// Where notifications go: to the system, unless a test called [`Notifications::record`] on the app's state; then
/// they are kept for the test to read and nothing is shown on screen.
#[derive(Default)]
pub struct Notifications {
    recorded: Mutex<Option<Vec<Told>>>,
    shown: Mutex<Shown>,
    opener: Mutex<Opener>,
}

impl Notifications {
    /// From now on, keep notifications instead of showing them. For tests.
    pub fn record(&self) {
        *lock(&self.recorded) = Some(Vec::new());
    }

    /// The notifications kept since [`Self::record`], oldest first.
    pub fn taken(&self) -> Vec<Told> {
        lock(&self.recorded).clone().unwrap_or_default()
    }

    /// The number of the next notification, remembering its target. Never 0, which a notification of the plugin
    /// that was given none carries.
    fn next(&self, target: Option<&Target>) -> i32 {
        let mut shown = lock(&self.shown);
        shown.last = if shown.last == i32::MAX {
            1
        } else {
            shown.last + 1
        };
        let id = shown.last;
        if let Some(target) = target {
            if shown.targets.len() == REMEMBERED {
                shown.targets.pop_front();
            }
            shown.targets.push_back((id, target.clone()));
        }
        id
    }

    /// The run of notification `id`, if it named one and is among the last [`REMEMBERED`].
    pub fn target(&self, id: i32) -> Option<Target> {
        lock(&self.shown)
            .targets
            .iter()
            .find(|(i, _)| *i == id)
            .map(|(_, t)| t.clone())
    }

    /// From now on, the runs of clicked notifications go to `channel` (the page that called `notify_listen` last);
    /// a run clicked before goes there at once.
    pub fn listen(&self, channel: Channel<Target>) {
        let mut opener = lock(&self.opener);
        if let Some(target) = opener.pending.take()
            && channel.send(target.clone()).is_err()
        {
            opener.pending = Some(target);
        }
        opener.channel = Some(channel);
    }

    /// Hands `target` to the window, or keeps it until the window listens.
    fn open(&self, target: Target) {
        let mut opener = lock(&self.opener);
        let sent = opener
            .channel
            .as_ref()
            .is_some_and(|c| c.send(target.clone()).is_ok());
        if !sent {
            opener.pending = Some(target);
        }
    }
}

/// A click on notification `id` (none: one the system did not say): the main window comes back and, when the
/// notification named a run, the window is told to open it.
pub fn clicked<R: Runtime>(app: &AppHandle<R>, id: Option<i32>) {
    use tauri::Manager;
    crate::tray::show_main_window(app);
    let notifications = app.state::<Notifications>();
    if let Some(target) = id.and_then(|id| notifications.target(id)) {
        notifications.open(target);
    }
}

/// Reports clicks on the app's notifications to [`clicked`]. Called once, from the app's setup: a notification shown
/// before reports nothing.
pub fn listen_clicks<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |performed| {
        if performed.action_id() == "tap" {
            clicked(&handle, performed.notification().map(|n| n.id()));
        }
    });
}

/// `notify_listen`: the window's channel for the runs of clicked notifications ([`Target`]). A page that loads
/// calls it once; the last one called is told.
#[tauri::command]
pub fn notify_listen(sink: State<'_, Notifications>, channel: Channel<Target>) {
    sink.listen(channel);
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[tauri::command]
pub fn notify<R: Runtime>(
    app: AppHandle<R>,
    sink: State<'_, Notifications>,
    title: String,
    body: String,
    target: Option<Target>,
) -> Result<(), CommandError> {
    check(&title, &body)?;
    if let Some(target) = &target {
        check_target(target)?;
    }
    let id = sink.next(target.as_ref());
    if let Some(recorded) = lock(&sink.recorded).as_mut() {
        recorded.push(Told {
            id,
            title,
            body,
            target,
        });
        return Ok(());
    }
    #[cfg(feature = "e2e")]
    if let Some(log) = std::env::var_os(E2E_LOG_ENV).filter(|v| !v.is_empty()) {
        return e2e_log(std::path::Path::new(&log), &title, &body, target.as_ref());
    }
    // The plugin hands the notification to the system on a task of its own. A person who refused
    // notifications (macOS asks once) is not reported back on desktop: the notification is dropped by the
    // system, and the tray and the window still show what waits.
    app.notification()
        .builder()
        .id(id)
        .title(title)
        .body(body)
        .show()
        .map_err(|e| CommandError::new(NOTIFY_FAILED, format!("could not notify: {e}")))
}

/// An e2e build (`--features e2e`, never a release) with this variable set appends each notification to the file it
/// names, one JSON line `{ "title", "body" }`, instead of showing it: the end-to-end tests read what was sent.
#[cfg(feature = "e2e")]
pub const E2E_LOG_ENV: &str = "KODEL_DESKTOP_E2E_NOTIFY_LOG";

#[cfg(feature = "e2e")]
fn e2e_log(
    path: &std::path::Path,
    title: &str,
    body: &str,
    target: Option<&Target>,
) -> Result<(), CommandError> {
    use std::io::Write;
    let mut line = serde_json::json!({ "title": title, "body": body });
    if let Some(target) = target {
        line["target"] = serde_json::json!(target);
    }
    let line = line.to_string();
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| writeln!(f, "{line}"))
        .map_err(|e| {
            CommandError::new(
                NOTIFY_FAILED,
                format!("could not log the notification: {e}"),
            )
        })
}

/// A title of 1 to [`TITLE_MAX`] characters on one line, a body of at most [`BODY_MAX`] characters whose only
/// control characters are line breaks.
pub fn check(title: &str, body: &str) -> Result<(), CommandError> {
    let invalid = |message: String| Err(CommandError::new(NOTIFY_INVALID, message));
    if title.trim().is_empty() {
        return invalid("a notification needs a title".into());
    }
    if title.chars().count() > TITLE_MAX {
        return invalid(format!("the title is longer than {TITLE_MAX} characters"));
    }
    if body.chars().count() > BODY_MAX {
        return invalid(format!("the body is longer than {BODY_MAX} characters"));
    }
    if title.chars().any(char::is_control) {
        return invalid("the title has a control character".into());
    }
    if body.chars().any(|c| c.is_control() && c != '\n') {
        return invalid("the body has a control character other than a line break".into());
    }
    Ok(())
}

/// A node and a run of 1 to [`TARGET_ID_MAX`] characters, neither with a control character.
pub fn check_target(target: &Target) -> Result<(), CommandError> {
    for (what, id) in [("node", &target.node), ("run", &target.run)] {
        if id.is_empty() || id.chars().count() > TARGET_ID_MAX || id.chars().any(char::is_control) {
            return Err(CommandError::new(
                NOTIFY_INVALID,
                format!(
                    "the {what} of a notification is 1 to {TARGET_ID_MAX} characters, none of them a control character"
                ),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_a_title_and_a_body_within_the_limits() {
        assert!(check("Gate", "").is_ok());
        assert!(check("Gate: review", "Run r1 waits\nfor you").is_ok());
        assert!(check(&"т".repeat(TITLE_MAX), &"ё".repeat(BODY_MAX)).is_ok());
    }

    #[test]
    fn refuses_what_is_out_of_bounds() {
        for (title, body) in [
            ("", "x"),
            ("   ", "x"),
            (&*"a".repeat(TITLE_MAX + 1), ""),
            ("t", &*"b".repeat(BODY_MAX + 1)),
            ("two\nlines", ""),
            ("t", "bell\u{7}"),
            ("t", "tab\there"),
            ("esc\u{1b}[31m", ""),
        ] {
            let err = check(title, body).unwrap_err();
            assert_eq!(err.code, NOTIFY_INVALID, "{title:?} {body:?}");
        }
    }

    fn target(node: &str, run: &str) -> Target {
        Target {
            node: node.into(),
            run: run.into(),
        }
    }

    #[test]
    fn a_target_names_a_node_and_a_run() {
        assert!(check_target(&target("local", "r-1")).is_ok());
        assert!(check_target(&target("n_2", &"r".repeat(TARGET_ID_MAX))).is_ok());
        for bad in [
            target("", "r"),
            target("local", ""),
            target("local", &"r".repeat(TARGET_ID_MAX + 1)),
            target("lo\ncal", "r"),
            target("local", "r\u{7}"),
        ] {
            assert_eq!(
                check_target(&bad).unwrap_err().code,
                NOTIFY_INVALID,
                "{bad:?}"
            );
        }
    }

    #[test]
    fn a_notification_is_found_by_its_number_until_it_is_too_old() {
        let n = Notifications::default();
        let first = n.next(Some(&target("local", "r-0")));
        let plain = n.next(None);
        assert_ne!(first, 0);
        assert_ne!(first, plain);
        assert_eq!(n.target(first), Some(target("local", "r-0")));
        assert_eq!(n.target(plain), None);
        for i in 1..REMEMBERED {
            n.next(Some(&target("local", &format!("r-{i}"))));
        }
        assert_eq!(n.target(first), Some(target("local", "r-0")));
        let last = n.next(Some(&target("remote", "r-last")));
        assert_eq!(n.target(first), None, "the oldest is forgotten");
        assert_eq!(n.target(last), Some(target("remote", "r-last")));
    }

    #[test]
    fn the_numbers_wrap_without_zero() {
        let n = Notifications::default();
        lock(&n.shown).last = i32::MAX - 1;
        assert_eq!(n.next(None), i32::MAX);
        assert_eq!(n.next(None), 1);
    }
}
