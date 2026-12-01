//! `notify`: a system notification with a title and a body, nothing more. The window is granted no permission of
//! the notification plugin, whose `notify` takes every option (an icon path, a sound, actions) unchecked; this
//! command takes two strings and checks them.

use std::sync::Mutex;

use tauri::{AppHandle, Runtime, State};
use tauri_plugin_notification::NotificationExt;

use crate::error::{CommandError, NOTIFY_FAILED, NOTIFY_INVALID};

/// The longest title, in characters. A notification centre cuts far shorter; this only bounds what is sent.
pub const TITLE_MAX: usize = 120;
/// The longest body, in characters.
pub const BODY_MAX: usize = 1000;

/// Where notifications go: to the system, unless a test called [`Notifications::record`] on the app's state; then
/// they are kept for the test to read and nothing is shown on screen.
#[derive(Default)]
pub struct Notifications {
    recorded: Mutex<Option<Vec<(String, String)>>>,
}

impl Notifications {
    /// From now on, keep notifications instead of showing them. For tests.
    pub fn record(&self) {
        *lock(&self.recorded) = Some(Vec::new());
    }

    /// The notifications kept since [`Self::record`], oldest first.
    pub fn taken(&self) -> Vec<(String, String)> {
        lock(&self.recorded).clone().unwrap_or_default()
    }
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
) -> Result<(), CommandError> {
    check(&title, &body)?;
    if let Some(recorded) = lock(&sink.recorded).as_mut() {
        recorded.push((title, body));
        return Ok(());
    }
    #[cfg(feature = "e2e")]
    if let Some(log) = std::env::var_os(E2E_LOG_ENV).filter(|v| !v.is_empty()) {
        return e2e_log(std::path::Path::new(&log), &title, &body);
    }
    // The plugin hands the notification to the system on a task of its own. A person who refused
    // notifications (macOS asks once) is not reported back on desktop: the notification is dropped by the
    // system, and the tray and the window still show what waits.
    app.notification()
        .builder()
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
fn e2e_log(path: &std::path::Path, title: &str, body: &str) -> Result<(), CommandError> {
    use std::io::Write;
    let line = serde_json::json!({ "title": title, "body": body }).to_string();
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
}
