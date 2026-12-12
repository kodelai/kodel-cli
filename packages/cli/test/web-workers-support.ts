/**
 * What the tests of the sessions a person starts by hand share: a node's handler with one paired device, and the ports
 * of `workerSessions` in memory (the session records, the launcher's start, the worktrees, the open runs, the tasks and
 * the `engines` block against the commit). The `startSession` of the fake writes the record a real start would.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EnginesAgainstHead } from "@kodel-ai/local";
import {
  type SdkCapabilities,
  type SdkSubscription,
  type SessionEvent,
  type SessionListEntry,
  type SessionState,
  type SessionWorker,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../src/manager-service";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi, type WebRequest, type WebResponse } from "../src/web/handler";
import { type WorkerSessionsDeps, type WorkerWorkdir, workerSessions } from "../src/web/workers";
import type { StartSessionInput } from "../src/worker-launcher";
import { at, sourceOf } from "./web-source";

export const HOST = "127.0.0.1:4317";
export const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

/** A local session id whose start time is `n` seconds after a fixed moment (the list reads the time out of the id). */
export const sessionId = (n: number): string =>
  `a_${(1_795_000_000_000 + n * 1_000).toString(36).padStart(9, "0")}_0000`;

const COMMITTED: EnginesAgainstHead = {
  state: "committed",
  engines: { claude: { worker: "sdk" }, codex: { worker: "sdk" } },
};

export interface Fake {
  deps: WorkerSessionsDeps;
  /** The records the adapter lists. */
  records: SessionListEntry[];
  started: StartSessionInput[];
  prepared: { wid: string; sharedWith?: string }[];
  discarded: WorkerWorkdir[];
  sends: [string, string][];
  interrupts: string[];
  stops: string[];
  /** What the next `engines()` returns, or throws. */
  engines: { found: EnginesAgainstHead | Error };
  /** The engines found on the machine. */
  installed: string[];
  /** The open runs of each task. */
  runs: Record<string, { runId: string; workdir?: string }[]>;
  tasks: Set<string> | "off";
  /** What the worktree provider gives: `none` for a project with no worktrees, an error for a failure. */
  worktree: { mode: "own" | "none" | Error; sharedPath?: string };
  /** The next `startSession` fails with this; `after` leaves the record behind, as a start that failed late would. */
  failStart: { error: Error; after?: boolean } | undefined;
  /** What the feed of every session holds; the live stream gives the same. */
  feed: SessionEvent[];
  /** Adds a record of a session as the list would show it. */
  add(entry: Partial<SessionListEntry> & { name: string; id: string }): SessionListEntry;
}

let counter = 0;

export function fake(over: Partial<WorkerSessionsDeps> = {}): Fake {
  const f: Fake = {
    records: [],
    started: [],
    prepared: [],
    discarded: [],
    sends: [],
    interrupts: [],
    stops: [],
    engines: { found: COMMITTED },
    installed: ["claude", "codex"],
    runs: {},
    tasks: new Set(["T-1", "T-2"]),
    worktree: { mode: "own" },
    failStart: undefined,
    feed: [started(1)],
    add(entry) {
      const row: SessionListEntry = {
        mode: "sdk",
        status: { state: "running" },
        agent: { engine: "claude" },
        cwd: `/proj/.kodel/worktrees/${entry.name}`,
        ...entry,
      };
      f.records.push(row);
      return row;
    },
    deps: undefined as never,
  };
  const live = new Map<string, "running">();
  void live;
  f.deps = {
    adapter: {
      async list(filter) {
        return f.records.filter((r) => filter?.name === undefined || r.name === filter.name);
      },
      async stop(id, opts) {
        f.stops.push(id);
        const row = f.records.find((r) => r.id === id);
        if (row === undefined) throw Object.assign(new Error("gone"), { code: "NOT_FOUND" });
        row.status = {
          state: "killed",
          reason: "stopped",
          stoppedBy: "person",
          stoppedVia: opts?.via ?? "web",
        };
        return row.status;
      },
      async send(id, text) {
        f.sends.push([id, text]);
        return { bytes: text.length };
      },
      async interrupt(id) {
        f.interrupts.push(id);
      },
      async feed(_id, from = 0) {
        return f.feed.filter((e) => e.seq > from);
      },
      async subscribe(): Promise<SdkSubscription> {
        const listeners: ((e: SessionEvent) => void)[] = [];
        setTimeout(() => {
          for (const e of f.feed) for (const l of listeners) l(e);
        }, 1);
        return {
          welcome: { v: 1, mode: "sdk", seq: f.feed.at(-1)?.seq ?? 0, capabilities: CAPABILITIES },
          onEvent: (l) => void listeners.push(l),
          onEnd: () => undefined,
          close: () => undefined,
        };
      },
    },
    async startSession(input) {
      f.started.push(input);
      if (f.failStart !== undefined && f.failStart.after !== true) throw f.failStart.error;
      const id = sessionId(++counter);
      f.add({
        id,
        name: `kx-${input.wid}`,
        cwd: input.workdir,
        agent: { engine: input.engine },
        worker: input.worker,
        ...(input.parent === undefined ? {} : { parent: input.parent }),
      });
      if (f.failStart !== undefined) throw f.failStart.error;
      return { id, name: `kx-${input.wid}` };
    },
    worktrees: {
      async prepareSession(input) {
        f.prepared.push(input);
        const mode = f.worktree.mode;
        if (mode instanceof Error) throw mode;
        if (mode === "none") return undefined;
        if (input.sharedWith !== undefined && f.worktree.sharedPath === input.sharedWith) {
          return { path: input.sharedWith, branch: "kodel/r_shared", created: false, shared: true };
        }
        return {
          path: `/proj/.kodel/worktrees/${input.wid}`,
          branch: `kodel/${input.wid}`,
          created: true,
          shared: false,
        };
      },
      async discard(workdir) {
        f.discarded.push(workdir);
      },
    },
    openRuns: async (task) => f.runs[task] ?? [],
    taskExists: async (key) => (f.tasks === "off" ? "off" : f.tasks.has(key) ? "found" : "missing"),
    engines: async () => {
      if (f.engines.found instanceof Error) throw f.engines.found;
      return f.engines.found;
    },
    installed: async () => f.installed,
    redact: (text) => text.replace(/sk-[A-Za-z0-9-]{12,}/g, "[REDACTED:api-key]"),
    ...over,
  };
  return f;
}

