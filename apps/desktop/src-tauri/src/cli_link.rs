//! The `kodel` command in the PATH: a link into the kodel the app carries, so the command line, the TUI, the
//! daemon and the app are one version (like VS Code's `code`).
//!
//! - macOS: a symlink `/usr/local/bin/kodel` to the launcher in the bundle. When the folder is not writable, the
//!   system asks the person for an administrator's password (`osascript`, "with administrator privileges"); the
//!   app never sees the password.
//! - Linux, deb: a symlink `~/.local/bin/kodel` to the launcher in `/usr/lib/Kodel`. No administrator needed.
//! - Linux, AppImage: the image is mounted only while it runs, so a link into it would break; `~/.local/bin/kodel`
//!   is a small script instead, which starts the AppImage with `--kodel`.
//!
//! A `kodel` that is not ours (another install, a file of the person's) is never replaced without `replace`,
//! which the UI passes only after asking. Ours is a link to a launcher (it carries [`LAUNCHER_MARKER`], or it is
//! a broken link to `.../kodel/bin/kodel` of an app that was moved or removed) or a script with
//! [`APPIMAGE_MARKER`].

use std::ffi::OsStr;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::CommandError;

/// The line the launcher (`scripts/kodel-launcher.sh`) carries.
pub const LAUNCHER_MARKER: &str = "# kodel-desktop: launcher";
/// The line the script written for an AppImage carries.
pub const APPIMAGE_MARKER: &str = "# kodel-desktop: appimage";
/// The argument that makes the app's binary run its bundled `kodel` instead of opening a window.
pub const KODEL_ARG: &str = "--kodel";

/// This build carries no kodel (a development build): there is nothing to link to.
pub const CLI_UNAVAILABLE: &str = "CLI_UNAVAILABLE";
/// A `kodel` that is not ours is where the link goes; nothing was changed.
pub const CLI_CONFLICT: &str = "CLI_CONFLICT";
/// The person did not give the administrator's password.
pub const CLI_CANCELLED: &str = "CLI_CANCELLED";
/// The link could not be written.
pub const CLI_INSTALL_FAILED: &str = "CLI_INSTALL_FAILED";

/// What the link points to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    /// The launcher in the bundle (`<resources>/kodel/bin/kodel`).
    Launcher(PathBuf),
    /// The AppImage file, started with [`KODEL_ARG`].
    AppImage(PathBuf),
}

/// How a folder the app cannot write to is written to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Elevation {
    /// Fail.
    None,
    /// Ask the person for an administrator's password through the system (macOS).
    Osascript,
}

/// Where the `kodel` command goes and what it points to.
#[derive(Debug, Clone)]
pub struct CliLink {
    pub dir: PathBuf,
    pub source: Option<Source>,
    pub elevation: Elevation,
    /// The `PATH` the link should be found in.
    pub path_var: Option<std::ffi::OsString>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    Missing,
    Ours,
    Foreign,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LinkStatus {
    /// Where the command is (or would be).
    pub path: String,
    pub state: LinkState,
    /// It is ours and runs the kodel of this very app.
    pub current: bool,
    /// The folder is in the PATH, so a new shell finds the command.
    pub in_path: bool,
    /// This app carries a kodel to link to.
    pub available: bool,
}

impl CliLink {
    /// The place of this platform, pointing at `launcher` (the bundled one, when it exists), or at the AppImage
    /// named by `appimage` (`$APPIMAGE`).
    pub fn for_platform(
        launcher: Option<PathBuf>,
        appimage: Option<PathBuf>,
        home: Option<PathBuf>,
        path_var: Option<std::ffi::OsString>,
    ) -> Self {
        let launcher = launcher.filter(|l| l.is_file());
        if cfg!(target_os = "macos") {
            Self {
                dir: PathBuf::from("/usr/local/bin"),
                source: launcher.map(Source::Launcher),
                elevation: Elevation::Osascript,
                path_var,
            }
        } else {
            let source = match (appimage, launcher) {
                (Some(image), Some(_)) => Some(Source::AppImage(image)),
                (None, Some(launcher)) => Some(Source::Launcher(launcher)),
                _ => None,
            };
            Self {
                dir: home.unwrap_or_default().join(".local/bin"),
                source,
                elevation: Elevation::None,
                path_var,
            }
        }
    }

    pub fn link_path(&self) -> PathBuf {
        self.dir.join("kodel")
    }

    pub fn status(&self) -> LinkStatus {
        let path = self.link_path();
        let (state, current) = inspect(&path, self.source.as_ref());
        LinkStatus {
            path: path.display().to_string(),
            state,
            current,
            in_path: self.in_path(),
            available: self.source.is_some(),
        }
    }

