//! `cli_command_status` and `install_cli_command` through the real IPC path and the real capabilities, on the
//! mock runtime, with the link going into a temporary folder.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use kodel_desktop::cli_link::{CliLink, Elevation, LAUNCHER_MARKER, Source};
use kodel_desktop::kodel::Kodel;
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, WebviewUrl, WebviewWindowBuilder};

struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("kodel-desktop-ipc-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    /// A bundle's launcher under this folder.
    fn launcher(&self) -> PathBuf {
        let bin = self.0.join("Resources/kodel/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let launcher = bin.join("kodel");
        std::fs::write(&launcher, format!("#!/bin/sh\n{LAUNCHER_MARKER}\n")).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        launcher
    }

    fn link(&self, source: Option<Source>) -> CliLink {
        CliLink {
            dir: self.0.join("bin"),
            source,
            elevation: Elevation::None,
            path_var: None,
        }
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn app(link: CliLink) -> App<MockRuntime> {
    let kodel = Kodel::new(None, Duration::from_secs(5)).with_link(link);
    kodel_desktop::configure(
        mock_builder(),
        kodel,
        kodel_desktop::node::Node::at("/nonexistent/node.sock"),
    )
    .build(tauri::generate_context!())
    .expect("the app builds")
}

type Window = tauri::WebviewWindow<MockRuntime>;

fn window(app: &App<MockRuntime>, label: &str) -> Window {
    WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .build()
        .expect("the window builds")
}

/// Calls `cmd` with `args` from `window`, as the frontend's `invoke` does.
fn invoke(window: &Window, cmd: &str, args: Value) -> Result<Value, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().expect("a url"),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|body| body.deserialize::<Value>().expect("a json answer"))
}

fn path_of(dir: &Dir) -> String {
    dir.0.join("bin/kodel").display().to_string()
}

#[test]
fn status_then_install_then_status() {
    let dir = Dir::new("install");
    let launcher = dir.launcher();
    let app = app(dir.link(Some(Source::Launcher(launcher.clone()))));
    let main = window(&app, "main");
    assert_eq!(
        invoke(&main, "cli_command_status", json!({})),
        Ok(json!({
            "path": path_of(&dir),
            "state": "missing",
            "current": false,
            "in_path": false,
            "available": true,
        }))
    );
    let installed = invoke(&main, "install_cli_command", json!({})).expect("installed");
    assert_eq!(installed["state"], "ours");
    assert_eq!(installed["current"], true);
    assert_eq!(
        std::fs::read_link(dir.0.join("bin/kodel")).unwrap(),
        launcher
    );
}

#[test]
fn another_kodel_is_a_conflict_until_replace_is_passed() {
    let dir = Dir::new("conflict");
    let launcher = dir.launcher();
    std::fs::create_dir_all(dir.0.join("bin")).unwrap();
    std::fs::write(dir.0.join("bin/kodel"), "#!/bin/sh\necho npm\n").unwrap();
    let app = app(dir.link(Some(Source::Launcher(launcher))));
    let main = window(&app, "main");
    let err =
        invoke(&main, "install_cli_command", json!({ "replace": false })).expect_err("refused");
    assert_eq!(err["code"], "CLI_CONFLICT");
    assert_eq!(
        std::fs::read_to_string(dir.0.join("bin/kodel")).unwrap(),
        "#!/bin/sh\necho npm\n"
    );
    let replaced =
        invoke(&main, "install_cli_command", json!({ "replace": true })).expect("replaced");
    assert_eq!(replaced["current"], true);
}

#[test]
fn a_build_without_a_bundled_kodel_installs_nothing() {
    let dir = Dir::new("dev");
    let app = app(dir.link(None));
    let main = window(&app, "main");
    let err = invoke(&main, "install_cli_command", json!({})).expect_err("refused");
    assert_eq!(err["code"], "CLI_UNAVAILABLE");
    assert!(!dir.0.join("bin").exists());
}

#[test]
fn a_window_without_the_grant_cannot_install() {
    let dir = Dir::new("ungranted");
    let launcher = dir.launcher();
    let app = app(dir.link(Some(Source::Launcher(launcher))));
    let other = window(&app, "other");
    for cmd in ["install_cli_command", "cli_command_status"] {
        let err = invoke(&other, cmd, json!({})).expect_err("refused");
        assert!(
            err.as_str().is_some_and(|e| e.contains("not allowed")),
            "{cmd}: {err}"
        );
    }
    assert!(!Path::new(&path_of(&dir)).exists());
}
