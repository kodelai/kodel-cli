/**
 * A fake Kodel node of the `/v1` API (TASK-JEGN), for the unit tests of the node layer and the end-to-end tests
 * of the window. It holds to the plan of that API as far as these screens use it; it is not the node and checks
 * nothing of the node's own work.
 *
 * - every answer carries `Kodel-Api: 1`; a path under another version answers 404 `unknown_api_version`;
 * - errors are `{ ok: false, code, message }`;
 * - `GET /healthz` and `POST /v1/pair` need no device; everything else under `/v1` wants
 *   `Authorization: Bearer <token>`;
 * - `GET /v1/node`, `/v1/projects`, `/v1/inbox`, and the stream `/v1/events` (`event: node` with the projects,
 *   `event: runs` with one project's runs);
 * - per project, what the shared screens ask of it here: `me` and `runs`.
 *
 * The webview is another origin than the node, so the node answers CORS, preflights included, and exposes
 * `Kodel-Api`: a real node must do the same for the desktop to work (`docs/desktop.md`).
 *
 * `mode` makes it misbehave the ways the screens must show: `down` drops every connection, `no-header` answers
 * without `Kodel-Api` (an older kodel), `other-version` speaks version 2. The tests change it with `POST /__test`
 * (a body of `{ mode?, token?, projects? }`) or, in the same process, through the returned handle.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeMode = "ok" | "down" | "no-header" | "other-version";

export interface FakeProject {
  id: string;
  state: "active" | "idle" | "off" | "error" | "missing";
  serve: boolean;
  serving_since?: number;
  reason?: string;
}

export interface FakeSession {
  id: string;
  title: string;
  pipeline: string;
  status: "waiting" | "running" | "done" | "failed" | "canceled";
  step: string;
  since: number;
  steps: never[];
  log: string[];
}

export interface FakeNodeOptions {
  token?: string;
  mode?: FakeMode;
  projects?: FakeProject[];
  /** The port to listen on; 0 (the default) takes a free one. */
  port?: number;
}

export interface FakeNode {
  url: string;
  token: string;
  mode: FakeMode;
  projects: FakeProject[];
  sessions: Map<string, FakeSession[]>;
  /** Sends `event: runs` for a project to every open stream. */
  emitRuns(project: string): void;
  /** Sends `event: node` to every open stream (its projects changed). */
  emitNode(): void;
  close(): Promise<void>;
}

export const FAKE_TOKEN = "kt_fake_device_token";

export const FAKE_PROJECTS: FakeProject[] = [
  { id: "etude", state: "active", serve: true, serving_since: 1_764_590_000_000 },
  { id: "notes", state: "idle", serve: false },
  { id: "gone", state: "missing", serve: false, reason: "the folder is not there" },
];

export function fakeSessions(now = Date.now()): Map<string, FakeSession[]> {
  const run = (
    id: string,
    title: string,
    status: FakeSession["status"],
    step: string,
  ): FakeSession => ({
    id,
    title,
    pipeline: "dev",
    status,
    step,
    since: now - 60_000,
    steps: [],
    log: [],
  });
  return new Map([
    [
      "etude",
      [
        run("r-gate", "Add a --json flag", "waiting", "review"),
        run("r-work", "Fix the login timeout", "running", "implement"),
      ],
    ],
    ["notes", []],
  ]);
}