    fn in_path(&self) -> bool {
        let listed = |dir: &Path| {
            self.path_var
                .as_deref()
                .is_some_and(|p| std::env::split_paths(p).any(|d| d == dir))
        };
        // An app started from the Finder has launchd's short PATH; shells take theirs from /etc/paths.
        let system = cfg!(target_os = "macos")
            && std::fs::read_to_string("/etc/paths")
                .is_ok_and(|t| t.lines().any(|l| Path::new(l.trim()) == self.dir));
        listed(&self.dir) || system
    }

    /// Puts the command in place. A `kodel` that is not ours is replaced only with `replace`.
    pub fn install(&self, replace: bool) -> Result<LinkStatus, CommandError> {
        let source = self.source.as_ref().ok_or_else(|| {
            CommandError::new(
                CLI_UNAVAILABLE,
                "this build of the app carries no kodel (a development build): install kodel with npm instead",
            )
        })?;
        let path = self.link_path();
        let (state, _) = inspect(&path, Some(source));
        if state == LinkState::Foreign {
            if !replace {
                return Err(CommandError::new(
                    CLI_CONFLICT,
                    format!(
                        "{} is another kodel, not this app's: nothing was changed",
                        path.display()
                    ),
                ));
            }
            if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                return Err(CommandError::new(
                    CLI_INSTALL_FAILED,
                    format!("{} is a folder: remove it first", path.display()),
                ));
            }
        }
        match write(&self.dir, &path, source) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::PermissionDenied => match (self.elevation, source) {
                (Elevation::Osascript, Source::Launcher(launcher)) => {
                    elevated_link(&self.dir, &path, launcher)?
                }
                _ => {
                    return Err(CommandError::new(
                        CLI_INSTALL_FAILED,
                        format!("cannot write {}: {e}", path.display()),
                    ));
                }
            },
            Err(e) => {
                return Err(CommandError::new(
                    CLI_INSTALL_FAILED,
                    format!("cannot write {}: {e}", path.display()),
                ));
            }
        }
        Ok(self.status())
    }
}

/// Whether `path` is missing, ours or someone else's, and whether it runs `source`.
pub fn inspect(path: &Path, source: Option<&Source>) -> (LinkState, bool) {
    let Ok(meta) = path.symlink_metadata() else {
        return (LinkState::Missing, false);
    };
    if meta.file_type().is_symlink() {
        let resolved = std::fs::canonicalize(path);
        let ours = match &resolved {
            Ok(target) => head(target).is_some_and(|h| h.contains(LAUNCHER_MARKER)),
            // A dangling link into a bundle that is gone.
            Err(_) => std::fs::read_link(path).is_ok_and(|t| is_launcher_path(&t)),
        };
        if !ours {
            return (LinkState::Foreign, false);
        }
        let current = match (source, &resolved) {
            (Some(Source::Launcher(launcher)), Ok(target)) => {
                std::fs::canonicalize(launcher).is_ok_and(|l| &l == target)
            }
            _ => false,
        };
        return (LinkState::Ours, current);
    }
    if meta.is_file()
        && let Some(text) = head(path).filter(|h| h.contains(APPIMAGE_MARKER))
    {
        let current = match source {
            Some(Source::AppImage(image)) => text == appimage_script(image),
            _ => false,
        };
        return (LinkState::Ours, current);
    }
    (LinkState::Foreign, false)
}

fn is_launcher_path(target: &Path) -> bool {
    let mut parts = target.components().rev().map(|c| c.as_os_str());
    parts.next() == Some(OsStr::new("kodel"))
        && parts.next() == Some(OsStr::new("bin"))
        && parts.next() == Some(OsStr::new("kodel"))
}

/// The first few KiB of a file, as text: enough to find a marker without reading a binary through.
fn head(path: &Path) -> Option<String> {
    let mut buf = Vec::with_capacity(4096);
    std::fs::File::open(path)
        .ok()?
        .take(4096)
        .read_to_end(&mut buf)
        .ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// The script that stands for the AppImage at `image`.
pub fn appimage_script(image: &Path) -> String {
    format!(
        "#!/bin/sh\n{APPIMAGE_MARKER}\n# Runs the kodel the Kodel AppImage carries.\nexec {} {KODEL_ARG} \"$@\"\n",
        sh_quote(&image.display().to_string())
    )
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Writes the link next to `path` and moves it over, so a reader never sees a half-written command.
fn write(dir: &Path, path: &Path, source: &Source) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".kodel.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let made = match source {
        Source::Launcher(launcher) => symlink(launcher, &tmp),
        Source::AppImage(image) => write_script(&tmp, &appimage_script(image)),
    };
    made.and_then(|()| std::fs::rename(&tmp, path))
        .inspect_err(|_| {
            let _ = std::fs::remove_file(&tmp);
        })
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(not(unix))]
fn symlink(_target: &Path, _link: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        ErrorKind::Unsupported,
        "the kodel command is not installed on this platform",
    ))
}

