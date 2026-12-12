use std::path::Path;

/// The window's pages (`frontendDist`), which `generate_context!` reads at compile time: `bun run build:web` makes them,
/// and `tauri build` runs it first. A clean checkout has none, so `cargo test` and `cargo clippy` would not build: they
/// get a placeholder page that says how to make the real ones. An existing folder is never touched.
fn ensure_frontend_dist() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
    let dist = Path::new(&manifest).join("../dist");
    let dist = dist.as_path();
    if dist.exists() {
        return;
    }
    std::fs::create_dir_all(dist).expect("failed to create ../dist");
    std::fs::write(
        dist.join("index.html"),
        "<!doctype html><title>Kodel</title><p>The window's pages are not built: run <code>bun run build:web</code> in apps/desktop.</p>\n",
    )
    .expect("failed to write ../dist/index.html");
}

fn main() {
    ensure_frontend_dist();
    // Only the commands named here can be granted to a window; every one of them must also be allowed by a
    // capability (`capabilities/`). A command missing here is refused even if it is registered.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "kodel_version",
            "node_config",
            "node_fetch",
            "node_start",
            "node_stream_open",
            "node_stream_close",
            "nodes_list",
            "node_select",
            "node_pair",
            "node_forget",
            "cli_command_status",
            "install_cli_command",
            "notify",
            "notify_listen",
            "open_external",
            "forward_tunnel",
            "pick_folder",
            "tray_set_waiting",
            "update_check",
            "update_install",
            "voice_open",
            "voice_send",
            "voice_close",
        ]),
    ))
    .expect("failed to run the tauri build script");
}