const CAPABILITIES: SdkCapabilities = sdkCapabilities({ interrupt: true });

export const started = (seq: number): SessionEvent =>
  ({
    v: 2,
    id: "00000000-0000-7000-8000-000000000000",
    seq,
    ts: 1_795_000_000_000 + seq,
    type: "session.started",
    engine: "claude",
    nativeId: "conv-1",
    permissions: "dontAsk",
    capabilities: CAPABILITIES,
  }) as SessionEvent;

export const session = (
  wid: string,
  n: number,
  over: Omit<Partial<SessionListEntry>, "worker"> & { worker?: Partial<SessionWorker> } = {},
): SessionListEntry & { worker: SessionWorker } => {
  const { worker, ...rest } = over;
  return {
    id: sessionId(n),
    name: `kx-${wid}`,
    mode: "sdk",
    status: { state: "running" },
    agent: { engine: "claude" },
    cwd: `/proj/.kodel/worktrees/${wid}`,
    worker: { title: `title ${wid}`, branch: `kodel/${wid}`, shared: false, ...worker },
    ...rest,
  };
};

export const states = (...s: SessionState[]) => s;

/** A node's API with the sessions of `f`, and a paired device that calls it. */
export async function node(
  f: Fake,
  opts: { readOnly?: boolean; clock?: () => number; managers?: () => ManagerService } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "kodel-web-workers-"));
  const api: WebApi = {
    ...(await demoApi(Date.now())),
    source: "project",
    ...(opts.readOnly === true ? {} : { workers: workerSessions(f.deps) }),
  };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: {
      ...sourceOf([{ api }]),
      ...(opts.managers === undefined ? {} : { managers: opts.managers }),
    },
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
  });
  const pair = async (name: string) => {
    const { code } = await devices.createPairing();
    const answer = await handler.handle({
      method: "POST",
      path: "/v1/pair",
      query: new URLSearchParams(),
      headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
      body: JSON.stringify({ code, name }),
      ip: "127.0.0.1",
    });
    return (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  };
  const as =
    (cookie: string) =>
    (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string | undefined> = {},
    ): Promise<WebResponse> => {
      const request: WebRequest = {
        method,
        path: at(api.project, path),
        query: new URLSearchParams(),
        headers: {
          host: HOST,
          origin: `http://${HOST}`,
          ...(cookie === "" ? {} : { cookie }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? "" : JSON.stringify(body),
        ip: "127.0.0.1",
      };
      return handler.handle(request);
    };
  const cookie = await pair("phone");
  return {
    api,
    handler,
    audit,
    cookie,
    call: as(cookie),
    as,
    pair,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
