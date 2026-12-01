//! Every command the frontend can call. One command per file; adding one takes, besides the file, its name
//! in [`handler`], in `build.rs` and in a capability (`docs/desktop.md`, "Adding a command").

pub mod kodel_version;
pub mod notify;
pub mod tray_set_waiting;

use tauri::Runtime;
use tauri::ipc::Invoke;

pub fn handler<R: Runtime>() -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        kodel_version::kodel_version,
        notify::notify,
        tray_set_waiting::tray_set_waiting,
    ]
}
