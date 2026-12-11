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
 *   tasks answers `off`); the manager sessions of `/v1/managers` (TASK-W6WY), whose agent answers each message with
 *   one fixed line; and per project the sessions started by hand (`workers`, the Worker mode), the same way. A
 *   session on task `T-3` asks first: its engine's settings are not the committed ones.
 * - the feed of a run (`runs/{run}/feed` and its stream, `fake-feed.ts`) for `r-feed`, which implements a second
 *   time, and `r-gate`, whose final approval waits; with the run's detail, its agent (a message to it is answered
 *   with one fixed line), the comments recorded at its waiting gate (`comments`) and the decisions of its gate
 *   (`decisions/check`, then `decisions`); what was sent is kept in order (`received`, `GET /__test/received`).
 * - the node's settings (`/v1/node/settings`, a projects folder of `~/Projects`) and its GitHub sign-in
 *   (`/v1/node/github…`): a sign-in waits for its code until `POST /__test` says `github: "connected"`; a clone
 *   (`/v1/projects/clone`) makes no folder and answers where it would be; adding it (`POST /v1/projects`, served at
 *   once, `status: "served"`) and its secret are taken, and `DELETE /v1/projects/{id}` takes a project away (with
 *   `?files=1` it answers `deleted: ["/work/<id>"]`, and refuses `agents_at_work` for an `active` project).
 *
 * With `remote`, it also listens on a loopback TCP port as a node on another machine does (`address`): there
 * `POST /v1/pair` takes the given code from the node's own origin and sets the device's credential as its cookie,
 * and every other call but `/healthz` needs that credential as `Authorization: Bearer` (401 `not_paired` without
 * it, or once `revoked`); the test handle is not served there.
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
import {
  decideFakeGate,
  type FakeFeed,
  fakeAgentTurn,
  fakeRunDetail,
  fakeRunDiff,
  fakeRunFeed,
} from "./fake-feed.ts";

export type FakeMode = "ok" | "down" | "no-header" | "other-version" | "not-local";

/** Who paused a queue and when, as the node says it. */
interface FakePause {
  by: string;
  at: number;
}

export interface FakeProject {
  id: string;
  state: "active" | "idle" | "off" | "error" | "missing";
  /** Whether and why the node starts the project's tasks on its own (`ProjectView.autostart`). */
  autostart?: {
    on: boolean;
    setting: boolean;
    node_paused?: FakePause;
    paused?: FakePause;
    why?: string;
    queue?: string[];
  };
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
  /** Why a failed run failed. */
  reason?: string;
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
  comments?: { text: string; at: string; by?: string }[];
  /** As the source says when the task last changed: an approval names the version it was shown. */
  updatedAt?: string;
}

/** A manager session of the fake node: its view and the events of its feed. */
interface FakeManager {
  view: {
    id: string;
    name: string;
    mode: "sdk";
    engine: string;
    state: "running" | "exited";
    capabilities: Record<string, boolean | string>;
    title: string;
    started_at: number;
    last_at: number;
  };
  events: Record<string, unknown>[];
  streams: Set<ServerResponse>;
}

/** The engines the fake node starts a manager with: claude by default, and codex. */
export const FAKE_MANAGER_ENGINES = [
  { name: "claude", default: true, ready: true, installed: true, signed_in: "yes" },
  { name: "codex", ready: true, installed: true, signed_in: "yes" },
  {
    name: "opencode",
    ready: false,
    why: "a manager on opencode is not part of this kodel yet",
    installed: false,
    signed_in: "unknown",
  },
];

/** What the fake manager answers: the words of the message it was sent, and the tasks put into its context. */
/** A session started by hand as the fake keeps it: a manager's, with the project and the task it works on. */
interface FakeWorker {
  view: FakeManager["view"] & { wid: string; task?: string; branch: string; shared: boolean };
  events: FakeManager["events"];
  streams: FakeManager["streams"];
}

export const fakeWorkerAnswer = (text: string) =>
  `Fake agent: working on "${text.split("\n")[0]}".`;

/** The run's agent answering a person's question at its gate; it changes nothing. */
export const fakeGateAnswer = (question: string) =>
  `About "${question.split("\n")[0]}": applyDiscount rounds once, at the end, so the tests compare cents. Nothing was changed; the gate still waits for you.`;

export const fakeManagerAnswer = (text: string, refs: { project: string; task: string }[]) =>
  `Fake manager: I read "${text.split("\n")[0]}"${
    refs.length > 0 ? ` about ${refs.map((r) => `${r.project}/${r.task}`).join(", ")}` : ""
  }.`;

/** A node on another machine: its pairing code, and the credential the pairing hands out. */
export interface FakeRemote {
  code: string;
  credential: string;
}

export interface FakeNodeOptions {
  mode?: FakeMode;
  projects?: FakeProject[];
  /** Where to listen; a socket in a temporary folder of its own when absent. */
  socket?: string;
  /** Also listen on a loopback TCP port as a remote node (above). */
  remote?: FakeRemote;
}

/** One thing a screen sent about a run's gate: a comment recorded at it, a decision checked, or one made. */
export type FakeReceived =
  | {
      kind: "comment";
      run: string;
      node: string;
      attempt: number;
      location: string;
      description: string;
    }
  | { kind: "question"; run: string; node: string; text: string }
  | {
      kind: "check";
      run: string;
      decision: "approve" | "reject";
      reason?: string;
      comments?: "carry" | "drop";
    }
  | {
      kind: "decision";
      run: string;
      decision: "approve" | "reject";
      reason?: string;
      comments?: "carry" | "drop";
    };

