/**
 * Every path the node's web server answers, with its method and who may call it (TASK-JEGN): the router
 * serves only what is here, so this table is the whole surface and a test pins it.
 *
 * - `none`: the page's own files, the health check and the redeeming of a pairing code.
 * - `device`: a paired device, by its cookie: a person.
 * - `token`: an MCP client, by `Authorization: Bearer kodel_...`; a token opens nothing else.
 *
 * Nothing here changes the registry, the devices or the tokens, or issues a pairing code: those are a
 * person's commands at a terminal.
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

export const SCOPE = [
  { method: "GET", path: "/", auth: "none" },
  { method: "GET", path: "/index.html", auth: "none" },
  { method: "GET", path: "/app.js", auth: "none" },
  { method: "GET", path: "/app.css", auth: "none" },
  { method: "GET", path: "/manifest.webmanifest", auth: "none" },
  { method: "GET", path: "/icon.svg", auth: "none" },
  { method: "GET", path: "/healthz", auth: "none" },
  { method: "POST", path: "/v1/pair", auth: "none" },
  { method: "GET", path: "/v1/node", auth: "device" },
  { method: "GET", path: "/v1/projects", auth: "device" },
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
  { method: "POST", path: "/v1/managers/{manager}/stop", auth: "device" },
  { method: "GET", path: `${P}/me`, auth: "device" },
  { method: "GET", path: `${P}/runs`, auth: "device" },
  { method: "GET", path: R, auth: "device" },
  { method: "GET", path: `${R}/diff`, auth: "device" },
  { method: "GET", path: `${R}/ask`, auth: "device" },
  { method: "POST", path: `${R}/ask`, auth: "device" },
  { method: "POST", path: `${R}/comments`, auth: "device" },
  { method: "DELETE", path: `${R}/comments`, auth: "device" },
  { method: "POST", path: `${R}/decisions/check`, auth: "device" },
  { method: "POST", path: `${R}/decisions`, auth: "device" },
  { method: "POST", path: `${R}/cancel/check`, auth: "device" },
  { method: "POST", path: `${R}/cancel/decide`, auth: "device" },
  { method: "GET", path: `${R}/agent`, auth: "device" },
  { method: "GET", path: `${R}/agent/events`, auth: "device" },
  { method: "POST", path: `${R}/agent/stop`, auth: "device" },
  { method: "POST", path: `${R}/agent/interrupt`, auth: "device" },
  { method: "POST", path: `${R}/agent/send`, auth: "device" },
  { method: "GET", path: `${P}/tasks`, auth: "device" },
  { method: "POST", path: `${P}/tasks`, auth: "device" },
  { method: "GET", path: `${P}/tasks/{key}`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/comments`, auth: "device" },
  { method: "POST", path: `${P}/tasks/{key}/start`, auth: "device" },
  { method: "POST", path: `${P}/mcp`, auth: "token" },
  { method: "GET", path: `${P}/mcp`, auth: "token" },
  { method: "DELETE", path: `${P}/mcp`, auth: "token" },
  { method: "POST", path: "/mcp", auth: "token" },
  { method: "GET", path: "/mcp", auth: "token" },
  { method: "DELETE", path: "/mcp", auth: "token" },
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
  `GET ${R}/agent/events`,
]);
export const isMcpRoute = (key: RouteKey): boolean =>
  key.endsWith(" /mcp") || key.endsWith("/{id}/mcp");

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
