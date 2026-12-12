/**
 * `kodel daemon run|status|stop` and `kodel project add|rm|ls|serve` (TASK-JEGN): the command around
 * the node's loop (`node/daemon.ts`). The node record keeps it to one per user and state base; the
 * signals and a new build stop it the same way (the actions and calls in hand finish, the workers go
 * on); the exit codes are the ones a service manager reads (75: start me again, 78: do not).
 */
import { stat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import {
  acquireNodeRecord,
  acquireServeRecord,
  type NodePlace,
  type NodeRecordHandle,
  NodeRecordRefused,
  nodePlace,
  nodeSocketPlace,
  probeSocket,
  projectStamp,
  readNodeRecord,
  readRegistry,
  type SocketConnect,
  servePlace,
  sweepSandbox,
  syncRoots,
} from "@kodel-ai/local";
import { type HostQueue, redactText } from "@kodel-ai/pipeline-core";
import {
  autostartOf,
  maxAgentsOf,
  REGISTRY_READ_VERSION,
  type RegistryEntry,
} from "@kodel-ai/pipeline-core/node";
import {
  createNodeDaemon,
  NODE_DRAIN_MS,
  NODE_EXIT_REFUSED,
  type NodeDaemon,
  type ProjectRuntime,
} from "./node/daemon";
import { plain } from "./plain";

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const iso = (ms: number) => new Date(ms).toISOString();

/** How long `kodel daemon stop` waits for the node to leave before it says so. */
export const STOP_WAIT_MS = 30_000;

/** The parts of the web server the node drives (`web/node-web.ts`). */
export interface NodeWebPort {
  url: string;
  /** Prints the addresses; called once the first look has opened the projects, so they can be served. */
  announce?(): Promise<void>;
  retireProject(id: string, drainMs: number): Promise<void>;
  projectChanged(id: string): void;
  close(drainMs: number): Promise<void>;
}

/** The size and time of the program file: a new build on disk stops the node with 75. */
async function buildStamp(): Promise<string | undefined> {
  const file = process.argv[1];
  if (file === undefined) return undefined;
  const info = await stat(file);
  return `${info.size}:${info.mtimeMs}`;
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export interface RunNodeInput {
  base: string;
  build: string;
  platform: NodeJS.Platform;
  host: string;
  port: number;
  url?: string;
  mcp: boolean;
  ask: boolean;
  /** The channel of `--self-update`, kept in the node's record for `kodel daemon status`. */
  selfUpdate?: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Builds the set of objects of one project (`cli.ts`, through the project's scope). */
  open(entry: RegistryEntry, log: (line: string) => void): Promise<ProjectRuntime>;
  /**
   * Starts the web server over the node's projects; it answers from `node` once the loop runs. Throws
   * `PortTaken` (any error with `code: "PORT_TAKEN"`) when the port is taken.
   */
  startWeb(node: () => NodeDaemon | undefined): Promise<NodeWebPort>;
  /** One line of the audit, in the web folder of the state base. */
  audit(line: string): void;
  /** Ends the node when aborted; without one, `SIGTERM`, `SIGINT` and `SIGHUP` do. */
  signal?: AbortSignal;
  /** For tests: the loop's timing. */
  cycleMs?: number;
  /** The host's queue of the node's executor: told the executor's `max_agents` at each read of the registry. */
  queue?: { queue: HostQueue; setMaxAgents(max: number): void };
}

/** Runs the node until a signal (0), a new build on disk (75) or a refusal at the start (78). */
export async function runNode(input: RunNodeInput): Promise<number> {
  const place = nodePlace({ base: input.base });
  // The registry is read before anything is taken: a node started with a registry it refuses is not
  // fixed by a restart.
  let entries: RegistryEntry[];
  try {
    const registry = await readRegistry(input.base);
    entries = registry.projects;
    input.queue?.setMaxAgents(maxAgentsOf(registry));
    // The line copy the hook and the commands find the projects by: a registry written before it had none.
    await syncRoots(input.base);
  } catch (error) {
    input.err(`kodel: ${plain(error instanceof Error ? error.message : String(error))}\n`);
    return NODE_EXIT_REFUSED;
  }
  let record: NodeRecordHandle;
  try {
    record = await acquireNodeRecord(place, {
      now: Date.now(),
      build: input.build,
      listen: { host: input.host, port: input.port },
      mcp: input.mcp,
      ask: input.ask,
      ...(input.selfUpdate === undefined ? {} : { selfUpdate: input.selfUpdate }),
      registry: REGISTRY_READ_VERSION,
      platform: input.platform,
    });
  } catch (error) {
    if (error instanceof NodeRecordRefused) {
      input.err(`kodel: ${plain(error.message)}\n`);
      return NODE_EXIT_REFUSED;
    }
    const why = error instanceof Error ? error.message : String(error);
    input.err(
      `kodel: the record of kodel daemon cannot be written at ${plain(place.file)} (${plain(why)}); check the state base (KODEL_STATE_DIR)\n`,
    );
    return NODE_EXIT_REFUSED;
  }
  const log = (line: string) => input.out(`${iso(Date.now())} ${plain(line)}\n`);
  const controller = new AbortController();
  const stop = (why: string) => {
    if (controller.signal.aborted) return;
    log(`stopping (${why}): the actions and calls in hand are finished; the workers go on`);
    controller.abort();
  };
  // A second signal does not wait: the person wants it gone now.
  const handlers = SIGNALS.map((name) => ({
    name,
    handler: () => {
      if (!controller.signal.aborted) {
        stop(name);
        return;
      }
      log(`stopped at once (${name} again); the workers go on`);
      process.exit(name === "SIGINT" ? 130 : 143);
    },
  }));
  if (input.signal === undefined) {
    for (const { name, handler } of handlers) process.on(name, handler);
  } else if (input.signal.aborted) {
    controller.abort();
  } else {
    input.signal.addEventListener("abort", () => stop("asked to stop"), { once: true });
  }
  let node: NodeDaemon | undefined;
  let web: NodeWebPort | undefined;
  // Started once, when the stop begins: the web drains alongside the node, within the same limit.
  let webClosed: Promise<void> | undefined;
  const closeWeb = (): Promise<void> => {
    webClosed ??= web?.close(NODE_DRAIN_MS).catch(() => undefined);
    return webClosed ?? Promise.resolve();
  };
  try {
    input.out(
      `kodel daemon\nstate base: ${plain(input.base)}\nbuild:      ${plain(input.build)}\n`,
    );
    try {
      web = await input.startWeb(() => node);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const why = error instanceof Error ? error.message : String(error);
      input.err(
        code === "PORT_TAKEN"
          ? `kodel: ${plain(why)}\n`
          : `kodel: the web server cannot be started: ${plain(why)}\n`,
      );
      return NODE_EXIT_REFUSED;
    }
    const url = web.url;
    await record.write({ url });
    input.out(
      `projects:   ${entries.length}${entries.length === 0 ? " (kodel project add in a project adds one)" : ` (${entries.map((e) => plain(e.id)).join(", ")})`}\n`,
    );
    if (input.platform === "win32") {
      input.out("On Windows the node serves the web UI, the API and MCP; it starts no agents.\n");
    }
    // D-14: what a device, a token and the flags reach.
    input.out(
      `Paired devices${input.mcp ? " and tokens" : ""}${input.ask ? " (and --ask)" : ""} reach every registered project of this node.\n`,
    );
    const opened = web;
    node = createNodeDaemon({
      platform: input.platform,
      now: Date.now,
      sleep: sleepFor,
      ...(input.cycleMs === undefined ? {} : { cycleMs: input.cycleMs }),
      readRegistry: async () => {
        const registry = await readRegistry(input.base);
        // The executor's limit is read with the registry: an edit applies at the next look.
        input.queue?.setMaxAgents(maxAgentsOf(registry));
        return {
          projects: registry.projects,
          autostart: autostartOf(registry),
          ...(registry.paused === undefined ? {} : { paused: registry.paused }),
        };
      },
      ...(input.queue === undefined ? {} : { queue: input.queue.queue }),
      // What the agents' sandbox left behind when a holder or the node died (TASK-M4CA).
      ...(input.platform === "win32" ? {} : { sweepSandbox: () => sweepSandbox(input.base) }),
      exists: (path) =>
        stat(path).then(
          (info) => info.isDirectory(),
          () => false,
        ),
      // The person's settings of the project (its tasks) are kept apart from its config: a change of either opens it again.
      stamp: (entry) => projectStamp(entry.path, input.base),
      open: (entry) => input.open(entry, (line) => log(`${entry.id}: ${line}`)),
      acquireServe: (entry) =>
        acquireServeRecord(servePlace({ base: input.base, root: entry.path }), {
          now: Date.now(),
          build: input.build,
        }),
      record,
      buildStamp,
      log,
      audit: input.audit,
      retired: (id) => opened.retireProject(id, NODE_DRAIN_MS),
      changed: (id) => opened.projectChanged(id),
      stopping: () => void closeWeb(),
      ready: () => opened.announce?.(),
    });
    const result = await node.run(controller.signal);
    if (result.exit !== 0)
      log(`exit ${result.exit}: ${plain(result.reason ?? "")}; start it again`);
    return result.exit;
  } finally {
    for (const { name, handler } of handlers) process.off(name, handler);
    await closeWeb();
    await record.release();
  }
}

// ── status ───────────────────────────────────────────────────────────────────

/** A cycle older than this is said: the node may be stuck. */
const CYCLE_LATE_MS = 120_000;

export interface NodeStatusInput {
  base: string;
  platform: NodeJS.Platform;
  now: number;
  out: (text: string) => void;
  /** The project whose serve status is printed in full (`--project`). */
  project?: string;
  /** Prints the full serve status of one registered project (what `kodel serve --status` printed). */
  printProject?(entry: RegistryEntry): Promise<void>;
  /** For tests: how the node's socket is connected to. */
  connect?: SocketConnect;
}

/** `kodel daemon status`: from the node record and the registry; no login and no network. */
export async function printNodeStatus(input: NodeStatusInput): Promise<void> {
  const place = nodePlace({ base: input.base });
  const read = await readNodeRecord(place, { platform: input.platform });
  const registry = await readRegistry(input.base).catch((error: unknown) => {
    input.out(
      `the registry is refused: ${plain(error instanceof Error ? error.message : String(error))}\n`,
    );
    return undefined;
  });
  const entries = registry?.projects ?? [];
  if (read === undefined || (read.kind === "record" && !read.alive)) {
    input.out(
      `kodel daemon: not running for this state base (${plain(input.base)}); start it with kodel daemon run\n`,
    );
  } else if (read.kind === "unreadable") {
    input.out(`kodel daemon: its record cannot be read (${plain(read.why)})\n`);
  } else {
    const { record } = read;
    input.out(
      `kodel daemon: running (pid ${record.pid}, since ${iso(record.started)})${record.url === undefined ? "" : ` ${plain(record.url)}`}\n`,
    );
    if (record.cycle_at !== undefined && input.now - record.cycle_at > CYCLE_LATE_MS) {
      input.out(`no cycle finished since ${iso(record.cycle_at)}\n`);
    }
    if (registry?.managerRaw !== undefined && (record.registry ?? 1) < REGISTRY_READ_VERSION) {
      input.out(
        `this node (build ${plain(record.build)}) cannot read this registry (it has a manager: block); restart it: kodel daemon stop, then kodel daemon run\n`,
      );
    }
    // Not from the record (it does not name the socket): what answers there now. Why it is off is in the node's own output.
    if (input.platform !== "win32") {
      const { path } = nodeSocketPlace(input.base);
      const answer = await probeSocket(path, input.connect);
      input.out(`local sign-in: ${answer === "live" ? plain(path) : "off"}\n`);
    }
  }
  if (registry?.managerProblem !== undefined) {
    input.out(`manager sessions are off: ${plain(registry.managerProblem)}\n`);
  }
  if (registry !== undefined && !autostartOf(registry)) {
    input.out("autostart: off (autostart: false in projects.yaml); no task starts on its own\n");
  } else if (registry?.paused !== undefined) {
    input.out(
      `autostart: the node's queue is paused by ${plain(registry.paused.by)} since ${iso(registry.paused.at)}: kodel project resume --node\n`,
    );
  }
  const live = read?.kind === "record" && read.alive ? read.record : undefined;
  const shown =
    input.project === undefined ? entries : entries.filter((e) => e.id === input.project);
  if (input.project !== undefined && shown.length === 0) {
    input.out(`no project "${plain(input.project)}" in the registry; see kodel project ls\n`);
    return;
  }
  if (shown.length === 0) {
    input.out("no project is registered: kodel project add, in a project\n");
    return;
  }
  const width = Math.max(2, ...shown.map((e) => e.id.length));
  input.out(`${"ID".padEnd(width)}  STATE    PATH\n`);
  for (const entry of shown) {
    const seen = live?.projects.find((p) => p.id === entry.id);
    const state = seen?.state ?? "-";
    input.out(`${plain(entry.id).padEnd(width)}  ${state.padEnd(7)}  ${plain(entry.path)}\n`);
    if (seen?.serving_since !== undefined) {
      input.out(`${" ".repeat(width)}  serving since ${iso(seen.serving_since)}\n`);
    }
    // A reason may carry the text of an error (a config the loader refuses): redacted before it is shown.
    if (seen?.reason !== undefined) {
      input.out(`${" ".repeat(width)}  ${plain(redactText(seen.reason))}\n`);
    }
    // What went wrong in full: this command is the person's, on their machine (AC-25).
    if (seen?.detail !== undefined) {
      input.out(`${" ".repeat(width)}  ${plain(redactText(seen.detail))}\n`);
    }
    if (entry.paused !== undefined) {
      input.out(
        `${" ".repeat(width)}  queue paused by ${plain(entry.paused.by)} since ${iso(entry.paused.at)}: kodel project resume, in the project\n`,
      );
    }
  }
  if (input.project !== undefined && input.printProject !== undefined && shown[0] !== undefined) {
    input.out("\n");
    await input.printProject(shown[0]);
  }
}

/**
 * `kodel daemon status --json` (TASK-7P95): the same reads as the text, as one object for a program (the desktop's
 * wizard over SSH). Only the node record and the registry: no connection to the socket, which is named, not probed.
 */
export interface NodeStatusJson {
  /** The version of this kodel (the one that answers). */
  version: string;
  state_base: string;
  /** Whether the record names a live node. */
  running: boolean;
  /** The absolute path of the node's socket (`run/node.sock`); `null` on Windows, which has none. */
  socket: string | null;
  /** Of the running node; `null` when none runs. */
  pid: number | null;
  started: string | null;
  build: string | null;
  host: string | null;
  port: number | null;
  url: string | null;
  /** The channel of `--self-update`, or `null` when the node does not update itself. */
  self_update: string | null;
  /** Why the record or the registry could not be read; absent when both were. */
  problem?: string;
  projects: { id: string; path: string; state: string | null }[];
}

export interface NodeStatusJsonInput {
  base: string;
  platform: NodeJS.Platform;
  version: string;
  out: (text: string) => void;
}

export async function printNodeStatusJson(input: NodeStatusJsonInput): Promise<void> {
  const place = nodePlace({ base: input.base });
  const read = await readNodeRecord(place, { platform: input.platform });
  const problems: string[] = [];
  const registry = await readRegistry(input.base).catch((error: unknown) => {
    problems.push(
      `the registry is refused: ${redactText(error instanceof Error ? error.message : String(error))}`,
    );
    return undefined;
  });
  if (read?.kind === "unreadable") problems.push(`the node's record cannot be read: ${read.why}`);
  const live = read?.kind === "record" && read.alive ? read.record : undefined;
  const status: NodeStatusJson = {
    version: input.version,
    state_base: resolvePath(input.base),
    running: live !== undefined,
    socket: input.platform === "win32" ? null : resolvePath(nodeSocketPlace(input.base).path),
    pid: live?.pid ?? null,
    started: live === undefined ? null : iso(live.started),
    build: live?.build ?? null,
    host: live?.listen.host ?? null,
    port: live?.listen.port ?? null,
    url: live?.url ?? null,
    self_update: live?.self_update?.channel ?? null,
    ...(problems.length === 0 ? {} : { problem: problems.join("; ") }),
    projects: (registry?.projects ?? []).map((entry) => ({
      id: entry.id,
      path: entry.path,
      state: live?.projects.find((p) => p.id === entry.id)?.state ?? null,
    })),
  };
  input.out(`${JSON.stringify(status, null, 2)}\n`);
}

// ── stop ─────────────────────────────────────────────────────────────────────

export interface NodeStopInput {
  base: string;
  platform: NodeJS.Platform;
  out: (text: string) => void;
  confirm(question: string): Promise<boolean>;
  /** Sends the signal; `process.kill` by default. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  /** How many manager sessions of the node still run (they outlive the node); said after a stop. */
  liveManagers?: () => Promise<number>;
  /** Whether a pid is still the process that wrote the record (`sameProcess` by default); for tests. */
  isSame?: (pid: number, identity: unknown) => boolean;
  waitMs?: number;
}

/** `kodel daemon stop`: only the process its record names, after a check that it is that process. */
export async function stopNode(input: NodeStopInput): Promise<void> {
  const place: NodePlace = nodePlace({ base: input.base });
  const check = {
    platform: input.platform,
    ...(input.isSame === undefined ? {} : { isSame: input.isSame }),
  };
  const read = await readNodeRecord(place, check);
  if (read === undefined || (read.kind === "record" && !read.alive)) {
    input.out(`no kodel daemon runs for this state base (${plain(input.base)})\n`);
    return;
  }
  if (read.kind === "unreadable") {
    throw new Error(`the record of kodel daemon cannot be read (${read.why}); nothing was stopped`);
  }
  const { pid } = read.record;
  if (input.platform === "win32") {
    input.out(
      `kodel daemon (pid ${pid}) runs; stop it with Ctrl-C in its terminal, or through its service manager\n`,
    );
    return;
  }
  if (!(await input.confirm(`Stop kodel daemon (pid ${pid})? Agents keep running.`))) {
    throw new Error("not confirmed, nothing was changed");
  }
  // Checked again after the question: the node may have exited while the person read it, and its pid
  // been given to another process.
  const now = await readNodeRecord(place, check);
  if (now === undefined || now.kind !== "record" || !now.alive || now.record.pid !== pid) {
    input.out(`kodel daemon (pid ${pid}) is gone already; nothing was signalled\n`);
    return;
  }
  (input.kill ?? process.kill.bind(process))(pid, "SIGTERM");
  const sleep = input.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const until = Date.now() + (input.waitMs ?? STOP_WAIT_MS);
  while (Date.now() < until) {
    await sleep(250);
    const again = await readNodeRecord(place, check);
    if (
      again === undefined ||
      (again.kind === "record" && (!again.alive || again.record.pid !== pid))
    ) {
      input.out(`kodel daemon (pid ${pid}) stopped; the agents go on\n`);
      const live = await input.liveManagers?.().catch(() => 0);
      if (live !== undefined && live > 0) {
        input.out(`${live} manager sessions still live: kodel agent ls\n`);
      }
      return;
    }
  }
  input.out(
    `kodel daemon (pid ${pid}) is still finishing work and exits by itself; kodel daemon stop again ends it at once\n`,
  );
}
