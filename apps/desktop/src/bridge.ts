// The one place the frontend names the commands of the Rust shell (src-tauri/src/commands). Every command
// gets a typed wrapper here; the UI imports these, never `invoke` itself.
import { type Channel, invoke } from "@tauri-apps/api/core";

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
  /** The node's unix socket, `<state base>/run/node.sock` unless `KODEL_DESKTOP_NODE_SOCKET` names another. */
  socket: string;
  /** Whether the app starts a node when nothing answers there (`nodeStart`); not for a socket it was pointed at. */
  canStart: boolean;
}

/** Which node the window talks to (`src-tauri/src/commands/node_config.rs`); `BAD_NODE_SOCKET` when it cannot be placed. */
export function nodeConfig(): Promise<NodeConfig> {
  return call<NodeConfig>("node_config");
}

export interface NodeStarted {
  /** `running`: a node answered and nothing was started; `started`: the app started `kodel daemon run`. */
  outcome: "running" | "started";
  /** The node's process, when the app knows it. */
  pid: number | null;
  /** Where the output of a node the app started goes. */
  log: string | null;
}

/**
 * Makes sure the local node runs: starts `kodel daemon run` when nothing answers on its socket and its record names
 * no live node, and waits until it answers (`src-tauri/src/node/start.rs`). Fails with `KODEL_NOT_FOUND`,
 * `NODE_START_FAILED` (it exited: its first error line), `NODE_START_TIMEOUT` (left running), `NODE_NOT_ANSWERING`
 * (a node runs and does not answer there) or `NODE_START_UNAVAILABLE` (a socket the app was pointed at).
 */
export function nodeStart(): Promise<NodeStarted> {
  return call<NodeStarted>("node_start");
}

/** A header as it crosses the bridge: `[name, value]`. */
export type HeaderPair = [string, string];

export interface NodeFetchRequest {
  method: string;
  /** The path with its query; only the node's paths for a device are sent (`src-tauri/src/node/routes.rs`). */
  path: string;
  headers?: HeaderPair[];
  body?: string;
  timeoutMs?: number;
}

export interface NodeFetchAnswer {
  status: number;
  headers: HeaderPair[];
  body: string;
}

/**
 * One call to the node over its unix socket (`src-tauri/src/commands/node_fetch.rs`). The node's own refusals (401,
 * 404) are answers; the command rejects with `NODE_UNREACHABLE`, `NODE_TIMEOUT`, `NODE_BAD_ANSWER`,
 * `NODE_PATH_REFUSED`, `NODE_REQUEST_INVALID` or `BAD_NODE_SOCKET`.
 */
export function nodeFetch(request: NodeFetchRequest): Promise<NodeFetchAnswer> {
  return call<NodeFetchAnswer>("node_fetch", { request });
}

/** What the body of a stream sends on its channel (`src-tauri/src/commands/node_stream.rs`). */
export type NodeStreamMessage =
  | { kind: "chunk"; text: string }
  | { kind: "end" }
  | { kind: "error"; code: string; message: string };

export interface NodeStreamAnswer {
  id: number;
  status: number;
  headers: HeaderPair[];
}

/**
 * Opens a stream of the node; resolves with the head of its answer, while the body comes on `channel` (possibly
 * before this resolves). Close it with `nodeStreamClose`.
 */
export function nodeStreamOpen(
  path: string,
  headers: HeaderPair[],
  channel: Channel<NodeStreamMessage>,
): Promise<NodeStreamAnswer> {
  return call<NodeStreamAnswer>("node_stream_open", { path, headers, channel });
}

/** Stops a stream; closing one that is not open is no error. */
export function nodeStreamClose(id: number): Promise<void> {
  return call<void>("node_stream_close", { id });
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

/**
 * The system's folder chooser (`src-tauri/src/commands/pick_folder.rs`): the folder, or `null` when the person
 * cancelled. Rejects with `PICK_INVALID` for an empty, too long or multi-line title, `PICK_FAILED` otherwise.
 */
export function pickFolder(title: string): Promise<{ path: string | null }> {
  return call<{ path: string | null }>("pick_folder", { title });
}

/** How many things wait for the person, shown by the tray icon. `count` is a whole number from 0. */
export function traySetWaiting(count: number): Promise<void> {
  return call<void>("tray_set_waiting", { count });
}
