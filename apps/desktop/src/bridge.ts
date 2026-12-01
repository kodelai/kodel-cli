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

export interface NodeConfig {
  /** The node's origin, `http(s)://host:port`. */
  address: string;
  /** A device token from the environment (a stand-in until the sign-in is decided), or `null`. */
  token: string | null;
}

/** Which node the window talks to (`src-tauri/src/commands/node_config.rs`). */
export function nodeConfig(): Promise<NodeConfig> {
  return call<NodeConfig>("node_config");
}

/** The `kodel` command in the PATH, as `src-tauri/src/cli_link.rs` sees it. */
export interface CliCommandStatus {
  /** Where the command is, or would be. */
  path: string;
  /** `foreign`: another kodel (npm's, say) is there, and is replaced only when the person says so. */
  state: "missing" | "ours" | "foreign";
  /** It is this app's and runs this app's kodel. */
  current: boolean;
  /** Its folder is in the PATH, so a new shell finds it. */
  in_path: boolean;
  /** This build carries a kodel to install (a development build does not). */
  available: boolean;
}

export function cliCommandStatus(): Promise<CliCommandStatus> {
  return call<CliCommandStatus>("cli_command_status");
}

/**
 * Installs the `kodel` command, a link into the kodel this app carries. Rejects with `CLI_CONFLICT` when another
 * kodel is there; pass `replace` only after the person agreed to replace it. On macOS the system may ask for an
 * administrator's password (`CLI_CANCELLED` when it was not given).
 */
export function installCliCommand(replace = false): Promise<CliCommandStatus> {
  return call<CliCommandStatus>("install_cli_command", { replace });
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
