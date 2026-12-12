fn main() {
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
            "nodes_watch_listen",
            "node_select",
            "node_setup",
            "node_pair",
            "node_forget",
            "cli_command_status",
            "install_cli_command",
            "notify",
            "notify_listen",
            "open_external",
            "forward_tunnel",
            "pick_folder",
            "ssh_hosts",
            "ssh_probe",
            "ssh_trust_host",
            "ssh_open_terminal",
            "node_install",
            "node_install_cancel",
            "update_check",
            "update_install",
            "voice_open",
            "voice_send",
            "voice_close",
            "window_open",
        ]),
    ))
    .expect("failed to run the tauri build script");
}
