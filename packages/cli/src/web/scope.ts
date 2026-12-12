/**
 * Every path the node's web server answers, with its method and who may call it (TASK-JEGN): the router
 * serves only what is here, so this table is the whole surface and a test pins it.
 *
 * - `none`: the page's own files, the health check and the redeeming of a pairing code.
 * - `device`: a paired device, by its cookie or its credential as `Authorization: Bearer`: a person.
 * - `token`: an MCP client, by `Authorization: Bearer kodel_...`; a token opens nothing else.
 *
 * A paired device may issue a pairing code for another device (`POST /v1/pair/code`) and make, change and revoke the
 * tokens of MCP clients (`/v1/node/mcp-tokens`), as a person does at a terminal; a token changes nothing of either. The routes of `ADMIN_ROUTES` are the
 * person's own commands as calls (`kodel project add|rm|pause|resume`, `kodel agent doctor`, a `git clone` of a project,
 * the project settings the window may change, the node's own settings and its sign-in to GitHub): a paired device has the rights of the node's socket
 * (TASK-PSBC), so they are open to it from anywhere, and every call is audited (`docs/web.md`).
 */

export type RouteAuth = "none" | "device" | "token";
export type RouteMethod = "GET" | "POST" | "DELETE";

export interface ScopeRoute {
  readonly method: RouteMethod;
  readonly path: string;
  readonly auth: RouteAuth;
}

const P = "/v1/projects/{id}";
const R = `${P}/runs/{run}`;
const W = `${P}/workers/{wid}`;