/** What `POST /__test` changes: `sessions` replaces the runs of the projects it names and sends `event: runs` for them. */
/** The repositories of the fake GitHub account. */
const FAKE_REPOS = [
  {
    full_name: "octo/kodel-demo-shop",
    name: "kodel-demo-shop",
    owner: "octo",
    private: true,
    description: "A small shop to try Kodel on",
    clone_url: "https://github.com/octo/kodel-demo-shop.git",
  },
  {
    full_name: "octo/notes",
    name: "notes",
    owner: "octo",
    private: false,
    clone_url: "https://github.com/octo/notes.git",
  },
  {
    full_name: "acme/api-gateway",
    name: "api-gateway",
    owner: "acme",
    private: true,
    description: "Edge routing for the acme services",
    clone_url: "https://github.com/acme/api-gateway.git",
  },
];

export interface FakeChange {
  mode?: FakeMode;
  /** A remote node no longer takes its credential (`kodel web revoke`), or takes it again. */
  revoked?: boolean;
  projects?: FakeProject[];
  sessions?: Record<string, FakeSession[]>;
  /** The feeds of the runs as they started (a gate decided is waiting again); `sessions` puts the runs back too. */
  feeds?: "reset";
  /** The node's GitHub sign-in: no client id, not signed in, or signed in as `octo`. */
  github?: "unavailable" | "off" | "connected";
}

export interface FakeNode {
  /** The node's socket. */
  socket: string;
  /** With `remote`: `http://127.0.0.1:<port>`. */
  address?: string;
  /** With `remote`: the devices paired over TCP, by name. */
  paired: string[];
  revoked: boolean;
  mode: FakeMode;
  projects: FakeProject[];
  sessions: Map<string, FakeSession[]>;
  /** The tasks of the projects that have them on. */
  tasks: Map<string, FakeTask[]>;
  /** What the screens sent about the runs' gates, in order: comments, decisions checked and made. */
  received: FakeReceived[];
  /** Sends `event: runs` for a project to every open stream. */
  emitRuns(project: string): void;
  /** Sends `event: node` to every open stream (its projects changed). */
  emitNode(): void;
  close(): Promise<void>;
}

