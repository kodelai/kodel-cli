//! `pick_folder`: the system's folder chooser, for adding a project. The window is granted no permission of the
//! dialog plugin, whose `open` takes every option (filters, a starting folder, several files) unchecked; this
//! command takes a title and answers one folder, or nothing when the person cancelled.

use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

use crate::error::{CommandError, PICK_FAILED, PICK_INVALID};

/// The longest title, in characters.
pub const TITLE_MAX: usize = 120;

#[derive(Debug, serde::Serialize)]
pub struct Picked {
    /// The folder's absolute path; absent when the person closed the chooser without one.
    pub path: Option<String>,
}

#[tauri::command]
pub async fn pick_folder<R: Runtime>(
    app: AppHandle<R>,
    title: String,
) -> Result<Picked, CommandError> {
    check(&title)?;
    // The chooser waits for the person: it is shown off the async runtime's threads.
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        app.dialog().file().set_title(title).blocking_pick_folder()
    })
    .await
    .map_err(|e| CommandError::new(PICK_FAILED, format!("the folder chooser failed: {e}")))?;
    let Some(chosen) = chosen else {
        return Ok(Picked { path: None });
    };
    let path = chosen.into_path().map_err(|_| {
        CommandError::new(
            PICK_FAILED,
            "the chosen folder is not a path on this machine",
        )
    })?;
    let path = path.to_str().ok_or_else(|| {
        CommandError::new(PICK_FAILED, "the chosen folder's path is not valid UTF-8")
    })?;
    Ok(Picked {
        path: Some(path.to_owned()),
    })
}

fn check(title: &str) -> Result<(), CommandError> {
    if title.trim().is_empty() {
        return Err(CommandError::new(PICK_INVALID, "the chooser needs a title"));
    }
    if title.chars().count() > TITLE_MAX || title.chars().any(char::is_control) {
        return Err(CommandError::new(
            PICK_INVALID,
            format!("the title is at most {TITLE_MAX} characters, with no control character"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_short_plain_text() {
        assert!(check("Choose the project folder").is_ok());
        assert_eq!(check(" ").unwrap_err().code, PICK_INVALID);
        assert_eq!(check("a\nb").unwrap_err().code, PICK_INVALID);
        assert_eq!(
            check(&"x".repeat(TITLE_MAX + 1)).unwrap_err().code,
            PICK_INVALID
        );
    }
}
