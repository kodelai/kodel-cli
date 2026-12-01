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
