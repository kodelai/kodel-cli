//! Runs the `kodel` CLI. The shell never runs any other program, and the frontend never runs one at all: it
//! calls a command, the command calls [`Kodel::run`] with fixed arguments.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use crate::cli_link::CliLink;
use crate::error::{CommandError, KODEL_FAILED, KODEL_NOT_FOUND, KODEL_TIMEOUT};
use crate::node::start::DaemonCommand;

/// Names the `kodel` to run instead of looking for one (development and tests).
pub const KODEL_ENV: &str = "KODEL_DESKTOP_KODEL";

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);

/// The `kodel` the app runs, found once at start.
#[derive(Debug, Clone)]
pub struct Kodel {
    program: Option<PathBuf>,
    timeout: Duration,
    link: CliLink,
    /// The AppImage this app runs from, when `program` is the kodel it carries (`$APPIMAGE`).
    appimage: Option<PathBuf>,
}

/// What a finished `kodel` printed.
#[derive(Debug)]
pub struct Output {
    pub stdout: String,
}

impl Kodel {
    /// A `kodel` with no bundle behind it: its command cannot be installed (`CLI_UNAVAILABLE`).
    pub fn new(program: Option<PathBuf>, timeout: Duration) -> Self {
        let link = CliLink::for_platform(
            None,
            None,
            std::env::var_os("HOME").map(PathBuf::from),
            None,
        );
        Self {
            program,
            timeout,
            link,
            appimage: None,
        }
    }

    /// The kodel found is the one the AppImage at `image` carries: a node is started through the image.
    pub fn with_appimage(mut self, image: Option<PathBuf>) -> Self {
        self.appimage = image;
        self
    }

    /// Where the `kodel` command goes and what it points to.
    pub fn with_link(mut self, link: CliLink) -> Self {
        self.link = link;
        self
    }

    /// Finds `kodel` from the environment of this process and the app's resources (`resource_dir`, which
    /// holds the bundled kodel in a built bundle).
    pub fn from_env(resource_dir: Option<&Path>) -> Self {
        let bundled = resource_dir.map(bundled_launcher);
        let path_var = std::env::var_os("PATH");
        let program = resolve(
            std::env::var_os(KODEL_ENV).as_deref(),
            bundled.as_deref(),
            path_var.as_deref(),
        );
        let from_bundle = program.is_some() && program == bundled;
        let link = CliLink::for_platform(
            bundled,
            std::env::var_os("APPIMAGE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
            std::env::var_os("HOME").map(PathBuf::from),
            path_var,
        );
        let appimage = std::env::var_os("APPIMAGE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .filter(|_| from_bundle);
        Self::new(program, DEFAULT_TIMEOUT)
            .with_link(link)
            .with_appimage(appimage)
    }

    /// How to run `kodel daemon run` as a process that outlives the app: the kodel found, except the one an AppImage
    /// carries, which lives in the image's mount only while a process of the image runs; that one is run as
    /// `<image> --kodel`, which keeps its own mount for as long as the node runs.
    pub fn daemon_command(&self) -> Option<DaemonCommand> {
        let program = self.program.clone()?;
        Some(match &self.appimage {
            Some(image) => DaemonCommand {
                program: image.clone(),
                args: vec![OsString::from(crate::cli_link::KODEL_ARG)],
            },
            None => DaemonCommand {
                program,
                args: Vec::new(),
            },
        })
    }

    pub fn program(&self) -> Option<&Path> {
        self.program.as_deref()
    }

    pub fn link(&self) -> &CliLink {
        &self.link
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

/// The launcher of the kodel a bundle carries: `kodel-bundle/` of `src-tauri`, copied to `<resources>/kodel`
/// (`tauri.bundle.json`, `scripts/prepare-kodel.ts`).
pub fn bundled_launcher(resource_dir: &Path) -> PathBuf {
    resource_dir.join("kodel").join("bin").join("kodel")
}

/// Runs the bundled kodel in place of this process, with `args` (the app's binary started with `--kodel`, as
/// the script the app installs for an AppImage does). Returns only if it could not.
#[cfg(unix)]
pub fn exec_bundled(
    resource_dir: Option<&Path>,
    args: impl IntoIterator<Item = OsString>,
) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    let Some(launcher) = resource_dir.map(bundled_launcher).filter(|l| l.is_file()) else {
        return std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "this build of the app carries no kodel",
        );
    };
    std::process::Command::new(launcher).args(args).exec()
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

    #[test]
    fn the_bundled_launcher_is_under_kodel_bin() {
        assert_eq!(
            bundled_launcher(Path::new("/Applications/Kodel.app/Contents/Resources")),
            PathBuf::from("/Applications/Kodel.app/Contents/Resources/kodel/bin/kodel")
        );
    }

    #[cfg(unix)]
    #[test]
    fn exec_bundled_without_a_bundle_says_so() {
        let err = exec_bundled(Some(Path::new("/nonexistent")), Vec::<OsString>::new());
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        let err = exec_bundled(None, Vec::<OsString>::new());
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }

    #[test]
    fn the_node_is_started_with_the_kodel_found_or_through_the_appimage() {
        assert_eq!(Kodel::new(None, DEFAULT_TIMEOUT).daemon_command(), None);
        let plain = Kodel::new(Some(PathBuf::from("/usr/bin/kodel")), DEFAULT_TIMEOUT);
        assert_eq!(
            plain.daemon_command(),
            Some(DaemonCommand {
                program: PathBuf::from("/usr/bin/kodel"),
                args: vec![]
            })
        );
        let image = plain.with_appimage(Some(PathBuf::from("/home/a/Kodel.AppImage")));
        assert_eq!(
            image.daemon_command(),
            Some(DaemonCommand {
                program: PathBuf::from("/home/a/Kodel.AppImage"),
                args: vec![OsString::from("--kodel")]
            })
        );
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
