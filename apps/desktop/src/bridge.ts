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
  /** The node: `local` (or absent) for this machine's, else the id of a remote node (`nodesList`). */
  node?: string;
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
 * One call to a node: this machine's over its unix socket, a remote one over HTTPS with the app's credential there,
 * which Rust adds (`src-tauri/src/commands/node_fetch.rs`). The node's own refusals (401, 404) are answers; the
 * command rejects with `NODE_UNREACHABLE`, `NODE_TIMEOUT`, `NODE_BAD_ANSWER`, `NODE_PATH_REFUSED`,
 * `NODE_REQUEST_INVALID`, `BAD_NODE_SOCKET`, `NODE_UNKNOWN`, `NODE_NOT_PAIRED` or a `SECRET_*` code of the keychain.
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
  node?: string,
): Promise<NodeStreamAnswer> {
  return call<NodeStreamAnswer>("node_stream_open", {
    path,
    headers,
    channel,
    ...(node === undefined ? {} : { node }),
  });
}

/** Stops a stream; closing one that is not open is no error. */
export function nodeStreamClose(id: number): Promise<void> {
  return call<void>("node_stream_close", { id });
}

/** What the node's voice sends on its channel (`src-tauri/src/node/voice.rs`): text as it is, speech as base64. */
export type VoiceMessage =
  | { kind: "text"; text: string }
  | { kind: "audio"; data: string }
  | { kind: "closed"; code: number };

/** Opens the voice of a manager conversation on the node the window shows; resolves with its id once it is open. */
export function voiceOpen(path: string, channel: Channel<VoiceMessage>): Promise<number> {
  return call<number>("voice_open", { path, channel });
}

/** Sends text or base64 audio on an open voice. */
export function voiceSend(
  id: number,
  message: { text: string } | { audio: string },
): Promise<void> {
  return call<void>("voice_send", { id, ...message });
}

/** Ends a voice; ending one that is not open is no error. */
export function voiceClose(id: number): Promise<void> {
  return call<void>("voice_close", { id });
}

/** The id of this machine's node. */
export const LOCAL_NODE = "local";

/** A node the window can open (`src-tauri/src/commands/nodes_list.rs`). */
export interface NodeEntry {
  id: string;
  /**
   * `local`: this machine's, over its socket; `remote`: a node on another machine the app paired with; `ssh`: a node on
   * a server the app reaches through SSH.
   */
  kind: "local" | "remote" | "ssh";
  name: string;
  /** The socket of this machine's node, or the address of a remote one. */
  address: string;
  /** On a remote node, the id of the app's device there: `kodel web revoke <device>` unpairs it. */
  device?: string;
  /** Another window of the app shows it: choosing it brings that window forward. */
  openElsewhere: boolean;
}

export interface NodesAnswer {
  /** The node of this window; empty when the window asks which node to open. */
  current: string;
  /** This machine's node first. */
  nodes: NodeEntry[];
  setup: NodeSetup;
}

/** Whether this machine's node is set up in the app, and whether the window asks where tasks run (the first run). */
export interface NodeSetup {
  local: "on" | "off" | "unknown";
  /** Nothing is set up and no node answers on this machine: the window shows the first run's choice. */
  onboarding: boolean;
  /** Whether the app may start this machine's node. */
  canStart: boolean;
}

/** The nodes the window can open, and the open one. */
export function nodesList(): Promise<NodesAnswer> {
  return call<NodesAnswer>("nodes_list");
}

/** Opens another node, kept for the next start of the app. Rejects with `NODE_UNKNOWN`. */
export function nodeSelect(id: string): Promise<NodesAnswer> {
  return call<NodesAnswer>("node_select", { id });
}

/** Keeps whether this machine's node is set up; turned on, it is the open node (`node_setup`). */
export function nodeSetup(local: "on" | "off"): Promise<NodesAnswer> {
  return call<NodesAnswer>("node_setup", { local });
}

/**
 * Pairs a remote node with a code of `kodel web pair` there and opens it. Rust redeems the code and keeps the
 * device's credential in the keychain; the window never gets it. Rejects with `BAD_NODE_ADDRESS` (only https, or
 * http on a local network), `NODE_PAIR_REFUSED` (a wrong, used or old code), `NODE_UNREACHABLE`, `NODE_TIMEOUT`,
 * `NODE_BAD_ANSWER` (not a Kodel node) or a `SECRET_*` code of the keychain.
 */
