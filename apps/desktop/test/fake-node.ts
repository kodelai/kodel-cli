/**
 * A fake Kodel node of the `/v1` API (TASK-JEGN) on a unix socket, as the node listens for the local sign-in
 * (TASK-E63M), for the unit tests of the node layer and the end-to-end tests of the window. It holds to that API
 * as far as these screens use it; it is not the node and checks nothing of the node's own work.
 *
 * - it listens on `<dir>/node.sock` in a temporary folder of its own; a request on the socket is the local
 *   person, so nothing asks for a device or a token;
 * - every answer carries `Kodel-Api: 1`; a path under another version answers 404 `unknown_api_version`;
 * - errors are `{ ok: false, code, message }`;
 * - `GET /healthz`, `/v1/node`, `/v1/projects`, `/v1/inbox`, the stream `/v1/events` (`event: node` with the projects,
 *   `event: runs`), and per project `me`, `runs` and `tasks` (read, and `POST` to create one; a project without
 *   tasks answers `off`).
 *
 * `mode` makes it misbehave the ways the screens must show: `down` drops every connection, `no-header` answers
 * without `Kodel-Api` (an older kodel), `other-version` speaks version 2, `not-local` refuses `/v1` with 401 (a node
 * that does not take its socket as the way in). The tests change it with `POST /__test` over the socket (a body of
 * `{ mode?, projects? }`, see `setFakeNode`) or, in the same process, through the returned handle.
 */
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type FakeMode = "ok" | "down" | "no-header" | "other-version" | "not-local";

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
  taskKey?: string;
  /** What a waiting run waits for: `approve` a gate, `paused` a pause. */
  need?: "approve" | "paused" | "hand_edit" | "pipeline_edit";
  step: string;
  since: number;
  steps: never[];
  log: string[];
}

/** A task as the node lists it (`TaskRow`). */
export interface FakeTask {
  key: string;
  title: string;
  state: "todo" | "progress" | "done";
  status: string;
  runCount: number;
  waitsForApproval?: boolean;
  blockedBy?: string[];
  body?: string;
}

export interface FakeNodeOptions {
  mode?: FakeMode;
  projects?: FakeProject[];
  /** Where to listen; a socket in a temporary folder of its own when absent. */
  socket?: string;
}

/** What `POST /__test` changes: `sessions` replaces the runs of the projects it names and sends `event: runs` for them. */
export interface FakeChange {
  mode?: FakeMode;
  projects?: FakeProject[];
  sessions?: Record<string, FakeSession[]>;
}

export interface FakeNode {
  /** The node's socket. */
  socket: string;
  mode: FakeMode;
  projects: FakeProject[];
  sessions: Map<string, FakeSession[]>;
  /** The tasks of the projects that have them on. */
  tasks: Map<string, FakeTask[]>;
  /** Sends `event: runs` for a project to every open stream. */
  emitRuns(project: string): void;
  /** Sends `event: node` to every open stream (its projects changed). */
  emitNode(): void;
  close(): Promise<void>;
}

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
        {
          ...run("r-gate", "Add a --json flag", "waiting", "review"),
          need: "approve",
          taskKey: "T-1",
        },
        run("r-work", "Fix the login timeout", "running", "implement"),
      ],
    ],
    ["notes", []],
  ]);
}

/** The tasks of `etude`: one its waiting run works on, one the node's serve would start, one an agent made. */
export function fakeTasks(): Map<string, FakeTask[]> {
  const task = (key: string, title: string, state: FakeTask["state"]): FakeTask => ({
    key,
    title,
    state,
    status: state,
    runCount: 0,
  });
  return new Map([
    [
      "etude",
      [
        { ...task("T-1", "Add a --json flag", "progress"), runCount: 1 },
        { ...task("T-2", "Write the release notes", "todo"), body: "List what changed since 0.1." },
        { ...task("T-3", "Try the new parser", "todo"), waitsForApproval: true },
        task("T-4", "Old cleanup", "done"),
      ],
    ],
  ]);
}

