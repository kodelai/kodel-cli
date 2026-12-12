//! Every command the frontend can call. One command per file; adding one takes, besides the file, its name
//! in [`handler`], in `build.rs` and in a capability (`docs/desktop.md`, "Adding a command").

pub mod cli_command;
pub mod forward_tunnel;
pub mod kodel_version;
pub mod node_config;
pub mod node_fetch;
pub mod node_forget;
pub mod node_pair;
pub mod node_select;
pub mod node_setup;
pub mod node_start;
pub mod node_stream;
pub mod nodes_list;
pub mod nodes_watch;
pub mod notify;
pub mod open_external;
pub mod pick_folder;
pub mod ssh;
pub mod update;
pub mod voice;
pub mod window_open;

use tauri::Runtime;
use tauri::ipc::Invoke;

pub fn handler<R: Runtime>() -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        kodel_version::kodel_version,
        forward_tunnel::forward_tunnel,
        node_config::node_config,
        node_fetch::node_fetch,
        node_start::node_start,
        node_stream::node_stream_open,
        node_stream::node_stream_close,
        nodes_list::nodes_list,
        nodes_watch::nodes_watch_listen,
        node_select::node_select,
        node_setup::node_setup,
        node_pair::node_pair,
        node_forget::node_forget,
        cli_command::cli_command_status,
        cli_command::install_cli_command,
        notify::notify,
        notify::notify_listen,
        open_external::open_external,
        pick_folder::pick_folder,
        ssh::ssh_hosts,
        ssh::ssh_probe,
        ssh::ssh_trust_host,
        ssh::ssh_open_terminal,
        ssh::node_install,
        ssh::node_install_cancel,
        update::update_check,
        update::update_install,
        voice::voice_open,
        voice::voice_send,
        voice::voice_close,
        window_open::window_open,
    ]
}
