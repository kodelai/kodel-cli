/**
 * The protocol between Kodel and a plugin process (TASK-PC62): JSON-RPC 2.0, one message per line
 * (NDJSON) over the process's stdin and stdout. stdout is the protocol only: the host shim sends
 * `console.*` to stderr, and a line that is not a protocol message ends the process.
 *
 * Calls: `initialize`, then `tasks.<method>` or `code.<method>` with the adapter's arguments. `$/cancel` (a
 * notification) asks the plugin to abort a call whose caller gave up; the deadline is Kodel's and is
 * kept by killing the process, not by asking.
 *
 * The plugin calls Kodel back with the methods of `HOST_METHODS` (`host.credential`). Its ids are strings, so
 * they never meet Kodel's numeric ones; Kodel answers each on stdin.
 */
import { ERROR_CODES, type ErrorCode } from "../errors";

export const PROTOCOL_LIMITS = {
  /** One message, either way. A longer line kills the process. */
  lineBytes: 4 * 1024 * 1024,
  /** How long `initialize` (the import of the entry and its `setup`) may take. */
  startMs: 10_000,
} as const;

/** The task methods a plugin may serve, as `tasks.<name>`. */
export const TASK_METHODS = [
  "resolveKey",
  "schema",
  "create",
  "get",
  "list",
  "update",
  "verify",
  "approve",
] as const;
export type TaskMethod = (typeof TASK_METHODS)[number];

/** What a plugin may ask of Kodel while it works. */
export const HOST_METHODS = ["host.credential"] as const;
export type HostMethod = (typeof HOST_METHODS)[number];

/** The most calls back a plugin may have waiting at once; one more ends the process. */
export const MAX_HOST_CALLS = 64;

/** A call from the plugin to Kodel: a string id, so it is never mistaken for an answer. */
export interface RpcPluginRequest {
  jsonrpc: "2.0";
  id: string;
  method: string;
  params?: unknown;
}

export interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface RpcError {
  code: number;
  message: string;
  /** `code` here is a Kodel error code the plugin chose (`TASK_AUTH_FAILED`, …), if any. */
  data?: { code?: string; details?: Record<string, unknown> };
}

export type RpcResponse =
  | { jsonrpc: "2.0"; id: number; result: unknown }
  | { jsonrpc: "2.0"; id: number; error: RpcError };

export interface InitializeParams {
  api: number;
  options: Record<string, unknown>;
  /** What the manifest declares, so the plugin cannot serve more. */
  surfaces: string[];
  /** The surfaces this process serves, of those; all of them when absent. */
  serve?: string[];
  /** The names of the tools the manifest declares (`tools` surface): the process serves these and no other. */
  tools?: string[];
  /** The project the plugin works for: its repositories, so a plugin needs no option to name them. */
  project?: { repos: ProjectRepo[] };
}

/** A git remote of the project's checkout: its name (`origin`) and its url. */
export interface ProjectRepo {
  remote: string;
  url: string;
}

export interface InitializeResult {
  api: number;
  /** What the plugin registered in `setup`: each surface with its methods (for `tools`, the tools' names). */
  provides: { tasks?: string[]; code?: string[]; tools?: string[] };
}

/** JSON-RPC's own codes; the plugin's failures use -32000. */
export const RPC_CODES = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  plugin: -32000,
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One line from the plugin, or `undefined` when it is not a protocol message (the process is ended). */
export function parsePluginLine(
  line: string,
): RpcResponse | RpcNotification | RpcPluginRequest | undefined {
  if (line.length > PROTOCOL_LIMITS.lineBytes) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(v) || v.jsonrpc !== "2.0") return undefined;
  if (typeof v.id === "number") {
    if ("result" in v && !("error" in v)) return { jsonrpc: "2.0", id: v.id, result: v.result };
    if (
      isRecord(v.error) &&
      typeof v.error.code === "number" &&
      typeof v.error.message === "string"
    ) {
      const error: RpcError = { code: v.error.code, message: v.error.message.slice(0, 4_000) };
      if (isRecord(v.error.data)) {
        const data: RpcError["data"] = {};
        if (typeof v.error.data.code === "string") data.code = v.error.data.code;
        if (isRecord(v.error.data.details)) data.details = v.error.data.details;
        error.data = data;
      }
      return { jsonrpc: "2.0", id: v.id, error };
    }
    return undefined;
  }
  if (typeof v.id === "string") {
    if (typeof v.method !== "string" || v.id === "" || v.id.length > 64) return undefined;
    return v.params === undefined
      ? { jsonrpc: "2.0", id: v.id, method: v.method }
      : { jsonrpc: "2.0", id: v.id, method: v.method, params: v.params };
  }
  if (typeof v.method === "string" && v.id === undefined) {
    return v.params === undefined
      ? { jsonrpc: "2.0", method: v.method }
      : { jsonrpc: "2.0", method: v.method, params: v.params };
  }
  return undefined;
}

/**
 * The task codes a plugin may answer with; anything else becomes `TASK_ADAPTER_FAILED`. A plugin
 * cannot claim a code that means something to the engine (`PLUGIN_UNTRUSTED`, `STATE_LOCKED`, …).
 */
export const PLUGIN_TASK_CODES: readonly ErrorCode[] = ERROR_CODES.filter(
  (c) => c.startsWith("TASK_") || c === "INVALID_TASK",
);

/** The code host codes a plugin may answer with; anything else becomes `CODE_ADAPTER_FAILED`. */
export const PLUGIN_CODE_CODES: readonly ErrorCode[] = ERROR_CODES.filter((c) =>
  c.startsWith("CODE_"),
);
