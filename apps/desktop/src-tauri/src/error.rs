//! The one error shape every command returns to the frontend: a stable code and a message for a person, like
//! `KodelError` on the TypeScript side. Never raw process output.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CommandError {
    pub code: &'static str,
    pub message: String,
}

impl CommandError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CommandError {}

pub const KODEL_NOT_FOUND: &str = "KODEL_NOT_FOUND";
pub const KODEL_FAILED: &str = "KODEL_FAILED";
pub const KODEL_TIMEOUT: &str = "KODEL_TIMEOUT";
pub const KODEL_BAD_OUTPUT: &str = "KODEL_BAD_OUTPUT";
/// The node's socket cannot be placed (a relative path in the environment, no home folder).
pub const BAD_NODE_SOCKET: &str = "BAD_NODE_SOCKET";
/// Nothing listens on the node's socket, or the connection was refused.
pub const NODE_UNREACHABLE: &str = "NODE_UNREACHABLE";
/// The node did not answer in time.
pub const NODE_TIMEOUT: &str = "NODE_TIMEOUT";
/// The node's answer was not HTTP, broke off, or was too large.
pub const NODE_BAD_ANSWER: &str = "NODE_BAD_ANSWER";
/// The window asked for a path or a method the allow-list does not hold (`src/node/routes.rs`).
pub const NODE_PATH_REFUSED: &str = "NODE_PATH_REFUSED";
/// A header that is not one, or a body too large.
pub const NODE_REQUEST_INVALID: &str = "NODE_REQUEST_INVALID";
/// The window already holds as many streams as it may.
pub const NODE_TOO_MANY_STREAMS: &str = "NODE_TOO_MANY_STREAMS";
/// An open stream broke off (sent on its channel, not as a command's error).
pub const NODE_STREAM_BROKEN: &str = "NODE_STREAM_BROKEN";
/// The app does not start the node of a socket it was pointed at (`KODEL_DESKTOP_NODE_SOCKET`).
pub const NODE_START_UNAVAILABLE: &str = "NODE_START_UNAVAILABLE";
/// The `kodel daemon` the app started exited before its node answered.
pub const NODE_START_FAILED: &str = "NODE_START_FAILED";
/// The `kodel daemon` the app started did not answer on the socket in time; it is left running.
pub const NODE_START_TIMEOUT: &str = "NODE_START_TIMEOUT";
/// The node's record names a live `kodel daemon`, and nothing answers on its socket.
pub const NODE_NOT_ANSWERING: &str = "NODE_NOT_ANSWERING";
/// The address of a remote node is not one the app takes (`src/node/remote.rs`).
pub const BAD_NODE_ADDRESS: &str = "BAD_NODE_ADDRESS";
/// The window named a node the app does not know.
pub const NODE_UNKNOWN: &str = "NODE_UNKNOWN";
/// The node refused the pairing code (wrong, used, older than five minutes, too many tries).
pub const NODE_PAIR_REFUSED: &str = "NODE_PAIR_REFUSED";
/// The app has no credential for a remote node it knows (the keychain lost it): pair it again.
pub const NODE_NOT_PAIRED: &str = "NODE_NOT_PAIRED";
/// The list of nodes could not be read or written in the app's data folder.
pub const NODES_STORE_FAILED: &str = "NODES_STORE_FAILED";
pub const NOTIFY_INVALID: &str = "NOTIFY_INVALID";
pub const NOTIFY_FAILED: &str = "NOTIFY_FAILED";
pub const TRAY_FAILED: &str = "TRAY_FAILED";
/// A window could not be opened.
pub const WINDOW_FAILED: &str = "WINDOW_FAILED";
/// `ssh` could not be run, or a server set-up failed.
pub const SSH_FAILED: &str = "SSH_FAILED";
/// The person said no in a dialog of the app.
pub const DECLINED: &str = "DECLINED";
/// `pick_folder` was called with a title it does not show.
pub const PICK_INVALID: &str = "PICK_INVALID";
/// The system's folder chooser could not be shown, or gave no usable path.
pub const PICK_FAILED: &str = "PICK_FAILED";
/// `open_external` was given an address it does not open (not `https:` or `http:`, no host, credentials in it).
pub const OPEN_INVALID: &str = "OPEN_INVALID";
/// The system could not open the address in a browser.
pub const OPEN_FAILED: &str = "OPEN_FAILED";
/// This build installs no update itself (no updater, or a deb).
pub const UPDATE_UNAVAILABLE: &str = "UPDATE_UNAVAILABLE";
/// No update was found by the last check.
pub const UPDATE_NONE: &str = "UPDATE_NONE";
/// An update is already being installed.
pub const UPDATE_BUSY: &str = "UPDATE_BUSY";
/// The check, the download, its signature or the install failed.
pub const UPDATE_FAILED: &str = "UPDATE_FAILED";
