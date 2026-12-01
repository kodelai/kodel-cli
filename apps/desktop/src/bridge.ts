// The one place the frontend names the commands of the Rust shell (src-tauri/src/commands). Every command
// gets a typed wrapper here; the UI imports these, never `invoke` itself.
import { invoke } from "@tauri-apps/api/core";

/** What every command rejects with, as `src-tauri/src/error.rs` serializes it. */
export interface CommandError {
  code: string;
  message: string;
}

export function isCommandError(value: unknown): value is CommandError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

/** A rejection that is not a `CommandError` (a missing permission, a broken bridge) becomes one. */
function asCommandError(value: unknown): CommandError {
  if (isCommandError(value)) return value;
  return { code: "BRIDGE_ERROR", message: String(value) };
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    throw asCommandError(e);
  }
}

export interface KodelVersion {
  version: string;
}

/** The version of the `kodel` the app runs. */
export function kodelVersion(): Promise<KodelVersion> {
  return call<KodelVersion>("kodel_version");
}

/** The longest title and body `notify` takes, in characters (`src-tauri/src/commands/notify.rs`). */
export const NOTIFY_TITLE_MAX = 120;
export const NOTIFY_BODY_MAX = 1000;

/**
 * A system notification. Rejects with `NOTIFY_INVALID` for an empty or too long title, a too long body, or a
 * control character (a line break is allowed in the body). Resolves once the system was handed it: whether it is
 * shown is the system's (a person may have turned notifications off).
 */
export function notify(title: string, body: string): Promise<void> {
  return call<void>("notify", { title, body });
}

/** How many things wait for the person, shown by the tray icon. `count` is a whole number from 0. */
export function traySetWaiting(count: number): Promise<void> {
  return call<void>("tray_set_waiting", { count });
}
