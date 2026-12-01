//! The Kodel desktop shell. It owns the window and the bridge to the `kodel` CLI; everything else (the node,
//! its daemon, SSH, the pipelines) lives in `kodel` itself and is reached through it.

pub mod cli_link;
pub mod commands;
pub mod error;
pub mod kodel;

use std::time::Duration;

use tauri::webview::PageLoadEvent;
use tauri::{Manager, Runtime};

use crate::kodel::Kodel;

/// How long `--smoke` waits for the main window to load before it fails.
const SMOKE_TIMEOUT: Duration = Duration::from_secs(60);

/// Adds every command, state and plugin of the app to `builder`: `run` passes the real builder, the tests
/// `tauri::test::mock_builder()`.
pub fn configure<R: Runtime>(builder: tauri::Builder<R>, kodel: Kodel) -> tauri::Builder<R> {
    let builder = builder.manage(kodel).invoke_handler(commands::handler());
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    builder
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
    let mut builder = configure(tauri::Builder::default(), kodel);
    if smoke {
        // Started before the app, so it also ends a start that hangs before the event loop runs.
        std::thread::spawn(|| {
            std::thread::sleep(SMOKE_TIMEOUT);
            eprintln!("smoke: the main window did not load within {SMOKE_TIMEOUT:?}");
            std::process::exit(1);
        });
        builder = builder.on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Finished {
                println!("smoke: main window loaded {}", payload.url());
                webview.app_handle().exit(0);
            }
        });
    }
    builder
        .run(context)
        .expect("error while running the Kodel desktop app");
}
