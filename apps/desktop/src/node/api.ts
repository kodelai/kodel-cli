/**
 * The node-level calls of the desktop app: whether a node is there and speaks our API, and its projects. The
 * screens of one project go through `@kodel-ai/node-client` (see `routes.ts`); this file holds only what that
 * client does not know yet, the `/v1` routes above a project. Kept thin on purpose: the node's `/v1` contract
 * (TASK-JEGN) may still move.
 *
 * Every answer of a `/v1` node carries `Kodel-Api: <version>`; an address that answers without it is not such a
 * node (an older `kodel web`, something else on the port). A cross-origin page reads that header only when the
 * node lists it in `Access-Control-Expose-Headers`.
 */
import type { Fetch } from "@kodel-ai/node-client";

/** The version of the node's API these screens speak. */
export const API_VERSION = "1";
export const API_HEADER = "kodel-api";
/** How long a check of the node waits before it calls the node not running. */
export const PROBE_TIMEOUT_MS = 3_000;

export type ProjectState = "active" | "idle" | "off" | "error" | "missing";
const PROJECT_STATES: readonly string[] = ["active", "idle", "off", "error", "missing"];

export interface Project {
  id: string;
  state: ProjectState;
  /** Whether `kodel serve` works this project. */
  serve: boolean;
  /** Since when it does, in milliseconds. */
  servingSince?: number;
  /** Why the project is in `error` or `missing`. */
  reason?: string;
}

/** Where the window stands with its node; every state but `ready` is a screen of its own. */
export type NodeState =
  | { kind: "connecting"; address: string }
  /** Nothing answers at the address, or it does not answer in time. */
  | { kind: "unreachable"; address: string; detail: string }
  /** Something answers, but not in this API version: `got` is its `Kodel-Api`, `null` when it sends none. */
  | { kind: "api_mismatch"; address: string; got: string | null }
  /** The node wants a device: none was given (`no_token`), or it refused the one given (`rejected`). */
  | { kind: "signed_out"; address: string; reason: "no_token" | "rejected" }
  /** The node answered with an error these screens do not expect. */
  | { kind: "error"; address: string; code: string; message: string }
  | { kind: "ready"; address: string; projects: Project[] };

export interface NodeTarget {
  address: string;
  /** The device token, or undefined when the app has none for this node (`credentials.ts`). */
  token: string | undefined;
}

export const authHeaders = (token: string | undefined): Record<string, string> =>
  token === undefined ? {} : { authorization: `Bearer ${token}` };

/** A fetch that gives up after `ms`: a node that hangs is as good as one that is not running. */
async function fetchWithin(
  doFetch: Fetch,
  url: string,
  init: RequestInit,
  ms: number,
): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    return await doFetch(url, { ...init, signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

type Answer =
  | { kind: "answer"; res: Response; body: Record<string, unknown> | undefined }
  | Extract<NodeState, { kind: "unreachable" | "api_mismatch" }>;

/** One GET of the node, checked for the API version before anything else is read from it. */
async function get(
  target: NodeTarget,
  path: string,
  doFetch: Fetch,
  timeoutMs: number,
): Promise<Answer> {
  const { address } = target;
  let res: Response;
  try {
    res = await fetchWithin(
      doFetch,
      `${address}${path}`,
      { method: "GET", credentials: "omit", headers: authHeaders(target.token) },
      timeoutMs,
    );
  } catch (e) {
    const detail =
      e instanceof Error && e.name === "AbortError"
        ? `no answer within ${timeoutMs / 1000} s`
        : e instanceof Error
          ? e.message
          : String(e);
    return { kind: "unreachable", address, detail };
  }
  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = await res.json();
    body = typeof parsed === "object" && parsed !== null ? (parsed as typeof body) : undefined;
  } catch {
    body = undefined;
  }
  const got = res.headers.get(API_HEADER);
  if (got !== API_VERSION || body?.code === "unknown_api_version") {
    return { kind: "api_mismatch", address, got };
  }
  return { kind: "answer", res, body };
}

/** One project of `/v1/projects`, or undefined for an entry that is not one (it is left out, not guessed). */
export function toProject(raw: unknown): Project | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== "string" || p.id === "") return undefined;
  if (typeof p.state !== "string" || !PROJECT_STATES.includes(p.state)) return undefined;
  return {
    id: p.id,
    state: p.state as ProjectState,
    serve: p.serve === true,
    ...(typeof p.serving_since === "number" ? { servingSince: p.serving_since } : {}),
    ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
  };
}

/**
 * Checks the node and lists its projects: `GET /healthz` (no device needed) says it is there and speaks this
 * API, then `GET /v1/projects` with the device's token.
 */
export async function probeNode(
  target: NodeTarget,
  doFetch: Fetch = (input, init) => fetch(input, init),
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<Exclude<NodeState, { kind: "connecting" }>> {
  const { address } = target;
  const health = await get({ address, token: undefined }, "/healthz", doFetch, timeoutMs);
  if (health.kind !== "answer") return health;
  if (!health.res.ok) {
    return {
      kind: "error",
      address,
      code: String(health.body?.code ?? "unhealthy"),
      message: String(health.body?.message ?? `/healthz answered ${health.res.status}`),
    };
  }
  if (target.token === undefined) return { kind: "signed_out", address, reason: "no_token" };
  const listed = await get(target, "/v1/projects", doFetch, timeoutMs);
  if (listed.kind !== "answer") return listed;
  const { res, body } = listed;
  if (res.status === 401) return { kind: "signed_out", address, reason: "rejected" };
  if (!res.ok || body?.ok !== true || !Array.isArray(body.projects)) {
    return {
      kind: "error",
      address,
      code: typeof body?.code === "string" ? body.code : "bad_answer",
      message:
        typeof body?.message === "string" ? body.message : `/v1/projects answered ${res.status}`,
    };
  }
  const projects = body.projects.map(toProject).filter((p): p is Project => p !== undefined);
  return { kind: "ready", address, projects };
}
