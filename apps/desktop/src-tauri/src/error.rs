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
pub const BAD_NODE_ADDRESS: &str = "BAD_NODE_ADDRESS";
pub const NOTIFY_INVALID: &str = "NOTIFY_INVALID";
pub const NOTIFY_FAILED: &str = "NOTIFY_FAILED";
pub const TRAY_FAILED: &str = "TRAY_FAILED";
