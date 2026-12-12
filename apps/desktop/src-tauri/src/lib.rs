//! The Kodel desktop shell. It owns the window, the bridge to the `kodel` CLI and the window's way to its node (over
//! the node's unix socket, `node`); everything else (the node itself, SSH, the pipelines) lives in `kodel`.

pub mod cli_link;
pub mod commands;
pub mod error;
pub mod kodel;
pub mod node;
pub mod secrets;
pub mod tray;
pub mod update;

use std::time::Duration;

use tauri::webview::PageLoadEvent;
use tauri::{Manager, Runtime, WindowEvent};

use crate::commands::notify::Notifications;
use crate::commands::update::AppUpdates;
use crate::kodel::Kodel;
use crate::node::Node;
use crate::tray::{CloseAction, Waiting};

/// How long `--smoke` waits for the main window to load before it fails.
const SMOKE_TIMEOUT: Duration = Duration::from_secs(60);

/// Whether the app's configuration has the updater's (`plugins.updater`): a release build's (`docs/desktop.md`).
pub fn has_updater(config: &tauri::Config) -> bool {
    config.plugins.0.contains_key("updater")
}

/// Adds every command, state and plugin of the app to `builder`: `run` passes the real builder, the tests
/// `tauri::test::mock_builder()` (and a [`Node`] on a fake node's socket). A test that must not show notifications calls
/// [`Notifications::record`] on the built app's state. The tray icon is not made here but in [`run`]:
/// the mock runtime has none.
pub fn configure<R: Runtime>(
    builder: tauri::Builder<R>,
    kodel: Kodel,
    node: Node,
) -> tauri::Builder<R> {
    configure_with(builder, kodel, node, false)
}

/// [`configure`], with the updater when `updates` (the app's configuration has it: [`has_updater`]).
pub fn configure_with<R: Runtime>(
    builder: tauri::Builder<R>,
    kodel: Kodel,
    node: Node,
    updates: bool,
) -> tauri::Builder<R> {
    // The updater needs its configuration (`plugins.updater`), which only a release build carries.
    let builder = if updates {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };
    let builder = builder
        .manage(kodel)
        .manage(node)
        .manage(Notifications::default())
        .manage(Waiting::default())
        .manage(crate::node::tunnel::Tunnels::default())
        .manage(crate::node::voice::Voices::default())
        .manage(AppUpdates::new(updates))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(commands::handler())
        .on_page_load(page_loaded)
        .on_window_event(window_event);
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    builder
}

/// Closing the main window hides it where the tray brings it back; elsewhere it closes, and the app with its last
/// window ([`tray::close_action`]).
pub fn window_event<R: Runtime>(window: &tauri::Window<R>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event
        && window.label() == "main"
    {
        match tray::close_action(tray::tray_shown(window.app_handle())) {
            CloseAction::Hide => {
                api.prevent_close();
                let _ = window.hide();
            }
            CloseAction::Quit => {}
        }
    }
}

/// A page that starts loading leaves the streams of the one before it behind: its channels lead nowhere, and they
/// would hold the node's connections and the window's share of streams until the node ended them.
pub fn page_loaded<R: Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    if payload.event() == PageLoadEvent::Started {
        webview.state::<Node>().streams().close_all();
        // A talk of the page before has no one to hear it.
        webview.state::<crate::node::voice::Voices>().close_all();
    }
}

/// Reads the remote nodes from the app's data folder, with their secrets in the keychain. A list that cannot be read
/// leaves the app with this machine's node alone, and says why.
fn open_remotes<R: Runtime>(app: &tauri::AppHandle<R>) {
    let lookup = |name: &str| std::env::var(name).ok();
    let Some(dir) = node::remotes::data_dir(lookup, app.path().app_data_dir().ok()) else {
        eprintln!("kodel-desktop: no data folder: remote nodes are not kept");
        return;
    };
    let secrets = secrets::Secrets::for_app(&dir, lookup);
    if let Err(e) = app.state::<Node>().remotes().open(&dir, secrets) {
        eprintln!("kodel-desktop: the remote nodes are not read: {e}");
    }
}

/// Starts the app. With `--smoke` it exits 0 once the main window has loaded its page, and 1 if it has not
/// within [`SMOKE_TIMEOUT`]: the check that a built bundle starts and finds its frontend.
pub fn run() {
    #[cfg_attr(not(feature = "e2e"), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    // Each start of an end-to-end build gets web storage of its own, kept in memory: a spec starts with none, and
    // what one leaves (drafts, open panels) reaches neither the next nor any other build of the app.
    #[cfg(feature = "e2e")]
    for window in &mut context.config_mut().app.windows {
        window.incognito = true;
    }
    let resources =
        tauri::utils::platform::resource_dir(context.package_info(), &tauri::Env::default()).ok();
    // `--kodel ...`: run the bundled kodel instead of the app (the `kodel` command of an AppImage).
    #[cfg(unix)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(cli_link::KODEL_ARG)) {
        let err = kodel::exec_bundled(resources.as_deref(), std::env::args_os().skip(2));
        eprintln!("kodel: {err}");
        std::process::exit(127);
    }
    let smoke = std::env::args().any(|arg| arg == "--smoke");
    let kodel = Kodel::from_env(resources.as_deref());
    if smoke {
        let found = kodel.program().map(|p| p.display().to_string());
        println!("smoke: kodel {}", found.as_deref().unwrap_or("not found"));
    }
    // A smoke check starts no node: it runs in the environment of whoever builds, with their state base.
    let node = if smoke {
        Node::from_env().without_start()
    } else {
        Node::from_env()
    };
    let updates = has_updater(context.config());
    let mut builder =
        configure_with(tauri::Builder::default(), kodel, node, updates).setup(move |app| {
            if let Err(e) = tray::create(app.handle()) {
                eprintln!("kodel-desktop: no tray icon: {e}");
            }
            // Before the first notification: one shown earlier would report no click.
            commands::notify::listen_clicks(app.handle());
            // The remote nodes the person paired; a smoke check reads none (it runs with the builder's data folder).
            if !smoke {
                open_remotes(app.handle());
            }
            Ok(())
        });
    if smoke {
        // Started before the app, so it also ends a start that hangs before the event loop runs.
        std::thread::spawn(|| {
            std::thread::sleep(SMOKE_TIMEOUT);
            eprintln!("smoke: the main window did not load within {SMOKE_TIMEOUT:?}");
            std::process::exit(1);
        });
        builder = builder.on_page_load(|webview, payload| {
            page_loaded(webview, payload);
            if webview.label() == "main" && payload.event() == PageLoadEvent::Finished {
                println!("smoke: main window loaded {}", payload.url());
                webview.app_handle().exit(0);
            }
        });
    }
    builder
        .build(context)
        .expect("error while building the Kodel desktop app")
        .run(|_app, _event| {
            // macOS: a click on the Dock icon of an app whose window is hidden.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                tray::show_main_window(_app);
            }
        });
}
