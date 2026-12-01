//! Runs the `kodel` CLI. The shell never runs any other program, and the frontend never runs one at all: it
//! calls a command, the command calls [`Kodel::run`] with fixed arguments.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use crate::error::{CommandError, KODEL_FAILED, KODEL_NOT_FOUND, KODEL_TIMEOUT};

/// Names the `kodel` to run instead of looking for one (development and tests).
pub const KODEL_ENV: &str = "KODEL_DESKTOP_KODEL";

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

/// The `kodel` the app runs, found once at start.
#[derive(Debug, Clone)]
pub struct Kodel {
    program: Option<PathBuf>,
    timeout: Duration,
}

/// What a finished `kodel` printed.
#[derive(Debug)]
pub struct Output {
    pub stdout: String,
}

impl Kodel {
    pub fn new(program: Option<PathBuf>, timeout: Duration) -> Self {
        Self { program, timeout }
    }

    /// Finds `kodel` from the environment of this process.
    pub fn from_env() -> Self {
        let program = resolve(
            std::env::var_os(KODEL_ENV).as_deref(),
            None,
            std::env::var_os("PATH").as_deref(),
        );
        Self::new(program, DEFAULT_TIMEOUT)
    }

    pub fn program(&self) -> Option<&Path> {
        self.program.as_deref()
    }

    /// Runs `kodel` with `args` and returns what it printed, or why it did not finish well.
    pub async fn run(&self, args: &[&str]) -> Result<Output, CommandError> {
        let program = self.program.as_ref().ok_or_else(|| {
            CommandError::new(
                KODEL_NOT_FOUND,
                format!("kodel was not found: install it, or set {KODEL_ENV}"),
            )
        })?;
        let child = tokio::process::Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| {
                CommandError::new(
                    KODEL_NOT_FOUND,
                    format!("could not start {}: {e}", program.display()),
                )
            })?;
        let output = tokio::time::timeout(self.timeout, child.wait_with_output())
            .await
            .map_err(|_| {
                CommandError::new(
                    KODEL_TIMEOUT,
                    format!("kodel did not answer within {:?}", self.timeout),
                )
            })?
            .map_err(|e| CommandError::new(KODEL_FAILED, format!("kodel failed: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let first = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
            return Err(CommandError::new(
                KODEL_FAILED,
                format!("kodel exited with {}: {}", output.status, first.trim()),
            ));
        }
        Ok(Output {
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        })
    }
}

/// Which `kodel` to run: the one named by [`KODEL_ENV`], else the one in the app bundle, else the first in
/// `PATH`. A name that is set but empty counts as not set.
pub fn resolve(
    env_override: Option<&OsStr>,
    bundled: Option<&Path>,
    path_var: Option<&OsStr>,
) -> Option<PathBuf> {
    if let Some(named) = env_override.filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(named));
    }
    if let Some(bundled) = bundled.filter(|p| p.is_file()) {
        return Some(bundled.to_path_buf());
    }
    let path_var = path_var?;
    std::env::split_paths(path_var)
        .map(|dir| dir.join(executable_name()))
        .find(|candidate| is_executable(candidate))
}

fn executable_name() -> OsString {
    if cfg!(windows) {
        OsString::from("kodel.cmd")
    } else {
        OsString::from("kodel")
    }
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_override_wins() {
        let found = resolve(
            Some(OsStr::new("/opt/kodel")),
            None,
            Some(OsStr::new("/usr/bin")),
        );
        assert_eq!(found, Some(PathBuf::from("/opt/kodel")));
    }

    #[test]
    fn empty_env_override_is_ignored() {
        let found = resolve(Some(OsStr::new("")), None, Some(OsStr::new("")));
        assert_eq!(found, None);
    }

    #[test]
    fn bundled_is_used_only_when_it_exists() {
        let missing = Path::new("/nonexistent/kodel-desktop/kodel");
        assert_eq!(resolve(None, Some(missing), None), None);
        let present = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert_eq!(resolve(None, Some(&present), None), Some(present.clone()));
    }

    #[cfg(unix)]
    #[test]
    fn path_finds_only_an_executable_kodel() {
        use std::os::unix::fs::PermissionsExt;
        let dir =
            std::env::temp_dir().join(format!("kodel-desktop-resolve-{}", std::process::id()));
        let plain = dir.join("plain");
        let exec = dir.join("exec");
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::create_dir_all(&exec).unwrap();
        std::fs::write(plain.join("kodel"), "").unwrap();
        std::fs::write(exec.join("kodel"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(exec.join("kodel"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        let path = std::env::join_paths([&plain, &exec]).unwrap();
        let found = resolve(None, None, Some(&path));
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(found, Some(exec.join("kodel")));
    }

    #[tokio::test]
    async fn missing_program_is_not_found() {
        let err = Kodel::new(None, DEFAULT_TIMEOUT)
            .run(&["--version"])
            .await
            .unwrap_err();
        assert_eq!(err.code, KODEL_NOT_FOUND);
    }
}