export const FAKE_PROJECTS: FakeProject[] = [
  {
    id: "etude",
    state: "active",
    autostart: { on: true, setting: true, queue: ["T-2"] },
    serving_since: 1_764_590_000_000,
  },
  { id: "notes", state: "idle", autostart: { on: true, setting: true } },
  { id: "gone", state: "missing", reason: "the folder is not there" },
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
        run("r-feed", "Discount code SAVE10", "running", "implement"),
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
        {
          ...task("T-3", "Try the new parser", "todo"),
          waitsForApproval: true,
          body: "An agent made this task: try the parser of `src/parse.ts` on the fixtures.",
          updatedAt: "2026-12-07T10:00:00.000Z",
        },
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
    canDecide: true,
    canComment: false,
    canAsk: false,
    canCommentTask: false,
    canCreateTask: project === "etude",
    canApproveTask: project === "etude",
    canCancel: false,
    canStartTask: false,
    canStopAgent: false,
    canChat: true,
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
    /** The person's settings of each project, as the node keeps them. */
    settings: new Map<
      string,
      {
        store: "home" | "project";
        sources: {
          kind: string;
          name: string;
          prefix?: string;
          options: Record<string, unknown>;
        }[];
        default_create: string;
      }
    >(),
    /** The limits of each project's agents, as the node keeps them in the same settings. */
    limits: new Map<string, { max?: number; max_runs: number; max_parallel: number }>(),
    managers: new Map<string, FakeManager>(),
    /** By `<project>/<wid>`. */
    workers: new Map<string, FakeWorker>(),
    /** The feeds of the runs that have one, and their open streams, by run id. */
    feeds: new Map<string, FakeFeed>([
      ["r-feed", fakeRunFeed("r-feed", "running")],
      ["r-gate", fakeRunFeed("r-gate", "gate", Date.now(), "T-1")],
    ]),
    feedStreams: new Map<string, Set<ServerResponse>>(),
    /** The decisions checked and not made yet, by their flow. */
    flows: new Map<
      number,
      { run: string; decision: "approve" | "reject"; reason?: string; comments?: "carry" | "drop" }
    >(),
    /** What the screens sent about the runs' gates, in order: the tests read it (`GET /__test/received`). */
    received: [] as FakeReceived[],
    address: undefined as string | undefined,
    paired: [] as string[],
    revoked: false,
    projectsFolder: "~/Projects",
    github: {
      available: true,
      connected: false,
      flow: undefined as
        | { state: "waiting"; user_code: string; verification_uri: string; expires_at: number }
        | undefined,
    },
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

  const managerList = () =>
    [...state.managers.values()].map((m) => m.view).sort((a, b) => b.last_at - a.last_at);
  /** One turn of a manager: what the person sent, and the fixed answer. */
  const workerList = (project: string) =>
    [...state.workers.entries()]
      .filter(([k]) => k.startsWith(`${project}/`))
      .map(([, w]) => w.view)
      .sort((a, b) => b.last_at - a.last_at);
  /** One turn of a session started by hand: what the person sent, and the fixed answer. */
  const workerTurn = (w: FakeWorker, text: string) => {
    const now = Date.now();
    const turn = w.events.filter((e) => e.type === "turn.started").length + 1;
    const next = (type: string, rest: Record<string, unknown>) => {
      const event = { v: 1, seq: w.events.length + 1, ts: now, type, ...rest };
      w.events.push(event);
      for (const s of w.streams) s.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    next("turn.started", { turn, origin: turn === 1 ? "start" : "person" });
    next("message.person", { turn, text });
    next("message.completed", { turn, text: fakeWorkerAnswer(text) });
    next("turn.completed", { turn, status: "ok" });
    w.view.last_at = now;
  };

  const managerTurn = (m: FakeManager, text: string, refs: { project: string; task: string }[]) => {
    const now = Date.now();
    const turn = m.events.filter((e) => e.type === "turn.started").length + 1;
    const next = (type: string, rest: Record<string, unknown>) => {
      const event = { v: 1, seq: m.events.length + 1, ts: now, type, ...rest };
      m.events.push(event);
      for (const s of m.streams) s.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    next("turn.started", { turn, origin: turn === 1 ? "start" : "person" });
    next("message.person", { turn, text });
    next("message.completed", { turn, text: fakeManagerAnswer(text, refs) });
    next("turn.completed", { turn, status: "ok" });
    m.view.last_at = now;
    for (const s of streams) send(s, "managers", { managers: managerList() });
  };

  const serve = (tcp: boolean) =>
    createServer((req, res) => {
      void handle(req, res, tcp).catch((e: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "fake_failed", message: String(e) }));
      });
    });
  const server = serve(false);
  const tcpServer = options.remote ? serve(true) : undefined;

  /** What a remote node answers before its API: the pairing, and the refusal of a call without the credential. */
  async function asRemote(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    remote: FakeRemote,
  ): Promise<boolean> {
    const answer = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(status, { "kodel-api": "1", "content-type": "application/json", ...extra });
      res.end(JSON.stringify(body));
      return true;
    };
    if (path === "/__test") return answer(404, { ok: false, code: "not_found", message: "No." });
    if (path === "/v1/pair" && req.method === "POST") {
      const body = (await readBody(req)) as { code?: string; name?: string } | undefined;
      if (req.headers.origin !== state.address) {
        return answer(403, {
          ok: false,
          code: "foreign_origin",
          message: "Requests from other sites are refused.",
        });
      }
      if (body?.code !== remote.code) {
        return answer(403, {
          ok: false,
          code: "bad_code",
          message:
            "This code is wrong, used or older than five minutes. Run `kodel web pair` for a new one.",
        });
      }
      state.paired.push(body.name ?? "");
      return answer(
        200,
        { ok: true, device: { id: "fakedev", name: body.name ?? "", createdAt: Date.now() } },
        { "set-cookie": `kodel_device=${remote.credential}; Path=/; HttpOnly; SameSite=Strict` },
      );
    }
    const letIn = !state.revoked && req.headers.authorization === `Bearer ${remote.credential}`;
    if (path !== "/healthz" && !letIn) {
      return answer(401, {
        ok: false,
        code: "not_paired",
        message: "This device is not paired. Run `kodel web pair`.",
      });
    }
    return false;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, tcp: boolean) {
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;

    if (tcp && options.remote && (await asRemote(req, res, path, options.remote))) return;

    // The handle of the tests, outside the API and its modes.
    if (path === "/__test/received" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, received: state.received }));
      return;
    }
    if (path === "/__test" && req.method === "POST") {
      const body = (await readBody(req)) as FakeChange | undefined;
      if (body?.revoked !== undefined) state.revoked = body.revoked;
      if (body?.mode) state.mode = body.mode;
      if (body?.projects) state.projects = body.projects;
      if (body?.github) {
        state.github.available = body.github !== "unavailable";
        state.github.connected = body.github === "connected";
        state.github.flow = undefined;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      if (body?.feeds === "reset") {
        state.feeds.set("r-feed", fakeRunFeed("r-feed", "running"));
        state.feeds.set("r-gate", fakeRunFeed("r-gate", "gate", Date.now(), "T-1"));
        state.flows.clear();
        state.received.length = 0;
      }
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
    if (req.method === "GET" && path === "/v1/node/readiness" && url.searchParams.has("project")) {
      // As the node: a project's group comes in on its own, the later ones later.
      const id = url.searchParams.get("project") ?? "";
      const at = state.projects.findIndex((p) => p.id === id);
      if (at < 0) return fail(404, "project_not_found", "This node does not serve that project.");
      await new Promise((r) => setTimeout(r, 400 + at * 1500));
      return json(200, {
        ok: true,
        group: {
          title: id,
          project: id,
          items: [
            {
              id: `repo:${id}`,
              label: "git reaches the repository",
              state: "ok",
              value: `/work/${id}`,
            },
            { id: `start:${id}`, label: "The node can start an agent", state: "ok" },
          ],
        },
      });
    }
    if (
      req.method === "GET" &&
      path === "/v1/node/readiness" &&
      url.searchParams.get("part") === "machine"
    ) {
      return json(200, {
        ok: true,
        machine: {
          checked_at: 0,
          projects: state.projects.map((p) => p.id),
          groups: [
            {
              title: "Engines",
              items: [
                { id: "engine:claude", label: "claude", state: "ok", value: "2.1.0" },
                {
                  id: "signed_in:claude",
                  label: "claude signed in",
                  state: "problem",
                  fix: "on the node, as the user it runs as: `claude auth login`",
                },
              ],
            },
          ],
        },
      });
    }
    if (req.method === "GET" && path === "/v1/node/readiness") {
      return json(200, {
        ok: true,
        readiness: {
          ready: false,
          checked_at: 0,
          groups: [
            {
              title: "Engines",
              items: [
                { id: "engine:claude", label: "claude", state: "ok", value: "2.1.0" },
                {
                  id: "signed_in:claude",
                  label: "claude signed in",
                  state: "problem",
                  fix: "on the node, as the user it runs as: `claude auth login`",
                },
              ],
            },
          ],
        },
      });
    }
    if (req.method === "GET" && path === "/v1/projects") {
      return json(200, { ok: true, projects: state.projects });
    }
    const githubView = () => ({
      available: state.github.available,
      connected: state.github.connected,
      ...(state.github.connected ? { login: "octo", connected_at: Date.now() } : {}),
      ...(state.github.flow ? { flow: state.github.flow } : {}),
    });
    const nodeSettings = () => ({
      projects_folder: state.projectsFolder,
      projects_folder_path: state.projectsFolder.replace(/^~/, "/Users/me"),
      projects_folder_default: state.projectsFolder === "~/Projects",
      github: githubView(),
    });
    if (path === "/v1/node/settings" && req.method === "GET") {
      return json(200, { ok: true, settings: nodeSettings() });
    }
    if (path === "/v1/node/settings" && req.method === "POST") {
      const body = (await readBody(req)) as { projects_folder?: string | null } | undefined;
      state.projectsFolder = body?.projects_folder ?? "~/Projects";
      return json(200, { ok: true, settings: nodeSettings() });
    }
    if (path === "/v1/node/github" && req.method === "GET") {
      return json(200, { ok: true, github: githubView() });
    }
    if (path === "/v1/node/github/connect" && req.method === "POST") {
      if (!state.github.available) {
        return fail(409, "github_unavailable", "the node has no GitHub app to sign in with");
      }
      state.github.flow = state.github.flow ?? {
        state: "waiting",
        user_code: "WDJB-MJHT",
        verification_uri: "https://github.com/login/device",
        expires_at: Date.now() + 15 * 60_000,
      };
      return json(200, { ok: true, flow: state.github.flow });
    }
    if (path === "/v1/node/github/disconnect" && req.method === "POST") {
      state.github.connected = false;
      state.github.flow = undefined;
      return json(200, { ok: true, github: githubView() });
    }
    if (path === "/v1/node/github/repos" && req.method === "GET") {
      if (!state.github.connected) return fail(409, "github_not_connected", "not signed in");
      return json(200, { ok: true, repos: FAKE_REPOS });
    }
    if (path === "/v1/projects/clone" && req.method === "POST") {
      const body = (await readBody(req)) as
        | { url?: string; path?: string; name?: string; token?: string; github?: boolean }
        | undefined;
      const url = String(body?.url ?? "");
      const ssh = /^[\w.-]+@([\w.-]+):(.+?)(\.git)?$/.exec(url);
      const cloned =
        (body?.token !== undefined || body?.github === true) && ssh
          ? `https://${ssh[1]}/${ssh[2]}.git`
          : url;
      const name =
        body?.name ??
        cloned
          .split("/")
          .pop()
          ?.replace(/\.git$/, "") ??
        "repo";
      const host = /^https:\/\/([^/]+)/.exec(cloned)?.[1];
      const secret =
        body?.token === undefined && body?.github !== true
          ? undefined
          : host === "github.com"
            ? "GITHUB_TOKEN"
            : host === "gitlab.com"
              ? "GITLAB_TOKEN"
              : "GIT_TOKEN";
      return json(200, {
        ok: true,
        path: `${String(body?.path ?? "").replace(/^~/, "/Users/me")}/${name}`,
        url: cloned,
        ...(secret === undefined ? {} : { secret }),
      });
    }
    // An add answers once the node serves the project, as the node does: here at once.
    if (path === "/v1/projects" && req.method === "POST") {
      const body = (await readBody(req)) as { path?: string; id?: string } | undefined;
      const id =
        body?.id ??
        String(body?.path ?? "")
          .split("/")
          .pop() ??
        "";
      if (id === "" || state.projects.some((p) => p.id === id)) {
        return fail(409, "id_taken", `the id ${id} is taken; give another with id`);
      }
      const project: FakeProject = {
        id,
        state: "active",
        autostart: { on: true, setting: true },
      };
      state.projects.push(project);
      for (const s of streams) send(s, "node", { projects: state.projects });
      return json(200, {
        ok: true,
        project,
        init: { git: false, kodel: false },
        status: "served",
      });
    }
    // A remove answers once the node no longer serves the project.
    const removing = /^\/v1\/projects\/([^/]+)$/.exec(path);
    if (removing?.[1] && req.method === "DELETE") {
      const id = decodeURIComponent(removing[1]);
      const found = state.projects.find((p) => p.id === id);
      if (found === undefined) {
        return fail(404, "unknown_project", "No project is registered under this id.");
      }
      // `?files=1`: the folder goes too, refused (and nothing removed) while the project's agents are at work.
      const files = url.searchParams.get("files");
      if (files !== null && files !== "1")
        return fail(400, "bad_request", "The request is not understood.");
      if (files === "1" && found.state === "active") {
        return fail(
          409,
          "agents_at_work",
          `agents of the project are at work (kw-r-feed); stop them or let them finish, then try again`,
        );
      }
      state.projects = state.projects.filter((p) => p.id !== id);
      for (const s of streams) send(s, "node", { projects: state.projects });
      return json(200, {
        ok: true,
        status: "gone",
        ...(files === "1" ? { deleted: [`/work/${id}`] } : {}),
      });
    }
    // The secret a clone's token becomes: taken, never kept.
    const secret = /^\/v1\/projects\/([^/]+)\/secrets$/.exec(path);
    if (secret?.[1] && req.method === "POST") {
      const id = decodeURIComponent(secret[1]);
      if (!state.projects.some((p) => p.id === id)) {
        return fail(404, "unknown_project", "No project is served under this id.");
      }
      const body = (await readBody(req)) as { name?: string; agents?: boolean } | undefined;
      return json(200, {
        ok: true,
        secret: {
          name: String(body?.name ?? ""),
          set: true,
          agents: body?.agents === true,
          used_by: [],
        },
      });
    }
    // The pause of a queue (TASK-ZDXQ): the node's, or one project's; the fake device is the one that paused it.
    const queue = /^\/v1\/(?:node|projects\/([^/]+))\/autostart$/.exec(path);
    if (queue && req.method === "POST") {
      const body = (await readBody(req)) as { paused?: unknown } | undefined;
      if (typeof body?.paused !== "boolean") return fail(400, "bad_request", "Send {paused}.");
      const id = queue[1] === undefined ? undefined : decodeURIComponent(queue[1]);
      const pause = body.paused ? { by: "this computer", at: Date.now() } : undefined;
      for (const p of state.projects) {
        if (id !== undefined && p.id !== id) continue;
        const a = p.autostart ?? { on: true, setting: true };
        const { node_paused: _n, paused: _p, why: _w, ...rest } = a;
        const next = {
          ...rest,
          ...(id === undefined
            ? pause
              ? { node_paused: pause }
              : {}
            : a.node_paused
              ? { node_paused: a.node_paused }
              : {}),
          ...(id !== undefined
            ? pause
              ? { paused: pause }
              : {}
            : a.paused
              ? { paused: a.paused }
              : {}),
        };
        const held = next.node_paused ?? next.paused;
        p.autostart = {
          ...next,
          on: held === undefined,
          ...(held === undefined ? {} : { why: `the queue is paused by ${held.by}` }),
        };
      }
      for (const s of streams) send(s, "node", { projects: state.projects });
      return json(200, { ok: true, ...(pause ? { paused: pause } : {}) });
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

    if (path === "/v1/managers" && req.method === "GET") {
      return json(200, { ok: true, managers: managerList() });
    }
    if (path === "/v1/managers/engines" && req.method === "GET") {
      return json(200, { ok: true, engines: FAKE_MANAGER_ENGINES });
    }
    if (path === "/v1/managers" && req.method === "POST") {
      const body = (await readBody(req)) as
        | { text?: string; refs?: { project: string; task: string }[]; engine?: string }
        | undefined;
      const engine = body?.engine ?? "claude";
      if (!FAKE_MANAGER_ENGINES.some((e) => e.name === engine && e.ready)) {
        return fail(400, "bad_request", `No engine ${engine} on this node.`);
      }
      if (!body?.text?.trim()) return fail(400, "bad_request", "A manager needs a first message.");
      const id = `km-${state.managers.size + 1}`;
      const now = Date.now();
      const m: FakeManager = {
        view: {
          id,
          name: id,
          mode: "sdk",
          engine,
          state: "running",
          capabilities: { interrupt: true, steer: false, usageLimits: false },
          title: (body.text.trim().split("\n")[0] ?? "").slice(0, 80),
          started_at: now,
          last_at: now,
        },
        events: [],
        streams: new Set(),
      };
      state.managers.set(id, m);
      managerTurn(m, body.text.trim(), body.refs ?? []);
      return json(200, { ok: true, manager: m.view });
    }
    const mgr = /^\/v1\/managers\/([^/]+)(?:\/(events|send|interrupt|stop))?$/.exec(path);
    if (mgr?.[1]) {
      const m = state.managers.get(decodeURIComponent(mgr[1]));
      if (m === undefined) return fail(404, "manager_not_found", "No such manager session.");
      const what = mgr[2];
      if (what === undefined && req.method === "GET")
        return json(200, { ok: true, manager: m.view });
      if (what === "events" && req.method === "GET") {
        res.writeHead(200, {
          ...headers,
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(`event: agent\ndata: ${JSON.stringify(m.view)}\n\n`);
        for (const e of m.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
        if (m.view.state !== "running") {
          res.end("event: end\ndata: {}\n\n");
          return;
        }
        m.streams.add(res);
        req.on("close", () => m.streams.delete(res));
        return;
      }
      if (req.method === "POST" && what === "send") {
        const body = (await readBody(req)) as
          | { text?: string; refs?: { project: string; task: string }[] }
          | undefined;
        if (!body?.text?.trim()) return fail(400, "bad_request", "An empty message.");
        if (m.view.state !== "running") return fail(409, "not_running", "The session is over.");
        managerTurn(m, body.text.trim(), body.refs ?? []);
        return json(200, { ok: true });
      }
      if (req.method === "POST" && what === "interrupt") return json(200, { ok: true });
      if (req.method === "POST" && what === "stop") {
        m.view.state = "exited";
        for (const s of m.streams) {
          s.write(`event: agent\ndata: ${JSON.stringify(m.view)}\n\n`);
          s.end("event: end\ndata: {}\n\n");
        }
        m.streams.clear();
        for (const s of streams) send(s, "managers", { managers: managerList() });
        return json(200, { ok: true });
      }
    }

    const project = /^\/v1\/projects\/([^/]+)\/(.+)$/.exec(path);
    if (project?.[1] && project[2]) {
      const id = decodeURIComponent(project[1]);
      if (!state.projects.some((p) => p.id === id)) {
        return fail(404, "project_not_found", `No project ${id}.`);
      }
      if (req.method === "GET" && project[2] === "me") return json(200, me(id));
      if (project[2] === "settings") {
        const view = () => {
          const tasks = state.settings.get(id) ?? {
            store: "home",
            sources: [{ kind: "local", name: "local", options: {} }],
            default_create: "local",
          };
          const agents = state.limits.get(id) ?? { max_runs: 1, max_parallel: 8 };
          return {
            ok: true,
            settings: { tasks, agents },
            folder: `/work/${id}`,
            tasks_folder:
              tasks.store === "home"
                ? `~/.kodel/checkouts/${id}/tasks`
                : `/work/${id}/.kodel/tasks`,
            adapters: ["local"],
          };
        };
        if (req.method === "GET") return json(200, view());
        if (req.method === "POST") {
          const body = ((await readBody(req)) ?? {}) as {
            tasks?: {
              store?: "home" | "project";
              sources?: {
                kind: string;
                name?: string;
                prefix?: string;
                options?: Record<string, unknown>;
              }[];
              default_create?: string;
            };
            agents?: { max?: number | null; max_runs?: number; max_parallel?: number };
          };
          const was = view().settings.tasks;
          const limits = view().settings.agents;
          const bounded = (n: unknown) =>
            n === undefined || (Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 64);
          const asked = body.agents ?? {};
          if (
            !bounded(asked.max ?? undefined) ||
            !bounded(asked.max_runs) ||
            !bounded(asked.max_parallel)
          ) {
            return fail(400, "bad_request", "agents: each limit is 1 to 64");
          }
          const max = asked.max === undefined ? limits.max : (asked.max ?? undefined);
          state.limits.set(id, {
            ...(max === undefined ? {} : { max }),
            max_runs: asked.max_runs ?? limits.max_runs,
            max_parallel: asked.max_parallel ?? limits.max_parallel,
          });
          const prefix = body.tasks?.sources?.find((s) => s.kind === "local")?.prefix;
          if (prefix !== undefined && !/^[A-Z][A-Z0-9]{1,9}$/.test(String(prefix))) {
            return fail(422, "settings_invalid", "tasks.sources (the local source): not a prefix");
          }
          state.settings.set(id, {
            store: body.tasks?.store ?? was.store,
            sources:
              body.tasks?.sources?.map((s) => ({
                kind: s.kind,
                name: s.name ?? s.kind,
                ...(s.prefix === undefined ? {} : { prefix: s.prefix }),
                options: s.options ?? {},
              })) ?? was.sources,
            default_create: body.tasks?.default_create ?? was.default_create,
          });
          return json(200, view());
        }
      }
      if (project[2] === "workers" && req.method === "GET") {
        return json(200, { ok: true, workers: workerList(id) });
      }
      if (project[2] === "workers" && req.method === "POST") {
        const body = ((await readBody(req)) ?? {}) as {
          text?: string;
          task?: string;
          flow?: number;
        };
        if (!body.text?.trim()) return fail(400, "bad_request", "A session needs a first message.");
        if (body.task !== undefined && !state.tasks.get(id)?.some((x) => x.key === body.task)) {
          return fail(404, "not_found", `there is no task ${body.task}`);
        }
        if (body.task === "T-3" && body.flow === undefined) {
          return json(200, {
            ok: true,
            step: "confirm",
            flow: 7,
            diffs: [
              {
                engine: "claude",
                state: "differs",
                keys: [{ key: "engines.claude.model", committed: "sonnet", working: "opus" }],
              },
            ],
          });
        }
        const wid = `w${String(state.workers.size + 1).padStart(8, "0")}`;
        const now = Date.now();
        const w: FakeWorker = {
          view: {
            id: `a_${wid}`,
            name: `kx-${wid}`,
            mode: "sdk",
            engine: "claude",
            state: "running",
            capabilities: { interrupt: true, steer: false, usageLimits: false },
            title: (body.text.trim().split("\n")[0] ?? "").slice(0, 80),
            started_at: now,
            last_at: now,
            wid,
            ...(body.task === undefined ? {} : { task: body.task }),
            branch: `kodel/${wid}`,
            shared: false,
          },
          events: [],
          streams: new Set(),
        };
        state.workers.set(`${id}/${wid}`, w);
        workerTurn(w, body.text.trim());
        return json(200, { ok: true, worker: w.view });
      }
      const wk = /^workers\/([^/]+)(?:\/(events|send|interrupt|stop))?$/.exec(project[2]);
      if (wk?.[1]) {
        const w = state.workers.get(`${id}/${decodeURIComponent(wk[1])}`);
        if (w === undefined) return fail(404, "not_found", "No such session.");
        const what = wk[2];
        if (what === undefined && req.method === "GET")
          return json(200, { ok: true, worker: w.view });
        if (what === "events" && req.method === "GET") {
          res.writeHead(200, {
            ...headers,
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write(`event: agent\ndata: ${JSON.stringify(w.view)}\n\n`);
          for (const e of w.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
          if (w.view.state !== "running") {
            res.end("event: end\ndata: {}\n\n");
            return;
          }
          w.streams.add(res);
          req.on("close", () => w.streams.delete(res));
          return;
        }
        if (req.method === "POST" && what === "send") {
          const body = ((await readBody(req)) ?? {}) as { text?: string };
          if (!body.text?.trim()) return fail(400, "bad_request", "An empty message.");
          if (w.view.state !== "running") return fail(409, "not_running", "The session is over.");
          workerTurn(w, body.text.trim());
          return json(200, { ok: true });
        }
        if (req.method === "POST" && what === "interrupt") return json(200, { ok: true });
        if (req.method === "POST" && what === "stop") {
          w.view.state = "exited";
          for (const s of w.streams) {
            s.write(`event: agent\ndata: ${JSON.stringify(w.view)}\n\n`);
            s.end("event: end\ndata: {}\n\n");
          }
          w.streams.clear();
          return json(200, { ok: true });
        }
      }
      // A start: the node's check first (a `flow` to confirm with, the pipelines, a warning when the node is full),
      // then with that flow a run of the task, under Running.
      const act = /^tasks\/([^/]+)\/(start|comments)$/.exec(project[2]);
      if (act?.[1] && req.method === "POST") {
        const key = decodeURIComponent(act[1]);
        const t = state.tasks.get(id)?.find((x) => x.key === key);
        if (t === undefined) return fail(404, "task_not_found", `No task ${key} in ${id}.`);
        const body = ((await readBody(req)) ?? {}) as { flow?: number; text?: string };
        if (act[2] === "comments") {
          if (!body.text?.trim()) return fail(400, "bad_request", "An empty comment.");
          t.comments = [
            ...(t.comments ?? []),
            { text: body.text.trim(), at: new Date().toISOString(), by: "person" },
          ];
          return json(200, { ok: true });
        }
        if (body.flow === undefined) {
          return json(200, {
            ok: true,
            step: "confirm",
            flow: 1,
            pipelines: ["dev"],
            ...(t.key === "T-3"
              ? {
                  warnings: [
                    { why: "full", reason: "serve.max_runs is reached: 3 of 3 runs are open" },
                  ],
                }
              : {}),
          });
        }
        const run_id = `r-${key}`;
        t.state = "progress";
        t.status = "progress";
        const sessions = state.sessions.get(id) ?? [];
        sessions.push({
          id: run_id,
          title: t.title,
          pipeline: "dev",
          status: "running",
          step: "plan",
          since: Date.now(),
          steps: [],
          log: [],
          taskKey: key,
        });
        state.sessions.set(id, sessions);
        for (const s of streams) send(s, "runs", runsOf(id));
        return json(200, {
          ok: true,
          step: "done",
          result: { status: "started", run_id, agent: `kw-${run_id}`, pipeline: "dev" },
        });
      }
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
          task: {
            status: "ready",
            card: { ...t, runs, comments: t.comments ?? [], subtasks: [] },
          },
        });
      }
      const one = /^tasks\/([^/]+)(?:\/(approve))?$/.exec(project[2]);
      if (one?.[1]) {
        const found = state.tasks.get(id)?.find((t) => t.key === decodeURIComponent(one[1] ?? ""));
        if (!found) return fail(404, "task_not_found", "No such task.");
        if (one[2] === undefined && req.method === "GET") {
          const { runCount: _runs, comments, ...rest } = found;
          return json(200, {
            ok: true,
            task: {
              status: "ready",
              card: { ...rest, runs: [], comments: comments ?? [], subtasks: [] },
            },
          });
        }
        if (one[2] === "approve" && req.method === "POST") {
          // As the node: the version shown is approved, a task changed since is refused.
          const body = (await readBody(req)) as { seen?: string } | undefined;
          if (body?.seen !== found.updatedAt) {
            return fail(409, "refused", `${found.key} changed while you were reading; look again`);
          }
          delete found.waitsForApproval;
          found.updatedAt = new Date().toISOString();
          return json(200, { ok: true });
        }
      }
      if (project[2] === "tasks") {
        const tasks = state.tasks.get(id);
        if (req.method === "GET") {
          if (tasks === undefined) {
            return json(200, {
              ok: true,
              tasks: {
                status: "ready",
                rows: [],
                more: false,
                problems: 0,
                todo: [],
                todoCut: false,
              },
            });
          }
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
          const list = tasks ?? [];
          state.tasks.set(id, list);
          const body = (await readBody(req)) as { title?: string; body?: string } | undefined;
          if (!body?.title) return fail(400, "bad_request", "A task needs a title.");
          const key = `T-${list.length + 1}`;
          list.push({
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
      const fr = /^runs\/([^/]+)(?:\/(.+))?$/.exec(project[2]);
      const feed = fr?.[1] === undefined ? undefined : state.feeds.get(decodeURIComponent(fr[1]));
      if (fr?.[1] && feed) {
        const runId = decodeURIComponent(fr[1]);
        const what = fr[2];
        const frame = (event: string, data: unknown, id?: string) => {
          for (const s of state.feedStreams.get(runId) ?? []) {
            s.write(
              `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            );
          }
        };
        if (what === undefined && req.method === "GET") {
          // As the node: the comments recorded at the gate that waits are the detail's.
          const recorded = state.received.flatMap((r) =>
            r.kind === "comment" && r.run === runId
              ? [{ location: r.location, description: r.description }]
              : [],
          );
          return json(200, { ok: true, detail: { ...fakeRunDetail(feed), comments: recorded } });
        }
        if (what === "diff" && req.method === "GET") {
          const file = url.searchParams.get("path");
          if (!file) return fail(400, "bad_request", "Which file?");
          return json(200, { ok: true, diff: fakeRunDiff(file) });
        }
        if (what === "feed" && req.method === "GET") return json(200, feed.answer);
        if (what === "feed/events" && req.method === "GET") {
          res.writeHead(200, {
            ...headers,
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write(": following\n\n");
          const set = state.feedStreams.get(runId) ?? new Set();
          set.add(res);
          state.feedStreams.set(runId, set);
          req.on("close", () => set.delete(res));
          return;
        }
        const live = feed.answer.run.status === "running";
        const agent = {
          id: `a_kw-${runId}`,
          name: `kw-${runId}`,
          mode: "sdk",
          engine: "claude",
          state: live ? "running" : "exited",
          capabilities: { interrupt: true, steer: false, usageLimits: false },
        };
        if (what === "agent" && req.method === "GET") {
          return json(200, { ok: true, agentSession: agent });
        }
        if (what === "agent/send" && req.method === "POST") {
          const body = ((await readBody(req)) ?? {}) as { text?: string };
          if (!body.text?.trim()) return fail(400, "bad_request", "An empty message.");
          if (!live) return fail(409, "not_running", "The run's agent is not running.");
          const added = fakeAgentTurn(feed, body.text.trim(), fakeWorkerAnswer(body.text.trim()));
          frame("turns", { turns: feed.answer.turns });
          frame("events", { events: added.events }, feed.answer.cursor);
          return json(200, { ok: true });
        }
        if (what === "agent/question" && req.method === "POST") {
          // As the node: a question to the agent at the gate that waits; it answers in the feed, the gate waits on.
          const body = ((await readBody(req)) ?? {}) as { text?: string };
          const question = body.text?.trim() ?? "";
          if (question === "") return fail(400, "bad_request", "The question is empty.");
          const gate = feed.answer.run.steps.find(
            (s) => s.status === "waiting" && s.holder?.kind === "human",
          );
          if (!gate) return fail(409, "not_at_gate", `run ${runId} does not wait at a gate`);
          state.received.push({ kind: "question", run: runId, node: gate.slug, text: question });
          const added = fakeAgentTurn(feed, question, fakeGateAnswer(question));
          frame("turns", { turns: feed.answer.turns });
          frame("events", { events: added.events }, feed.answer.cursor);
          return json(200, { ok: true, how: "sent" });
        }
        if (what === "comments" && req.method === "POST") {
          // As the node records a person's comments at a gate that takes them: a row of the attempt's report.
          const body = ((await readBody(req)) ?? {}) as {
            node?: string;
            attempt?: number;
            location?: string;
            description?: string;
          };
          const gate = feed.answer.run.steps.find(
            (s) => s.status === "waiting" && s.slug === body.node && s.attempt === body.attempt,
          );
          if (!gate) return fail(409, "not_waiting", "The run does not wait at this step.");
          if (!body.location || !body.description?.trim()) {
            return fail(400, "bad_request", "The comment is not understood.");
          }
          state.received.push({
            kind: "comment",
            run: runId,
            node: gate.slug,
            attempt: gate.attempt,
            location: body.location,
            description: body.description.trim(),
          });
          return json(200, { ok: true });
        }
        if (what === "decisions/check" && req.method === "POST") {
          const body = ((await readBody(req)) ?? {}) as {
            decision?: "approve" | "reject";
            reason?: string;
            comments?: "carry" | "drop";
          };
          const decision = body.decision === "reject" ? "reject" : "approve";
          const choice =
            decision === "approve" && (body.comments === "carry" || body.comments === "drop")
              ? body.comments
              : undefined;
          state.received.push({
            kind: "check",
            run: runId,
            decision,
            ...(body.reason?.trim() ? { reason: body.reason.trim() } : {}),
            ...(choice === undefined ? {} : { comments: choice }),
          });
          // As the engine: a rejection with no reason of its own carries the comments recorded at the gate.
          const commented = state.received.filter((r) => r.kind === "comment" && r.run === runId);
          if (decision === "reject" && !body.reason?.trim() && commented.length === 0) {
            return json(200, {
              ok: true,
              flow: 0,
              result: { ok: false, needsReason: true, message: "Say why it goes back." },
            });
          }
          // As the engine: an approval of a gate with comments says what becomes of them.
          if (decision === "approve" && commented.length > 0 && choice === undefined) {
            return json(200, {
              ok: true,
              flow: 0,
              result: {
                ok: false,
                code: "GATE_COMMENTS_UNDECIDED",
                comments: commented.length,
                message: `${commented.length} comment(s) were recorded at the gate: say whether they go to the next step.`,
              },
            });
          }
          const flow = state.flows.size + 100;
          state.flows.set(flow, {
            run: runId,
            decision,
            ...(body.reason?.trim() ? { reason: body.reason.trim() } : {}),
            ...(choice === undefined ? {} : { comments: choice }),
          });
          return json(200, { ok: true, flow, result: { ok: true, questions: [] } });
        }
        if (what === "decisions" && req.method === "POST") {
          const body = ((await readBody(req)) ?? {}) as { flow?: number };
          const asked = body.flow === undefined ? undefined : state.flows.get(body.flow);
          if (body.flow === undefined || asked === undefined || asked.run !== runId) {
            return fail(409, "flow_unknown", "Check the decision again.");
          }
          state.flows.delete(body.flow);
          state.received.push({
            kind: "decision",
            run: runId,
            decision: asked.decision,
            ...(asked.reason === undefined ? {} : { reason: asked.reason }),
            ...(asked.comments === undefined ? {} : { comments: asked.comments }),
          });
          const added = decideFakeGate(feed, asked.decision, asked.reason);
          const row = (state.sessions.get(id) ?? []).find((s) => s.id === runId);
          if (row) {
            delete row.need;
            row.status = asked.decision === "approve" ? "done" : "running";
            row.step = asked.decision === "approve" ? "completed" : "implement";
            row.since = Date.now();
          }
          for (const s of streams) send(s, "runs", runsOf(id));
          frame("run", feed.answer.run);
          frame("events", { events: added }, feed.answer.cursor);
          if (feed.answer.run.status !== "running") {
            frame("end", { status: feed.answer.run.status });
            for (const s of state.feedStreams.get(runId) ?? []) s.end();
            state.feedStreams.delete(runId);
          }
          return json(200, {
            ok: true,
            outcome: {
              ok: true,
              message: asked.decision === "approve" ? "Approved: the run completes." : "Sent back.",
            },
          });
        }
      }
      if (fr?.[1] && !feed && fr[2] === "agent" && req.method === "GET") {
        return fail(404, "no_agent", "This run has no agent of `worker: sdk`.");
      }
      if (req.method === "GET" && project[2] === "runs") {
        const { sessions, proposals } = runsOf(id);
        return json(200, { ok: true, sessions, proposals });
      }
    }
    return fail(404, "not_found", `No route ${req.method} ${path}.`);
  }

  await new Promise<void>((resolve) => server.listen(state.socket, resolve));
  if (tcpServer) {
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    const port = (tcpServer.address() as { port: number }).port;
    state.address = `http://127.0.0.1:${port}`;
  }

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
      for (const set of state.feedStreams.values()) for (const s of set) s.end();
      state.feedStreams.clear();
      if (tcpServer) {
        tcpServer.closeAllConnections();
        tcpServer.close();
      }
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

/** What a fake node in another process (the e2e specs) received about the runs' gates, through its test handle. */
export function fakeNodeReceived(socket: string): Promise<FakeReceived[]> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath: socket, path: "/__test/received", method: "GET" },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          try {
            resolve((JSON.parse(text) as { received: FakeReceived[] }).received);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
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