export function nodePair(address: string, code: string, name?: string): Promise<NodesAnswer> {
  return call<NodesAnswer>("node_pair", {
    address,
    code,
    ...(name === undefined || name.trim() === "" ? {} : { name }),
  });
}

/** Forgets a remote node and its credential; its device stays paired there until `kodel web revoke`. */
export function nodeForget(id: string): Promise<NodesAnswer> {
  return call<NodesAnswer>("node_forget", { id });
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

/** What a notification is about: a run of a node (`LOCAL_NODE`, or the id of a remote node of `nodesList`). */
export interface NoteTarget {
  node: string;
  run: string;
}

/**
 * A system notification. Rejects with `NOTIFY_INVALID` for an empty or too long title, a too long body, a control
 * character (a line break is allowed in the body), or a target whose node or run is empty, longer than 256
 * characters or has a control character. Resolves once the system was handed it: whether it is shown is the
 * system's (a person may have turned notifications off). A click on it brings the window back and, with a
 * `target`, hands that to the channel of `notifyListen`.
 */
export function notify(title: string, body: string, target?: NoteTarget): Promise<void> {
  return call<void>("notify", { title, body, ...(target === undefined ? {} : { target }) });
}

/**
 * The channel the runs of clicked notifications come on (`src-tauri/src/commands/notify.rs`); the page that called
 * it last is told. A run clicked while no page listened (one that was loading) comes as soon as one does.
 */
export function notifyListen(channel: Channel<NoteTarget>): Promise<void> {
  return call<void>("notify_listen", { channel });
}

/**
 * The system's folder chooser (`src-tauri/src/commands/pick_folder.rs`): the folder, or `null` when the person
 * cancelled. Rejects with `PICK_INVALID` for an empty, too long or multi-line title, `PICK_FAILED` otherwise.
 */
export function pickFolder(title: string): Promise<{ path: string | null }> {
  return call<{ path: string | null }>("pick_folder", { title });
}

/**
 * Opens a web address in the person's default browser (`src-tauri/src/commands/open_external.rs`). Rejects with
 * `OPEN_INVALID` for anything but an `https:` or `http:` address with a host, `OPEN_FAILED` when the system could
 * not open it.
 */
export function openExternal(url: string): Promise<void> {
  return call<void>("open_external", { url });
}

/**
 * The port of this machine's loopback that leads to a forwarded port of a workspace on the remote node `id`
 * (`src-tauri/src/commands/forward_tunnel.rs`): `ws-<forward>.localhost:<port>` reaches it.
 */
export function forwardTunnel(
  id: string,
  project: string,
  forward: string,
): Promise<{ port: number }> {
  return call<{ port: number }>("forward_tunnel", { id, project, forward });
}

/** What the app's watch of its nodes says (`src-tauri/src/node/watch.rs`). */
export type WatchMessage =
  | { kind: "counts"; nodes: { node: string; waiting: number; live: boolean }[] }
  /** The list of nodes changed (paired, forgotten, set up): read `nodes_list` again. */
  | { kind: "nodes" };

/**
 * The window's channel for the app's watch of its nodes: what waits on each node and whether it answers, at once and
 * on every change, and a word when the list of nodes changed. The app counts the tray and tells notifications itself.
 */
export function nodesWatchListen(channel: Channel<WatchMessage>): Promise<void> {
  return call<void>("nodes_watch_listen", { channel });
}

/**
 * A window of its own for node `id`, or one that asks which node to open; a node another window shows brings that
 * window forward instead. The label of the window that shows it.
 */
export function windowOpen(id?: string): Promise<{ window: string }> {
  return call<{ window: string }>("window_open", id === undefined ? {} : { id });
}

/** How the app takes an update: it replaces itself (`.app`, AppImage), the person downloads it (deb), or none. */
export type UpdateInstall = "replace" | "download" | "none";

/** Which local node an install restarts: the one the app started, one the person runs, or none. */
export type UpdateNode = "app" | "theirs" | "none";

export interface UpdateCheck {
  install: UpdateInstall;
  /** The app's own version. */
  current: string;
  available: {
    version: string;
    notes: string | null;
    date: string | null;
    /** The release's page (where a deb is downloaded). */
    page: string | null;
  } | null;
  node: UpdateNode;
}

/** What an install says while it works (`src-tauri/src/commands/update.rs`). */
export type UpdateProgress =
  | { step: "downloading"; done: number; total: number | null }
  | { step: "installing" }
  | { step: "stopping_node"; pid: number }
  | { step: "node_left"; pid: number }
  | { step: "restarting" };

/**
 * Whether a newer release of the app is out (`src-tauri/src/commands/update.rs`). A build with no updater answers
 * `install: "none"`; a failed check rejects with `UPDATE_FAILED`.
 */
export function updateCheck(): Promise<UpdateCheck> {
  return call<UpdateCheck>("update_check");
}

/**
 * Installs the update the last check found, stops the node the app started and restarts the app: on success it never
 * resolves. Rejects with `UPDATE_UNAVAILABLE` (a deb, or no updater), `UPDATE_NONE`, `UPDATE_BUSY` or `UPDATE_FAILED`.
 */
export function updateInstall(onProgress: Channel<UpdateProgress>): Promise<void> {
  return call<void>("update_install", { onProgress });
}

/** Why the app does not get in to a server over SSH (`src-tauri/src/node/ssh.rs`). */
export type SshAuth =
  | "ok"
  | "no_key"
  | "key_not_on_server"
  | "key_not_in_agent"
  | "denied"
  | "host_unknown"
  | "host_changed"
  | "unknown_name"
  | "unreachable";

export interface SshFacts {
  os: string;
  arch: string;
  user: string;
  home: string;
  systemd: boolean;
  linger: boolean;
  /** Root, or in a group sudo lets in by default (sudo, wheel, admin); read from the groups only. */
  admin: boolean;
  node: string;
  git: string;
  kodel: string;
  nodeRunning: boolean;
}

export interface SshProbe {
  server: string;
  auth: SshAuth;
  detail: string;
  facts?: SshFacts;
  /** The commands of the fixes, to copy: `keygen`, `copyId`, `add`, `linger` (sudo on the server, in Terminal). */
  fixes: Record<"keygen" | "copyId" | "add" | "linger", string>;
  /** The agent the app sees (`SSH_AUTH_SOCK`). */
  agent: string;
  /** Terminal can be opened with a fix (macOS). */
  terminal: boolean;
}

/** The aliases of `~/.ssh/config`, for suggestions. */
export function sshHosts(): Promise<string[]> {
  return call<string[]>("ssh_hosts", {});
}

/** Gets in to `host` (an alias or `user@host[:port]`) with the person's keys, and says why not. */
export function sshProbe(host: string): Promise<SshProbe> {
  return call<SshProbe>("ssh_probe", { host });
}

/** Shows the server's host key in a dialog of the app and, on the person's yes, adds it to their `known_hosts`. */
export function sshTrustHost(host: string): Promise<{ fingerprint: string; trusted: boolean }> {
  return call<{ fingerprint: string; trusted: boolean }>("ssh_trust_host", { host });
}

/** Opens Terminal (macOS) with one of the fixes for `host`. */
export type SshFix = "keygen" | "copy_id" | "add" | "linger";

export function sshOpenTerminal(host: string, fix: SshFix): Promise<void> {
  return call<void>("ssh_open_terminal", { host, fix });
}

export interface InstallPlan {
  transport: "address" | "ssh";
  listenHost?: string;
  port?: number;
  selfUpdate: boolean;
  /** The installer may run `sudo -n` to turn linger on; without it, it never runs sudo. */
  sudo: boolean;
}

export type InstallLine =
  | { kind: "step"; step: string; state: "run" | "ok" | "warn" | "fail"; text: string }
  | { kind: "log"; line: string };

/**
 * Installs a node on `host` by `plan`, after the person said yes in a dialog of the app; the steps come on `channel`.
 * The node is then opened in this window: the new list.
 */
export function nodeInstall(
  host: string,
  plan: InstallPlan,
  channel: Channel<InstallLine>,
): Promise<{ list: NodesAnswer }> {
  return call<{ list: NodesAnswer }>("node_install", { host, plan, channel });
}

/** Stops this window's installation; what was done on the server stays. */
export function nodeInstallCancel(): Promise<void> {
  return call<void>("node_install_cancel", {});
}