function me(project: string) {
  return {
    ok: true,
    device: { id: "dev-1", name: "Desktop test" },
    project,
    source: "project",
    canDecide: false,
    canComment: false,
    canAsk: false,
    canTasks: false,
    canCommentTask: false,
    canCreateTask: false,
    canCancel: false,
    canStartTask: false,
    canStopAgent: false,
    canChat: false,
  };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of req) text += chunk;
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function startFakeNode(options: FakeNodeOptions = {}): Promise<FakeNode> {
  const streams = new Set<ServerResponse>();
  let eventId = 0;

  const state = {
    url: "",
    token: options.token ?? FAKE_TOKEN,
    mode: options.mode ?? ("ok" as FakeMode),
    projects: options.projects ?? structuredClone(FAKE_PROJECTS),
    sessions: fakeSessions(),
  };

  const send = (res: ServerResponse, event: string, data: unknown) => {
    eventId += 1;
    res.write(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  /** What waits for a person across the projects: one `gate` entry for each waiting run. */
  const inboxOf = () =>
    [...state.sessions].flatMap(([project, list]) =>
      list
        .filter((r) => r.status === "waiting")
        .map((r) => ({ project, kind: "gate", run_id: r.id, title: r.title })),
    );
  const runsOf = (project: string) => ({
    project,
    sessions: state.sessions.get(project) ?? [],
    proposals: 0,
  });

  const server = createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "fake_failed", message: String(e) }));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;

    // The handle of the tests, outside the API and its modes.
    if (path === "/__test" && req.method === "POST") {
      const body = (await readBody(req)) as Partial<typeof state> | undefined;
      if (body?.mode) state.mode = body.mode;
      if (body?.token) state.token = body.token;
      if (body?.projects) state.projects = body.projects;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      for (const s of streams) send(s, "node", { projects: state.projects });
      return;
    }

    if (state.mode === "down") {
      req.socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    const headers: Record<string, string> = {
      ...(state.mode === "no-header"
        ? {}
        : { "kodel-api": state.mode === "other-version" ? "2" : "1" }),
      ...(origin
        ? {
            "access-control-allow-origin": origin,
            "access-control-allow-headers": "authorization, content-type, last-event-id",
            "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
            "access-control-expose-headers": "Kodel-Api",
            vary: "Origin",
          }
        : {}),
    };
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const fail = (status: number, code: string, message: string) =>
      json(status, { ok: false, code, message });

    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (path === "/healthz" && req.method === "GET") return json(200, { ok: true });

    const version = /^\/v(\d+)(\/|$)/.exec(path);
    if (!version) return fail(404, "not_found", `No route ${path}.`);
    if (version[1] !== "1" || state.mode === "other-version") {
      return fail(
        404,
        "unknown_api_version",
        `This node does not speak API version ${version[1]}.`,
      );
    }
    if (path === "/v1/pair" && req.method === "POST") {
      return fail(400, "bad_code", "This pairing code is not valid.");
    }
    if (req.headers.authorization !== `Bearer ${state.token}`) {
      return fail(401, "unauthorized", "This device is not signed in.");
    }

    if (req.method === "GET" && path === "/v1/node") {
      return json(200, { ok: true, node: { name: "fake", version: "0.0.0-fake" } });
    }
    if (req.method === "GET" && path === "/v1/projects") {
      return json(200, { ok: true, projects: state.projects });
    }
    if (req.method === "GET" && path === "/v1/inbox")
      return json(200, { ok: true, entries: inboxOf() });
    if (req.method === "GET" && path === "/v1/events") {
      res.writeHead(200, {
        ...headers,
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      streams.add(res);
      req.on("close", () => streams.delete(res));
      send(res, "node", { projects: state.projects });
      for (const p of state.projects) send(res, "runs", runsOf(p.id));
      return;
    }

    const project = /^\/v1\/projects\/([^/]+)\/(.+)$/.exec(path);
    if (project?.[1] && project[2]) {
      const id = decodeURIComponent(project[1]);
      if (!state.projects.some((p) => p.id === id)) {
        return fail(404, "project_not_found", `No project ${id}.`);
      }
      if (req.method === "GET" && project[2] === "me") return json(200, me(id));
      if (req.method === "GET" && project[2] === "runs") {
        const { sessions, proposals } = runsOf(id);
        return json(200, { ok: true, sessions, proposals });
      }
    }
    return fail(404, "not_found", `No route ${req.method} ${path}.`);
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}`;

  return Object.assign(state, {
    emitRuns(project: string) {
      for (const s of streams) send(s, "runs", runsOf(project));
    },
    emitNode() {
      for (const s of streams) send(s, "node", { projects: state.projects });
    },
    close() {
      for (const s of streams) s.end();
      streams.clear();
      // Bun's server may already count itself closed once its connections are gone; that is closed enough.
      return new Promise<void>((resolve, reject) => {
        server.close((e) =>
          e && (e as { code?: string }).code !== "ERR_SERVER_NOT_RUNNING" ? reject(e) : resolve(),
        );
        server.closeAllConnections();
      });
    },
  });
}
