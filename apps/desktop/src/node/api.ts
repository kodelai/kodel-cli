/**
 * Whether the window's node is there and speaks the API of these screens, before the screens are shown. The calls
 * go through the shell (`ipc-fetch.ts`): to this machine's node over its unix socket, where the socket is the way in
 * (TASK-E63M), or to a remote node, where the shell adds the credential of the device it paired there.
 *
 * Every answer of a `/v1` node carries `Kodel-Api: <version>`; something that answers without it is not such a node.
 */
import { type Fetch, NODE_API_HEADER, NODE_API_VERSION } from "@kodel-ai/node-client";
import { NODE_ORIGIN } from "./ipc-fetch.ts";

/** The version of the node's API these screens speak: the node client's, the one source of it. */
export const API_VERSION = NODE_API_VERSION;
export const API_HEADER = NODE_API_HEADER;
/** How long a check of the node waits before it calls the node not running. */
export const PROBE_TIMEOUT_MS = 3_000;

/**
 * Where the window stands with its node; every state but `ready` is a screen of its own. `where` is where it looked:
 * the socket of this machine's node, or the address of a remote one.
 */
export type NodeState =
  | { kind: "connecting"; where: string }
  /** Nothing listens there, or the node does not answer in time. */
  | { kind: "unreachable"; where: string; detail: string }
  /** Something answers, but not in this API version: `got` is its `Kodel-Api`, `null` when it sends none. */
  | { kind: "api_mismatch"; where: string; got: string | null }
  /** The node answered with an error these screens do not expect, or the shell could not ask it. */
  | { kind: "error"; where: string; code: string; message: string }
  | { kind: "ready"; where: string };

/** A fetch that gives up after `ms`: a node that hangs is as good as one that is not running. */
async function fetchWithin(doFetch: Fetch, url: string, ms: number): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    return await doFetch(url, { method: "GET", signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** What a proxy answers for a server behind it that is not there: a node that is down or restarting. */
const GATEWAY_DOWN = new Set([502, 503, 504]);

/** The shell's codes that mean nothing answers there, as against a fault of the window or the shell. */
const NOT_THERE = new Set(["NODE_UNREACHABLE", "NODE_TIMEOUT", "NODE_BAD_ANSWER"]);

type Answer =
  | { kind: "answer"; res: Response; body: Record<string, unknown> | undefined }
  | Extract<NodeState, { kind: "unreachable" | "api_mismatch" | "error" }>;

/** One GET of the node, checked for the API version before anything else is read from it. */
async function get(where: string, path: string, doFetch: Fetch, ms: number): Promise<Answer> {
  let res: Response;
  try {
    res = await fetchWithin(doFetch, `${NODE_ORIGIN}${path}`, ms);
  } catch (e) {
    const code = (e as { code?: unknown } | undefined)?.code;
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && e.name === "AbortError") {
      return { kind: "unreachable", where, detail: `no answer within ${ms / 1000} s` };
    }
    if (typeof code === "string" && !NOT_THERE.has(code)) {
      return { kind: "error", where, code, message };
    }
    return { kind: "unreachable", where, detail: message };
  }
  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = await res.json();
    body = typeof parsed === "object" && parsed !== null ? (parsed as typeof body) : undefined;
  } catch {
    body = undefined;
  }
  const got = res.headers.get(API_HEADER);
  // A proxy in front of a node (Tailscale serve, a reverse proxy) answers 502-504 for it while the node is down or
  // restarting: nothing that speaks an API answered, so the node is away, not of another version, and is asked again.
  if (got === null && GATEWAY_DOWN.has(res.status)) {
    return {
      kind: "unreachable",
      where,
      detail: `the address answers ${res.status}: no node behind it`,
    };
  }
  if (got !== API_VERSION || body?.code === "unknown_api_version") {
    return { kind: "api_mismatch", where, got };
  }
  return { kind: "answer", res, body };
}

const failure = (
  where: string,
  path: string,
  res: Response,
  body: Record<string, unknown> | undefined,
): Extract<NodeState, { kind: "error" }> => ({
  kind: "error",
  where,
  code: typeof body?.code === "string" ? body.code : "bad_answer",
  message: typeof body?.message === "string" ? body.message : `${path} answered ${res.status}`,
});

/**
 * Checks the node: `GET /healthz` says it is there and speaks this API, then `GET /v1/projects` that it lets the
 * window in. A 401 there is, on this machine, a node that does not take its socket as the way in (older than
 * TASK-E63M); on a remote node, a device that was revoked there.
 */
export async function probeNode(
  where: string,
  doFetch: Fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
  remote = false,
): Promise<Exclude<NodeState, { kind: "connecting" }>> {
  const health = await get(where, "/healthz", doFetch, timeoutMs);
  if (health.kind !== "answer") return health;
  if (!health.res.ok) return failure(where, "/healthz", health.res, health.body);
  const listed = await get(where, "/v1/projects", doFetch, timeoutMs);
  if (listed.kind !== "answer") return listed;
  const { res, body } = listed;
  if (res.status === 401) {
    return remote
      ? {
          kind: "error",
          where,
          code: "not_paired",
          message:
            "The node no longer lets this app in: its device was revoked there (`kodel web revoke`). Pair it again with a new code of `kodel web pair`.",
        }
      : {
          kind: "error",
          where,
          code: "not_let_in",
          message:
            "The node did not let this app in over its socket: it may be a kodel older than the local sign-in. Update kodel.",
        };
  }
  if (!res.ok || body?.ok !== true) return failure(where, "/v1/projects", res, body);
  return { kind: "ready", where };
}