fn write_script(path: &Path, text: &str) -> std::io::Result<()> {
    std::fs::write(path, text)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// The AppleScript that makes the link as an administrator. The paths come in as arguments, quoted by
/// AppleScript itself, so no path is ever read as a command.
pub const ELEVATED_SCRIPT: &str = r#"on run argv
  set theDir to item 1 of argv
  set theTarget to item 2 of argv
  set theLink to item 3 of argv
  do shell script "/bin/mkdir -p " & quoted form of theDir & " && /bin/ln -sfn " & quoted form of theTarget & " " & quoted form of theLink with prompt "Kodel wants to install the kodel command in " & theDir & "." with administrator privileges
end run"#;

fn elevated_link(dir: &Path, path: &Path, launcher: &Path) -> Result<(), CommandError> {
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(ELEVATED_SCRIPT)
        .arg(dir)
        .arg(launcher)
        .arg(path)
        .output()
        .map_err(|e| {
            CommandError::new(CLI_INSTALL_FAILED, format!("could not ask for rights: {e}"))
        })?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    // -128: the person closed the password dialog.
    if stderr.contains("-128") {
        return Err(CommandError::new(
            CLI_CANCELLED,
            "the kodel command was not installed: no administrator's password was given",
        ));
    }
    Err(CommandError::new(
        CLI_INSTALL_FAILED,
        format!(
            "could not install {}: {}",
            path.display(),
            stderr.lines().next().unwrap_or("").trim()
        ),
    ))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("kodel-desktop-link-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A bundle with a launcher at `<root>/kodel/bin/kodel`.
    fn launcher(root: &Path) -> PathBuf {
        let bin = root.join("kodel/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let launcher = bin.join("kodel");
        std::fs::write(&launcher, format!("#!/bin/sh\n{LAUNCHER_MARKER}\n")).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        launcher
    }

    fn link(dir: &Path, source: Option<Source>) -> CliLink {
        CliLink {
            dir: dir.join("bin"),
            source,
            elevation: Elevation::None,
            path_var: Some(dir.join("bin").into_os_string()),
        }
    }

    #[test]
    fn installs_a_link_to_the_launcher_and_knows_it_as_ours() {
        let tmp = Dir::new("install");
        let l = link(&tmp.0, Some(Source::Launcher(launcher(&tmp.0.join("app")))));
        assert_eq!(l.status().state, LinkState::Missing);
        let status = l.install(false).unwrap();
        assert_eq!(status.state, LinkState::Ours);
        assert!(status.current);
        assert!(status.in_path);
        assert!(l.link_path().symlink_metadata().unwrap().is_symlink());
        // Installing again is a no-op that succeeds.
        assert!(l.install(false).unwrap().current);
    }

    #[test]
    fn a_link_into_another_copy_of_the_app_is_ours_and_is_replaced() {
        let tmp = Dir::new("other-copy");
        let old = launcher(&tmp.0.join("old"));
        std::fs::create_dir_all(tmp.0.join("bin")).unwrap();
        symlink(&old, &tmp.0.join("bin/kodel")).unwrap();
        let l = link(&tmp.0, Some(Source::Launcher(launcher(&tmp.0.join("new")))));
        let status = l.status();
        assert_eq!((status.state, status.current), (LinkState::Ours, false));
        assert!(l.install(false).unwrap().current);
    }

    #[test]
    fn a_dangling_link_into_a_removed_bundle_is_ours() {
        let tmp = Dir::new("dangling");
        std::fs::create_dir_all(tmp.0.join("bin")).unwrap();
        symlink(
            Path::new("/nonexistent/Kodel.app/Contents/Resources/kodel/bin/kodel"),
            &tmp.0.join("bin/kodel"),
        )
        .unwrap();
        assert_eq!(link(&tmp.0, None).status().state, LinkState::Ours);
    }

    #[test]
    fn a_foreign_kodel_is_kept_unless_replace_is_given() {
        let tmp = Dir::new("foreign");
        std::fs::create_dir_all(tmp.0.join("bin")).unwrap();
        let theirs = tmp.0.join("bin/kodel");
        std::fs::write(&theirs, "#!/usr/bin/env node\n// npm's kodel\n").unwrap();
        let l = link(&tmp.0, Some(Source::Launcher(launcher(&tmp.0.join("app")))));
        assert_eq!(l.status().state, LinkState::Foreign);
        let err = l.install(false).unwrap_err();
        assert_eq!(err.code, CLI_CONFLICT);
        assert_eq!(
            std::fs::read_to_string(&theirs).unwrap(),
            "#!/usr/bin/env node\n// npm's kodel\n"
        );
        assert!(l.install(true).unwrap().current);
    }

    #[test]
    fn a_link_to_some_other_program_is_foreign() {
        let tmp = Dir::new("foreign-link");
        std::fs::create_dir_all(tmp.0.join("bin")).unwrap();
        symlink(Path::new("/bin/sh"), &tmp.0.join("bin/kodel")).unwrap();
        symlink(Path::new("/nonexistent/kodel"), &tmp.0.join("bin/other")).unwrap();
        assert_eq!(link(&tmp.0, None).status().state, LinkState::Foreign);
        assert_eq!(
            inspect(&tmp.0.join("bin/other"), None),
            (LinkState::Foreign, false)
        );
    }

    #[test]
    fn a_folder_named_kodel_is_never_replaced() {
        let tmp = Dir::new("folder");
        std::fs::create_dir_all(tmp.0.join("bin/kodel")).unwrap();
        let l = link(&tmp.0, Some(Source::Launcher(launcher(&tmp.0.join("app")))));
        assert_eq!(l.install(true).unwrap_err().code, CLI_INSTALL_FAILED);
        assert!(tmp.0.join("bin/kodel").is_dir());
    }

    #[test]
    fn an_appimage_gets_a_script_that_starts_it_with_the_kodel_argument() {
        let tmp = Dir::new("appimage");
        let image = tmp.0.join("Kodel's app.AppImage");
        let l = link(&tmp.0, Some(Source::AppImage(image.clone())));
        let status = l.install(false).unwrap();
        assert_eq!((status.state, status.current), (LinkState::Ours, true));
        let text = std::fs::read_to_string(l.link_path()).unwrap();
        assert!(text.contains(APPIMAGE_MARKER));
        assert!(text.contains(r"exec '"));
        assert!(text.contains(r"Kodel'\''s app.AppImage' --kodel"));
        let mode = l.link_path().metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111);
        // Another AppImage file: still ours, not current.
        let moved = link(&tmp.0, Some(Source::AppImage(tmp.0.join("moved.AppImage"))));
        assert!(!moved.status().current);
    }

    #[test]
    fn a_development_build_has_nothing_to_install() {
        let tmp = Dir::new("dev");
        let l = link(&tmp.0, None);
        assert!(!l.status().available);
        assert_eq!(l.install(false).unwrap_err().code, CLI_UNAVAILABLE);
        assert!(!l.link_path().exists());
    }

    #[test]
    fn an_unwritable_folder_without_elevation_fails_and_leaves_nothing() {
        let tmp = Dir::new("readonly");
        let bin = tmp.0.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o555)).unwrap();
        let l = link(&tmp.0, Some(Source::Launcher(launcher(&tmp.0.join("app")))));
        let result = l.install(false);
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        // Root can write anyway; the check only means something for a plain user.
        if let Err(err) = result {
            assert_eq!(err.code, CLI_INSTALL_FAILED);
            assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 0);
        }
    }

    #[test]
    fn the_platform_place() {
        let tmp = Dir::new("platform");
        let l = launcher(&tmp.0);
        let home = Some(PathBuf::from("/home/someone"));
        let plain = CliLink::for_platform(Some(l.clone()), None, home.clone(), None);
        let image = CliLink::for_platform(
            Some(l.clone()),
            Some(PathBuf::from("/opt/Kodel.AppImage")),
            home.clone(),
            None,
        );
        let missing = CliLink::for_platform(Some(tmp.0.join("nope")), None, home, None);
        assert_eq!(missing.source, None);
        if cfg!(target_os = "macos") {
            assert_eq!(plain.dir, PathBuf::from("/usr/local/bin"));
            assert_eq!(plain.elevation, Elevation::Osascript);
            assert_eq!(plain.source, Some(Source::Launcher(l)));
        } else {
            assert_eq!(plain.dir, PathBuf::from("/home/someone/.local/bin"));
            assert_eq!(plain.elevation, Elevation::None);
            assert_eq!(plain.source, Some(Source::Launcher(l)));
            assert_eq!(
                image.source,
                Some(Source::AppImage(PathBuf::from("/opt/Kodel.AppImage")))
            );
        }
    }

    #[test]
    fn the_elevated_script_takes_paths_only_as_arguments() {
        assert!(ELEVATED_SCRIPT.contains("quoted form of theDir"));
        assert!(ELEVATED_SCRIPT.contains("quoted form of theTarget"));
        assert!(ELEVATED_SCRIPT.contains("quoted form of theLink"));
        assert!(ELEVATED_SCRIPT.contains("with administrator privileges"));
    }

    #[test]
    fn the_launcher_in_the_repository_carries_the_marker() {
        let text = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/kodel-launcher.sh"),
        )
        .unwrap();
        assert!(text.contains(LAUNCHER_MARKER));
    }
}