function me(project: string) {
  return {
    ok: true,
    device: { id: "local", name: "This computer" },
    project,
    source: "project",
    canDecide: false,
    canComment: false,
    canAsk: false,
    canTasks: project === "etude",
    canCommentTask: false,
    canCreateTask: project === "etude",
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

  const dir = options.socket === undefined ? mkdtempSync(join(tmpdir(), "kfn-")) : undefined;
  const state = {
    socket: options.socket ?? join(dir ?? "", "node.sock"),
    mode: options.mode ?? ("ok" as FakeMode),
    projects: options.projects ?? structuredClone(FAKE_PROJECTS),
    sessions: fakeSessions(),
    tasks: fakeTasks(),
  };

  const send = (res: ServerResponse, event: string, data: unknown) => {
    eventId += 1;
    res.write(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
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
      const body = (await readBody(req)) as FakeChange | undefined;
      if (body?.mode) state.mode = body.mode;
      if (body?.projects) state.projects = body.projects;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      if (body?.sessions) {
        for (const [project, sessions] of Object.entries(body.sessions)) {
          state.sessions.set(project, sessions);
          for (const s of streams) send(s, "runs", runsOf(project));
        }
        return;
      }
      if (state.mode === "down") {
        // A node that went away takes its open streams with it.
        for (const s of streams) s.destroy();
        streams.clear();
      } else {
        for (const s of streams) send(s, "node", { projects: state.projects });
      }
      return;
    }

    if (state.mode === "down") {
      req.socket.destroy();
      return;
    }

    const headers: Record<string, string> =
      state.mode === "no-header" ? {} : { "kodel-api": state.mode === "other-version" ? "2" : "1" };
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { ...headers, "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const fail = (status: number, code: string, message: string) =>
      json(status, { ok: false, code, message });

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
    if (state.mode === "not-local") {
      return fail(401, "not_paired", "This device is not paired.");
    }

    if (req.method === "GET" && path === "/v1/node") {
      return json(200, { ok: true, node: { name: "fake", version: "0.0.0-fake" } });
    }
    if (req.method === "GET" && path === "/v1/projects") {
      return json(200, { ok: true, projects: state.projects });
    }
    if (req.method === "GET" && path === "/v1/inbox") {
      const entries = state.projects.flatMap((p) =>
        (state.sessions.get(p.id) ?? [])
          .filter((s) => s.status === "waiting")
          .map((s) => ({ project: p.id, kind: "gate", run_id: s.id, title: s.title })),
      );
      return json(200, { ok: true, entries });
    }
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
      const card = /^tasks\/([^/]+)$/.exec(project[2]);
      if (card?.[1] && req.method === "GET") {
        const key = decodeURIComponent(card[1]);
        const t = state.tasks.get(id)?.find((x) => x.key === key);
        if (t === undefined) return fail(404, "task_not_found", `No task ${key} in ${id}.`);
        const runs = (state.sessions.get(id) ?? [])
          .filter((r) => r.taskKey === key)
          .map((r) => r.id);
        return json(200, {
          ok: true,
          task: { status: "ready", card: { ...t, runs, comments: [], subtasks: [] } },
        });
      }
      if (project[2] === "tasks") {
        const tasks = state.tasks.get(id);
        if (req.method === "GET") {
          if (tasks === undefined) return json(200, { ok: true, tasks: { status: "off" } });
          return json(200, {
            ok: true,
            tasks: {
              status: "ready",
              rows: tasks,
              more: false,
              problems: 0,
              todo: tasks.filter((t) => t.state === "todo"),
              todoCut: false,
            },
          });
        }
        if (req.method === "POST") {
          if (tasks === undefined) return fail(409, "tasks_off", `Tasks are off in ${id}.`);
          const body = (await readBody(req)) as { title?: string; body?: string } | undefined;
          if (!body?.title) return fail(400, "bad_request", "A task needs a title.");
          const key = `T-${tasks.length + 1}`;
          tasks.push({
            key,
            title: body.title,
            state: "todo",
            status: "todo",
            runCount: 0,
            ...(body.body ? { body: body.body } : {}),
          });
          return json(200, { ok: true, key });
        }
      }
      if (req.method === "GET" && project[2] === "runs") {
        const { sessions, proposals } = runsOf(id);
        return json(200, { ok: true, sessions, proposals });
      }
    }
    return fail(404, "not_found", `No route ${req.method} ${path}.`);
  }

  await new Promise<void>((resolve) => server.listen(state.socket, resolve));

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
        server.close((e) => {
          if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
          else rmSync(state.socket, { force: true });
          e && (e as { code?: string }).code !== "ERR_SERVER_NOT_RUNNING" ? reject(e) : resolve();
        });
        server.closeAllConnections();
      });
    },
  });
}

/** Changes a fake node in another process (the e2e specs) through its test handle, over its socket. */
export function setFakeNode(socket: string, change: FakeChange): Promise<void> {
  const body = JSON.stringify(change);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath: socket,
        path: "/__test",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on("end", () =>
          res.statusCode === 200
            ? resolve()
            : reject(new Error(`the fake node refused ${body}: ${res.statusCode}`)),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