export const SCOPE = [
  { method: "GET", path: "/", auth: "none" },
  { method: "GET", path: "/index.html", auth: "none" },
  { method: "GET", path: "/app.js", auth: "none" },
  { method: "GET", path: "/app.css", auth: "none" },
  { method: "GET", path: "/manifest.webmanifest", auth: "none" },
  { method: "GET", path: "/icon.svg", auth: "none" },
  { method: "GET", path: "/healthz", auth: "none" },
  { method: "POST", path: "/v1/pair", auth: "none" },
  // A paired device brings another one in from the window (TASK-PSBC): a one-time code, shown once.
  { method: "POST", path: "/v1/pair/code", auth: "device" },
  { method: "GET", path: "/v1/node", auth: "device" },
  // Whether the node can work on its own (`node/readiness.ts`): it only reads, so every paired device may ask.
  { method: "GET", path: "/v1/node/readiness", auth: "device" },
  { method: "GET", path: "/v1/projects", auth: "device" },
  // A pause of the node's queue, or of a project's: any paired device, from here or from afar; never a token.
  { method: "POST", path: "/v1/node/autostart", auth: "device" },
  { method: "POST", path: "/v1/projects/{id}/autostart", auth: "device" },
  { method: "GET", path: "/v1/inbox", auth: "device" },
  { method: "GET", path: "/v1/events", auth: "device" },
  // Conversations with a manager of the node (stage 4): the node's, not a project's. `engines` is a literal and
  // comes before `{manager}`.
  { method: "GET", path: "/v1/managers/engines", auth: "device" },
  { method: "GET", path: "/v1/managers", auth: "device" },
  { method: "POST", path: "/v1/managers", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}/events", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/send", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/interrupt", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/options", auth: "device" },
  { method: "GET", path: "/v1/node/manager", auth: "device" },
  { method: "POST", path: "/v1/node/manager", auth: "device" },
  { method: "POST", path: "/v1/managers/{manager}/stop", auth: "device" },
  // The voice of a conversation (`docs/voice.md`): a WebSocket, the node's only one; its Origin is checked as a write's.
  { method: "GET", path: "/v1/managers/{manager}/voice", auth: "device" },
  // A talk before its conversation exists: the voice's first question to the manager starts one.
  { method: "GET", path: "/v1/voice", auth: "device" },
  { method: "GET", path: "/v1/managers/{manager}/voice/talks", auth: "device" },
  // The node's voice providers (`docs/voice.md`): the person's, like the node's settings; a key never goes back.
  { method: "GET", path: "/v1/node/voice", auth: "device" },
  { method: "POST", path: "/v1/node/voice", auth: "device" },
  { method: "POST", path: "/v1/node/voice/{provider}", auth: "device" },
  { method: "DELETE", path: "/v1/node/voice/{provider}", auth: "device" },
  { method: "POST", path: "/v1/node/voice/{provider}/sample", auth: "device" },
  { method: "POST", path: "/v1/node/voice/{provider}/models", auth: "device" },
  { method: "GET", path: "/v1/engines", auth: "device" },
  // The node's own settings and its sign-in to GitHub (`docs/daemon.md`, "Connect GitHub"): a person's, like the
  // calls below; the token never goes back.
  { method: "GET", path: "/v1/node/settings", auth: "device" },
  { method: "POST", path: "/v1/node/settings", auth: "device" },
  { method: "GET", path: "/v1/node/github", auth: "device" },
  { method: "POST", path: "/v1/node/github/connect", auth: "device" },
  { method: "POST", path: "/v1/node/github/disconnect", auth: "device" },
  { method: "GET", path: "/v1/node/github/repos", auth: "device" },
  // The node's update of its own kodel (`node/self-update.ts`): only when its person started it with --self-update.
  { method: "GET", path: "/v1/node/update", auth: "device" },
  { method: "POST", path: "/v1/node/update", auth: "device" },
  { method: "POST", path: "/v1/projects/check", auth: "device" },
  { method: "POST", path: "/v1/projects/clone", auth: "device" },
  { method: "POST", path: "/v1/projects", auth: "device" },
  { method: "DELETE", path: P, auth: "device" },
  { method: "GET", path: `${P}/settings`, auth: "device" },
  { method: "POST", path: `${P}/settings`, auth: "device" },
  // The plugins of a project (TASK-PC62): data on the node until trust, which the node checks itself.
  { method: "GET", path: `${P}/plugins`, auth: "device" },
  { method: "POST", path: `${P}/plugins`, auth: "device" },
  { method: "DELETE", path: `${P}/plugins/{plugin}`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/update`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/options`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/trust`, auth: "device" },
  { method: "POST", path: `${P}/plugins/{plugin}/untrust`, auth: "device" },
  // The node's MCP connectors (TASK-YX58): its catalog, the person's approvals, its secrets, a project's grants.
  { method: "GET", path: "/v1/node/connectors", auth: "device" },
  { method: "POST", path: "/v1/node/connectors", auth: "device" },
  { method: "DELETE", path: "/v1/node/connectors/{connector}", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/probe", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/approve", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/unapprove", auth: "device" },
  { method: "POST", path: "/v1/node/connectors/{connector}/manager", auth: "device" },
  { method: "DELETE", path: "/v1/node/connectors/{connector}/manager", auth: "device" },
  // The plugins developed on the node (TASK-YX58): their working folders, the versions a person accepts, and the
  // conversations with the agent that develops one.
  { method: "GET", path: "/v1/node/plugins/proposals", auth: "device" },
  { method: "DELETE", path: "/v1/node/plugins/proposals/{proposal}", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/accept", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/versions", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/restore", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/sessions", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions", auth: "device" },
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}", auth: "device" },
  // biome-ignore format: one route a line, as the desktop's route table reads them (routes.rs)
  { method: "GET", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/events", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/send", auth: "device" },
  // biome-ignore format: one route a line, as the desktop's route table reads them (routes.rs)
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt", auth: "device" },
  { method: "POST", path: "/v1/node/plugins/dev/{plugin}/sessions/{session}/stop", auth: "device" },
  { method: "GET", path: "/v1/node/secrets", auth: "device" },
  { method: "POST", path: "/v1/node/secrets", auth: "device" },
  { method: "DELETE", path: "/v1/node/secrets/{name}", auth: "device" },
  { method: "GET", path: `${P}/connectors`, auth: "device" },
  { method: "POST", path: `${P}/connectors/{connector}/grant`, auth: "device" },
  { method: "DELETE", path: `${P}/connectors/{connector}/grant`, auth: "device" },
  // What `kodel plugin doctor` says, for the board's banner; and the policies of a task source, which the node keeps
  // outside a plugin's trust and only a person changes.
  { method: "GET", path: `${P}/plugins/doctor`, auth: "device" },
  { method: "POST", path: `${P}/sources/{source}/policies`, auth: "device" },
  // The secrets of a project (TASK-PSBC): written by the person, used by name, never sent back.
  { method: "GET", path: `${P}/secrets`, auth: "device" },
  { method: "POST", path: `${P}/secrets`, auth: "device" },
  { method: "DELETE", path: `${P}/secrets/{name}`, auth: "device" },
  { method: "GET", path: `${P}/me`, auth: "device" },
  { method: "GET", path: `${P}/runs`, auth: "device" },
  { method: "GET", path: R, auth: "device" },
  { method: "GET", path: `${R}/diff`, auth: "device" },
  // The run's feed (`@kodel-ai/run-feed`): its rail and every agent session of it, and its stream. Reading only.
  { method: "GET", path: `${R}/feed`, auth: "device" },
  { method: "GET", path: `${R}/feed/events`, auth: "device" },
  { method: "GET", path: `${R}/ask`, auth: "device" },
  { method: "POST", path: `${R}/ask`, auth: "device" },
  { method: "POST", path: `${R}/comments`, auth: "device" },
  { method: "DELETE", path: `${R}/comments`, auth: "device" },
  { method: "POST", path: `${R}/decisions/check`, auth: "device" },
  { method: "POST", path: `${R}/decisions`, auth: "device" },
  // The person's answer to a question a step asks (TASK-F8Y4), checked then written; not `ask`, the other way round.
  { method: "POST", path: `${R}/answers/check`, auth: "device" },
  { method: "POST", path: `${R}/answers`, auth: "device" },
  // A state changed outside kodel, shown and accepted by the person as `kodel ack` does.
  { method: "POST", path: `${R}/ack/check`, auth: "device" },
  { method: "POST", path: `${R}/ack`, auth: "device" },
  { method: "POST", path: `${R}/cancel/check`, auth: "device" },
  { method: "POST", path: `${R}/cancel/decide`, auth: "device" },
  { method: "POST", path: `${R}/stop`, auth: "device" },
  // A run made without a task tied to one afterwards (TS5), and the task drafted from its history.
  { method: "GET", path: `${R}/task/draft`, auth: "device" },
  { method: "POST", path: `${R}/task`, auth: "device" },
  { method: "GET", path: `${R}/agent`, auth: "device" },
  { method: "GET", path: `${R}/agent/events`, auth: "device" },
  { method: "POST", path: `${R}/agent/stop`, auth: "device" },
  { method: "POST", path: `${R}/agent/restart`, auth: "device" },
  { method: "POST", path: `${R}/agent/interrupt`, auth: "device" },
  { method: "POST", path: `${R}/agent/send`, auth: "device" },
  { method: "POST", path: `${R}/agent/question`, auth: "device" },
  // Where a run or a session works (RWSP): the machine, the folder, the branch. Reading only; `{ws}` is `run:<id>`,
  // `session:<wid>`, `ws:<id>` (the node's record of the folder) or `main`, as the manager's workspace tools name them.
  // The workspaces of the project from the node's records (TASK-WS), and taking one away: a person's action.
  // The repositories of the project (TASK-WS): a person adds and takes out, like the rest of its settings.
  { method: "GET", path: `${P}/repositories`, auth: "device" },
  { method: "POST", path: `${P}/repositories`, auth: "device" },
  { method: "POST", path: `${P}/repositories/{name}`, auth: "device" },
  { method: "DELETE", path: `${P}/repositories/{name}`, auth: "device" },
  // The forwarded ports of its workspaces (TASK-WS): a link to open one, closing and sharing are the person's.
  { method: "GET", path: `${P}/forwards`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/link`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/close`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/share`, auth: "device" },
  { method: "POST", path: `${P}/forwards/{forward}/unshare`, auth: "device" },
  // Two-way bytes to one forward (an upgrade, a client's only): the desktop's tunnel to a node on another machine.
  { method: "GET", path: `${P}/forwards/{forward}/tunnel`, auth: "device" },
  { method: "GET", path: `${P}/workspaces`, auth: "device" },
  { method: "DELETE", path: `${P}/workspaces/{ws}`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/tree`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/view`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/changes`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/log`, auth: "device" },
  { method: "GET", path: `${P}/workspaces/{ws}/commits/{sha}`, auth: "device" },
  { method: "GET", path: `${P}/workers`, auth: "device" },
  { method: "POST", path: `${P}/workers`, auth: "device" },
  { method: "GET", path: W, auth: "device" },
  { method: "GET", path: `${W}/events`, auth: "device" },
  { method: "POST", path: `${W}/send`, auth: "device" },
  { method: "POST", path: `${W}/interrupt`, auth: "device" },
  { method: "POST", path: `${W}/model`, auth: "device" },
  { method: "POST", path: `${W}/stop`, auth: "device" },
  { method: "GET", path: `${W}/task/draft`, auth: "device" },
  { method: "POST", path: `${W}/task`, auth: "device" },
  { method: "GET", path: `${P}/engines`, auth: "device" },
  // The project's pipelines (`docs/pipelines.md`): read, checked by the engine, saved by the person; the agent's
  // proposals accepted or dropped by the person. `check` is a literal and comes before `{name}`.
  { method: "GET", path: `${P}/pipelines`, auth: "device" },
  { method: "POST", path: `${P}/pipelines`, auth: "device" },
  { method: "POST", path: `${P}/pipelines/check`, auth: "device" },
  { method: "GET", path: `${P}/pipelines/{name}`, auth: "device" },
  { method: "GET", path: `${P}/pipelines/{name}/versions/{n}`, auth: "device" },
  { method: "GET", path: `${P}/proposals/{name}`, auth: "device" },
  { method: "POST", path: `${P}/proposals/{name}/accept`, auth: "device" },
  { method: "POST", path: `${P}/proposals/{name}/discard`, auth: "device" },
  { method: "GET", path: `${P}/tasks`, auth: "device" },
  { method: "POST", path: `${P}/tasks`, auth: "device" },
  { method: "GET", path: `${P}/tasks/{key}`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/comments`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/publish`, auth: "device" },
  // A person's approval of a task an agent made or changed, as `kodel task approve` does.
  { method: "POST", path: `${P}/tasks/{key}/approve`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/start`, auth: "device" },
  // The node's MCP access (`web/mcp-access.ts`): the person's, from the window, like `kodel web token`; a token never
  // reaches it. `mcp-access` and `mcp-tokens` are literals of their own, not under `/v1/node/mcp`.
  { method: "GET", path: "/v1/node/mcp-access", auth: "device" },
  { method: "POST", path: "/v1/node/mcp-access", auth: "device" },
  { method: "POST", path: "/v1/node/mcp-tokens", auth: "device" },
  { method: "POST", path: "/v1/node/mcp-tokens/{token}", auth: "device" },
  { method: "DELETE", path: "/v1/node/mcp-tokens/{token}", auth: "device" },
  // The node's manager over MCP: a token and nothing else, served while MCP access is on.
  { method: "POST", path: "/v1/node/mcp", auth: "token" },
  { method: "GET", path: "/v1/node/mcp", auth: "token" },
  { method: "DELETE", path: "/v1/node/mcp", auth: "token" },
] as const satisfies readonly ScopeRoute[];

export type Route = (typeof SCOPE)[number];
type KeyOf<T> = T extends { method: infer M extends string; path: infer A extends string }
  ? `${M} ${A}`
  : never;
/** A route as `<METHOD> <path pattern>`, the key the server dispatches on. */
export type RouteKey = KeyOf<Route>;

export const routeKey = (r: ScopeRoute): RouteKey => `${r.method} ${r.path}` as RouteKey;

/** The routes the event streams and the MCP endpoints are: served on the socket, not by the handler. */
export const STREAM_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/events",
  "GET /v1/managers/{manager}/events",
  "GET /v1/node/plugins/dev/{plugin}/sessions/{session}/events",
  `GET ${R}/agent/events`,
  `GET ${R}/feed/events`,
  `GET ${W}/events`,
]);
/** The routes taken only as a WebSocket upgrade: a page's Origin is checked on them as on a write. */
export const UPGRADE_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/managers/{manager}/voice",
  "GET /v1/voice",
]);
/** The routes of the voice: answered by the node's voice (`voice/node-voice.ts`, `voice/talks.ts`). */
export const VOICE_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/managers/{manager}/voice/talks",
  "GET /v1/node/voice",
  "POST /v1/node/voice",
  "POST /v1/node/voice/{provider}",
  "DELETE /v1/node/voice/{provider}",
  "POST /v1/node/voice/{provider}/sample",
  "POST /v1/node/voice/{provider}/models",
]);
/** The routes taken only as a connection upgrade, by the server (`server.ts`): the tunnel of a forwarded port. */
export const TUNNEL_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  `GET ${P}/forwards/{forward}/tunnel`,
]);
/** The person's commands as calls: audited, with the project looked up in the registry (`handler.ts`). */
export const ADMIN_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/engines",
  "GET /v1/node/settings",
  "POST /v1/node/settings",
  "GET /v1/node/github",
  "POST /v1/node/github/connect",
  "POST /v1/node/github/disconnect",
  "GET /v1/node/github/repos",
  "POST /v1/projects/check",
  "POST /v1/projects/clone",
  "POST /v1/projects",
  `DELETE ${P}`,
  `GET ${P}/settings`,
  `POST ${P}/settings`,
]);
/** The routes of a project's plugins and its secrets: answered by the node's plugins port, `web/plugins.ts`. */
export const PLUGIN_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  `GET ${P}/plugins`,
  `POST ${P}/plugins`,
  `DELETE ${P}/plugins/{plugin}`,
  `POST ${P}/plugins/{plugin}/update`,
  `POST ${P}/plugins/{plugin}/options`,
  `POST ${P}/plugins/{plugin}/trust`,
  `POST ${P}/plugins/{plugin}/untrust`,
  `GET ${P}/plugins/doctor`,
  `POST ${P}/sources/{source}/policies`,
  `GET ${P}/secrets`,
  `POST ${P}/secrets`,
  `DELETE ${P}/secrets/{name}`,
]);
/** The routes of the node's connectors and its secrets: answered by the node's connectors port, `web/connectors.ts`. */
export const CONNECTOR_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/connectors",
  "POST /v1/node/connectors",
  "DELETE /v1/node/connectors/{connector}",
  "POST /v1/node/connectors/{connector}/probe",
  "POST /v1/node/connectors/{connector}/approve",
  "POST /v1/node/connectors/{connector}/unapprove",
  "POST /v1/node/connectors/{connector}/manager",
  "DELETE /v1/node/connectors/{connector}/manager",
  "GET /v1/node/secrets",
  "POST /v1/node/secrets",
  "DELETE /v1/node/secrets/{name}",
  `GET ${P}/connectors`,
  `POST ${P}/connectors/{connector}/grant`,
  `DELETE ${P}/connectors/{connector}/grant`,
]);
/** The routes of the plugins developed on the node: answered by `web/plugin-dev.ts` (TASK-YX58). */
export const PLUGIN_DEV_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/plugins/proposals",
  "DELETE /v1/node/plugins/proposals/{proposal}",
  "GET /v1/node/plugins/dev",
  "POST /v1/node/plugins/dev",
  "GET /v1/node/plugins/dev/{plugin}",
  "POST /v1/node/plugins/dev/{plugin}/accept",
  "GET /v1/node/plugins/dev/{plugin}/versions",
  "POST /v1/node/plugins/dev/{plugin}/restore",
  "GET /v1/node/plugins/dev/{plugin}/sessions",
  "POST /v1/node/plugins/dev/{plugin}/sessions",
  "GET /v1/node/plugins/dev/{plugin}/sessions/{session}",
  "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/send",
  "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt",
  "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/stop",
]);
export const isMcpRoute = (key: RouteKey): boolean => key.endsWith(" /v1/node/mcp");
/** The routes of the node's MCP access: answered by `web/mcp-access.ts`. */
export const MCP_ACCESS_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  "GET /v1/node/mcp-access",
  "POST /v1/node/mcp-access",
  "POST /v1/node/mcp-tokens",
  "POST /v1/node/mcp-tokens/{token}",
  "DELETE /v1/node/mcp-tokens/{token}",
]);

/**
 * Whether a `{name}` of the address, decoded, could be read as a path (`..`, a separator, a control character): no id,
 * name, key or number of the node's is one, and a route that puts its name into a path would leave its folder with it.
 * `matchRoute` decodes every `{name}`, so a route that does so refuses such a name itself.
 */
export function pathLikeParam(value: string): boolean {
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type RouteMatch =
  | { found: true; route: Route; key: RouteKey; params: Record<string, string> }
  | { found: false; status: 404 | 405 };

const segmentsOf = (path: string): string[] => (path === "/" ? [] : path.slice(1).split("/"));

const COMPILED = SCOPE.map((route) => ({ route, parts: segmentsOf(route.path) }));

/** The route a request is for, with the decoded `{name}`s; HEAD is matched as GET. */
export function matchRoute(method: string, path: string): RouteMatch {
  const asked = method === "HEAD" ? "GET" : method;
  const parts = segmentsOf(path);
  let pathKnown = false;
  for (const { route, parts: pattern } of COMPILED) {
    if (pattern.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pattern.length && ok; i++) {
      const want = pattern[i] ?? "";
      const got = parts[i] ?? "";
      if (want.startsWith("{")) {
        let value: string;
        try {
          value = decodeURIComponent(got);
        } catch {
          value = "";
        }
        if (value === "") ok = false;
        else params[want.slice(1, -1)] = value;
      } else if (want !== got) ok = false;
    }
    if (!ok) continue;
    pathKnown = true;
    if (route.method === asked) return { found: true, route, key: routeKey(route), params };
  }
  return { found: false, status: pathKnown ? 405 : 404 };
}
