//! `open_external`: opens a web address in the person's default browser. The webview opens no new window of its own
//! (a link with `target="_blank"` and `window.open` do nothing there), so the window hands such a link to this
//! command. Only `https:` and `http:` addresses with a host are opened: never a file, a custom scheme or anything
//! else the system would hand to another program.

use std::process::Stdio;
use std::time::Duration;

use tauri::Url;

use crate::error::{CommandError, OPEN_FAILED, OPEN_INVALID};

/// The longest address, in bytes.
pub const URL_MAX: usize = 8 * 1024;

/// How long the system's opener is waited for before it is left to finish on its own.
const OPENER_WAIT: Duration = Duration::from_secs(5);

#[tauri::command]
pub async fn open_external(url: String) -> Result<(), CommandError> {
    let url = check(&url)?;
    let mut child = opener(url.as_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            CommandError::new(OPEN_FAILED, format!("the browser could not be opened: {e}"))
        })?;
    match tokio::time::timeout(OPENER_WAIT, child.wait()).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(Ok(status)) => Err(CommandError::new(
            OPEN_FAILED,
            format!("the system could not open the address ({status})"),
        )),
        Ok(Err(e)) => Err(CommandError::new(
            OPEN_FAILED,
            format!("the browser could not be opened: {e}"),
        )),
        // Some openers stay until the browser they started exits: leave it, and reap it when it does.
        Err(_) => {
            tauri::async_runtime::spawn(async move {
                let _ = child.wait().await;
            });
            Ok(())
        }
    }
}

/// The address as it is opened: parsed, `https:` or `http:`, with a host and no user name or password in it.
pub fn check(raw: &str) -> Result<Url, CommandError> {
    if raw.len() > URL_MAX {
        return Err(CommandError::new(
            OPEN_INVALID,
            format!("the address is longer than {URL_MAX} bytes"),
        ));
    }
    let url = Url::parse(raw.trim())
        .map_err(|e| CommandError::new(OPEN_INVALID, format!("not a web address: {e}")))?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err(CommandError::new(
            OPEN_INVALID,
            format!(
                "only https: and http: addresses are opened, not {}:",
                url.scheme()
            ),
        ));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err(CommandError::new(OPEN_INVALID, "the address has no host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(CommandError::new(
            OPEN_INVALID,
            "an address with a user name or a password is not opened",
        ));
    }
    Ok(url)
}

/// The system's own opener, given the address as one argument (no shell reads it). A parsed `http(s):` address
/// never starts with `-`, so no opener takes it for an option.
fn opener(url: &str) -> tokio::process::Command {
    #[cfg(target_os = "macos")]
    let command = {
        let mut c = tokio::process::Command::new("/usr/bin/open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let command = {
        // Not `cmd /c start`: cmd would read `&` and `^` in the address.
        let mut c = tokio::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler").arg(url);
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let command = {
        let mut c = tokio::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    command
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_addresses_with_a_host_are_opened() {
        assert_eq!(
            check("https://github.com/login/device").unwrap().as_str(),
            "https://github.com/login/device"
        );
        assert_eq!(
            check("http://localhost:4317/x?a=1&b=2#c").unwrap().as_str(),
            "http://localhost:4317/x?a=1&b=2#c"
        );
        assert_eq!(
            check(" HTTPS://Example.com ").unwrap().as_str(),
            "https://example.com/"
        );
    }

    #[test]
    fn anything_else_is_refused() {
        for raw in [
            "",
            "github.com/login/device",
            "/login/device",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "mailto:someone@example.com",
            "ftp://example.com/",
            "vscode://file/x",
            "tauri://localhost/",
            "smb://server/share",
            "https://",
            "https://user:secret@example.com/",
            "https://user@example.com/",
        ] {
            assert_eq!(check(raw).unwrap_err().code, OPEN_INVALID, "{raw:?}");
        }
        let long = format!("https://example.com/{}", "a".repeat(URL_MAX));
        assert_eq!(check(&long).unwrap_err().code, OPEN_INVALID);
    }
}
