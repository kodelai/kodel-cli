//! `tray_set_waiting`: how many things wait for the person, shown by the tray icon.

use tauri::{AppHandle, Runtime, State};

use crate::error::CommandError;
use crate::tray::Waiting;

#[tauri::command]
pub fn tray_set_waiting<R: Runtime>(
    app: AppHandle<R>,
    waiting: State<'_, Waiting>,
    count: u32,
) -> Result<(), CommandError> {
    waiting.set(count);
    crate::tray::show_waiting(&app, count)
}
