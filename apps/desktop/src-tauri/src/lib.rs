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
        .manage(crate::node::watch::Watch::default())
        .manage(commands::ssh::Installs::default())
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
/// window ([`tray::close_action`]). Another window closes, and is forgotten with what it held (its streams, its
/// voice, its channels). Where each window lies is kept for the next start (`node/windows.rs`).
pub fn window_event<R: Runtime>(window: &tauri::Window<R>, event: &WindowEvent) {
    let label = window.label();
    let node = window.state::<Node>();
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            if label == node::windows::MAIN {
                match tray::close_action(tray::tray_shown(window.app_handle())) {
                    CloseAction::Hide => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    CloseAction::Quit => {}
                }
            }
            if let Err(e) = node.windows().save(node.remotes()) {
                eprintln!("kodel-desktop: {}", e.message);
            }
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if let Some(bounds) = commands::window_open::bounds_of(window) {
                node.windows().moved(label, bounds);
            }
        }
        WindowEvent::Destroyed if label != node::windows::MAIN => {
            node.windows().remove(label);
            node.streams().close_all(label);
            window
                .state::<crate::node::voice::Voices>()
                .close_all(label);
            window.state::<Notifications>().unlisten(label);
            window.state::<crate::node::watch::Watch>().unlisten(label);
            if let Err(e) = node.windows().save(node.remotes()) {
                eprintln!("kodel-desktop: {}", e.message);
            }
        }
        _ => {}
    }
}

/// The app's menu on macOS: the system's, with "New Window" (⌘N) at the top of the File menu. Elsewhere a menu bar
/// would sit in every window; there the tray's menu has "New window".
#[cfg(target_os = "macos")]
fn app_menu<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(app)?;
    let new_window = MenuItem::with_id(
        app,
        tray::MENU_NEW_WINDOW,
        "New Window",
        true,
        Some("CmdOrCtrl+N"),
    )?;
    for item in menu.items()? {
        if let MenuItemKind::Submenu(sub) = item
            && sub.text()? == "File"
        {
            sub.insert(&new_window, 0)?;
        }
    }
    Ok(menu)
}

/// A page that starts loading leaves the streams of the one before it behind: its channels lead nowhere, and they
/// would hold the node's connections and the window's share of streams until the node ended them.
pub fn page_loaded<R: Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    if payload.event() == PageLoadEvent::Started {
        let window = webview.label();
        webview.state::<Node>().streams().close_all(window);
        // A talk of the page before has no one to hear it.
        webview
            .state::<crate::node::voice::Voices>()
            .close_all(window);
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
    let context = tauri::generate_context!();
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
                // The windows of the last run, and the watch on every node the app knows.
                commands::window_open::restore(app.handle());
                app.state::<node::watch::Watch>().enable();
                // Whether this machine's node is set up is settled first: one already running here is watched too.
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    commands::nodes_list::settle(&handle.state::<Node>()).await;
                    node::watch::sync(&handle);
                });
            }
            #[cfg(target_os = "macos")]
            match app_menu(app.handle()) {
                Ok(menu) => {
                    let _ = app.set_menu(menu);
                }
                Err(e) => eprintln!("kodel-desktop: no menu: {e}"),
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
        .run(|app, event| match event {
            tauri::RunEvent::MenuEvent(menu) if menu.id().as_ref() == tray::MENU_NEW_WINDOW => {
                tray::new_window(app);
            }
            tauri::RunEvent::Exit => {
                let node = app.state::<Node>();
                if let Err(e) = node.windows().save(node.remotes()) {
                    eprintln!("kodel-desktop: {}", e.message);
                }
                app.state::<node::watch::Watch>().stop();
            }
            // macOS: a click on the Dock icon of an app whose window is hidden.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => tray::show_main_window(app),
            _ => {}
        });
}
