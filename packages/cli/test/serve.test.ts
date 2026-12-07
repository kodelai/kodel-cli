/**
 * The serve work of a project at the command line (TASK-G8KM, T-44), now run by `kodel daemon`
 * (TASK-JEGN, D-10): the refusals of `kodel daemon run` and their exit code, a clean stop of the node
 * with the action in hand finished, `kodel daemon status --project` (which writes nothing), the one
 * launcher factory, a dead worker in `status` and `report`, the test names of the serve files, the
 * tool surface, and the real session adapter through a gate with a script standing for `claude`
 * (skipped where the process table cannot be read).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  acquireNodeRecord,
  acquireServeRecord,
  addProject,
  createServeDaemon,
  LocalPipelineHost,
  type LocalRun,
  nodePlace,
  openTaskService,
  ownProcessGroup,
  PipesSessionAdapter,
  projectHome,
  readProjectSettings,
  type ServeCycleResult,
  type ServeDaemon,
  servePlace,
  serveTasksOf,
  writeProjectSettings,
} from "@kodel-ai/local";
import type { AgentDecider } from "@kodel-ai/pipeline-core/mcp";
import {
  buildTaskTools,
  decisionTools,
  HISTORY_TOOLS,
  SERVER_INSTRUCTIONS,
  serverInstructions,
  TASK_INSTRUCTIONS,
  TOOLS,
  toolsFor,
} from "@kodel-ai/pipeline-core/mcp";
import type { RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { Exec } from "../src/claude-worker";
import { runCli } from "../src/cli";
import { runNode } from "../src/daemon-command";
import { NODE_EXIT_REFUSED, type NodeDaemon, type ProjectRuntime } from "../src/node/daemon";
import { openProjectRuntime } from "../src/node/runtime";
import { printServeStatus } from "../src/serve-command";
import { loadSessions } from "../src/tui/load";
import type { WebApi } from "../src/web/handler";
import { serveLauncherOf, serveWorkerOf } from "../src/worker-factory";
import { createSessionWorkerLauncher, execChild } from "../src/worker-launcher-session";
import { FakeLauncher } from "./fake-launcher";
import { writeKdlTasks } from "./task-settings";

const ONE = [
  "name: one",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write it",
  "  - slug: approve",
  "    kind: human",
  "    prompt: ok?",
  "  - slug: impl",
  "    kind: agent",
  "    prompt: implement it",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: impl }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

const groupReadable = ownProcessGroup() !== undefined;
const real = test.skipIf(
  process.platform === "win32" || (!groupReadable && process.env.KODEL_REQUIRE_PROCTABLE !== "1"),
);
const posix = test.skipIf(process.platform === "win32");

// The workers of these tests are today's `claude -p` (a script stands for it): the project says so,
// in the committed config and in every rewrite of it (the block is used only as committed).
const TASKS = "engines:\n  claude:\n    worker: print\n";
const SERVE_ON = "serve:\n  enabled: true\n  start:\n    - pipeline: one\n";

let dir: string;
let stateDir: string;
const made: string[] = [];

function project(config: string) {
  // The canonical path, as the registry keeps it: the serve record of a project is keyed by it.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-serve-cli-")));
  made.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "pipelines", "one.yaml"), ONE);
  writeFileSync(join(dir, ".kodel", "config.yaml"), config);
  writeFileSync(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
}

beforeEach(async () => {
  stateDir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-serve-state-")));
  made.push(stateDir);
  project(`worktree:\n  mode: off\n${TASKS}`);
  // The tasks of the project, as the test's own reads and the commands (under `stateDir`) find them.
  await writeKdlTasks(dir);
  await writeKdlTasks(dir, { KODEL_STATE_DIR: stateDir });
});
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const storeRoot = () => join(dir, ".kodel");
const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: {} });

async function cli(
  args: string[],
  over: {
    environment?: Record<string, string | undefined>;
    platform?: string;
    signal?: AbortSignal;
    cwd?: string;
    interactive?: boolean;
    insideSession?: () => "inside" | "outside" | "unknown";
  } = {},
) {
  let out = "";
  let err = "";
  const code = await runCli(["--root", dir, ...args], {
    cwd: over.cwd ?? dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: over.interactive ?? false,
    environment: over.environment ?? { KODEL_STATE_DIR: stateDir, PATH: join(stateDir, "no-bin") },
    confirm: async () => true,
    select: async () => [],
    sessionLauncher: { exec: process.execPath, args: [join(import.meta.dir, "../src/main.ts")] },
    ...(over.platform === undefined ? {} : { platform: over.platform }),
    ...(over.signal === undefined ? {} : { serveSignal: over.signal }),
    ...(over.insideSession === undefined ? {} : { insideSession: over.insideSession }),
  });
  return { code, out, err };
}

async function seedTask(title: string): Promise<string> {
  const opened = await openTaskService({ storeRoot: storeRoot() });
  const made_ = await opened.service.create({ title });
  if (!made_.ok) throw new Error("could not seed the task");
  return (made_.task as { key: string }).key;
}

/** Every file under `root` with its size and time, so a test can say nothing was written. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) {
        // A directory too: a file made and removed again, or an empty folder made, changes it.
        out.push(`${relative(root, path)}/ ${statSync(path).mtimeMs}`);
        walk(path);
      } else {
        const info = statSync(path);
        out.push(`${relative(root, path)} ${info.size} ${info.mtimeMs}`);
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

const nodeFile = () => nodePlace({ base: stateDir }).file;
const recordFile = () => servePlace({ base: stateDir, root: dir }).file;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !done(); i++) await wait(20);
  if (!done()) throw new Error(`not in time: ${what}`);
}

/** This project in the registry of the state base, with its serve switch on. */
const register = () => addProject(stateDir, { root: dir, id: "one" });

/**
 * `runNode` as `kodel daemon run` calls it, with a web server that binds no port (the sandbox of the
 * tests forbids it): it records that it was started and closed.
 */
function startNode(input: {
  open: (entry: RegistryEntry, log: (line: string) => void) => Promise<ProjectRuntime>;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
}) {
  let out = "";
  let err = "";
  let node: (() => NodeDaemon | undefined) | undefined;
  const web = { started: 0, closed: 0 };
  const exit = runNode({
    base: stateDir,
    build: "0.0.0-test",
    platform: input.platform ?? (process.platform as NodeJS.Platform),
    host: "127.0.0.1",
    port: 4317,
    mcp: false,
    ask: false,
    cycleMs: 20,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    audit: () => undefined,
    open: input.open,
    startWeb: async (current) => {
      node = current;
      web.started++;
      return {
        url: "http://127.0.0.1:4317",
        retireProject: async () => undefined,
        projectChanged: () => undefined,
        close: async () => {
          web.closed++;
        },
      };
    },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  return {
    exit,
    web,
    out: () => out,
    err: () => err,
    projects: () => node?.()?.projects() ?? [],
  };
}

/** The project's set of objects as the node builds it, with a page that answers nothing. */
function realRuntime(opened: string[]) {
  return (entry: RegistryEntry, log: (line: string) => void) => {
    opened.push(entry.id);
    return openProjectRuntime({
      entry,
      scope: {
        project: async () => ({ root: dir, dataDir: storeRoot(), via: "explicit" as const }),
        host: async () => host(),
        storagePlace: async () => {
          throw new Error("no storage place in this test");
        },
        openWorkerLauncher: async () => new FakeLauncher(),
      },
      web: async () => ({
        api: {} as WebApi,
        work: { pending: () => false, wait: async () => undefined, stop: async () => undefined },
        redact: (text) => text,
      }),
      platform: process.platform,
      // the node's own environment: its state base is where the registry and the project's identity are
      environment: { KODEL_STATE_DIR: stateDir },
      base: stateDir,
      launcher: { exec: process.execPath, args: [] },
      version: "0.0.0-test",
      log,
      webs: new Map(),
    });
  };
}

describe("jegn a stop keeps one limit", () => {
  test("t44_node_stop_closes_the_web_when_it_begins (jegn)", async () => {
    await register();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let draining = false;
    const controller = new AbortController();
    const node = startNode({
      platform: "win32",
      signal: controller.signal,
      open: async () => ({
        serveWith: () => {
          throw new Error("no serve cycle on Windows");
        },
        // Engine work a page decision started, still going when the stop comes.
        close: async () => {
          draining = true;
          await held;
        },
      }),
    });
    await until("the project is seen", () => node.projects()[0]?.state === "idle");
    controller.abort();
    // The node drains its project; the web has stopped taking calls already, not after that drain.
    await until("the project drains", () => draining);
    await until("the web is closed", () => node.web.closed === 1);
    release();
    expect(await node.exit).toBe(0);
    expect(node.web.closed).toBe(1);
  });
});

describe("t44 kodel serve refuses what a restart does not fix", () => {
  test("t44_serve_on_windows_starts_no_workers", async () => {
    await register();
    const built: string[] = [];
    const controller = new AbortController();
    const node = startNode({
      platform: "win32",
      signal: controller.signal,
      open: async (entry) => {
        built.push(entry.id);
        return {
          serveWith: () => {
            throw new Error("no serve cycle on Windows");
          },
          close: async () => undefined,
        };
      },
    });
    try {
      // The node starts and serves the web over the project, but runs no serve cycle there.
      await until("the project is seen", () => node.projects()[0]?.state === "idle");
      expect(node.projects()).toEqual([
        expect.objectContaining({
          id: "one",
          uuid: expect.any(String),
          path: dir,
          state: "idle",
          reason: "no agents run on Windows",
          autostart: { on: false, setting: true, why: "no agents run on Windows" },
        }),
      ]);
      expect(built).toEqual(["one"]);
      expect(node.web.started).toBe(1);
      expect(node.out()).toContain(
        "On Windows the node serves the web UI, the API and MCP; it starts no agents.",
      );
      expect(existsSync(join(stateDir, "serve"))).toBe(false);
      // The status says why, from the node's record.
      await until("the record names the project", () =>
        readFileSync(nodeFile(), "utf8").includes("no agents run on Windows"),
      );
      const status = await cli(["daemon", "status", "--project", "one"], { platform: "win32" });
      expect(status.code).toBe(0);
      expect(status.out).toContain(`kodel daemon: running (pid ${process.pid}`);
      expect(status.out).toMatch(/one\s+idle\s+/);
      expect(status.out).toContain("no agents run on Windows");
      expect(status.out).toContain("starts no workers");
    } finally {
      controller.abort();
    }
    expect(await node.exit).toBe(0);
    expect(node.err()).toBe("");
    expect(existsSync(join(stateDir, "serve"))).toBe(false);
    expect(existsSync(nodeFile())).toBe(false);
  }, 30_000);

  test("t44_serve_outside_a_project_refuses", async () => {
    // A folder that is no project cannot be registered: the node has nothing to serve there.
    const none = mkdtempSync(join(tmpdir(), "kodel-serve-none-"));
    made.push(none);
    let err = "";
    const code = await runCli(["project", "add"], {
      cwd: none,
      out: () => undefined,
      err: (t) => {
        err += t;
      },
      interactive: true,
      environment: { KODEL_STATE_DIR: stateDir, PATH: join(stateDir, "no-bin") },
      confirm: async () => true,
      select: async () => [],
    });
    expect(code).not.toBe(0);
    expect(err).toContain("no Kodel project here");
    expect(existsSync(join(stateDir, "projects.yaml"))).toBe(false);
    // A registry the node cannot read: refused before anything is taken, and a restart does not fix it.
    writeFileSync(join(stateDir, "projects.yaml"), "projects: [unclosed\n");
    const refused = await cli(["daemon", "run"]);
    expect(refused.code).toBe(NODE_EXIT_REFUSED);
    expect(refused.code).toBe(78);
    expect(refused.err).toContain(join(stateDir, "projects.yaml"));
    expect(refused.out).toBe("");
    expect(existsSync(join(stateDir, "daemon"))).toBe(false);
    expect(existsSync(join(stateDir, "serve"))).toBe(false);
  });

  test("t44_serve_refuses_from_an_engine_command", async () => {
    await register();
    const engine = await cli(["daemon", "run"], {
      environment: { KODEL_STATE_DIR: stateDir, KODEL_ENGINE: "1" },
    });
    expect(engine.code).toBe(78);
    expect(engine.err).toContain(
      "it will not run from a command the engine runs (KODEL_ENGINE is set)",
    );
    expect(existsSync(join(stateDir, "daemon"))).toBe(false);
    expect(existsSync(join(stateDir, "serve"))).toBe(false);
    // Inside an agent's session as well, whatever its environment says.
    const inside = await cli(["daemon", "run"], { insideSession: () => "inside" });
    expect(inside.code).toBe(78);
    expect(existsSync(join(stateDir, "daemon"))).toBe(false);
    // Another node holds the record: its pid and start are named, and nothing is taken over.
    const held = await acquireNodeRecord(nodePlace({ base: stateDir }), {
      now: Date.now(),
      build: "test",
      listen: { host: "127.0.0.1", port: 4317 },
      mcp: false,
      ask: false,
    });
    try {
      const second = await cli(["daemon", "run"]);
      expect(second.code).toBe(78);
      expect(second.err).toContain(`kodel daemon is already running (pid ${process.pid}, since`);
      expect(JSON.parse(readFileSync(nodeFile(), "utf8")).build).toBe("test");
      expect(existsSync(join(stateDir, "serve"))).toBe(false);
    } finally {
      await held.release();
    }
  });
});

describe("t44 kodel serve refuses a record it cannot write", () => {
  test("t44_serve_unwritable_state_base_refuses", async () => {
    // The folder of the node's record is a file: the record cannot be made, and a restart would not
    // change that.
    writeFileSync(join(stateDir, "daemon"), "");
    const result = await cli(["daemon", "run"]);
    expect(result.code).toBe(NODE_EXIT_REFUSED);
    expect(result.err).toContain(
      `kodel: the record of kodel daemon cannot be written at ${nodeFile()}`,
    );
    expect(result.err).toContain("check the state base (KODEL_STATE_DIR)");
    // The state base itself is a file: its registry cannot be read.
    const file = join(stateDir, "a-file");
    writeFileSync(file, "");
    const base = await cli(["daemon", "run"], {
      environment: { KODEL_STATE_DIR: file, PATH: join(stateDir, "no-bin") },
    });
    expect(base.code).toBe(NODE_EXIT_REFUSED);
    expect(base.err).toContain("kodel: ");
    const relative = await cli(["daemon", "run"], {
      environment: { KODEL_STATE_DIR: "not/absolute", PATH: join(stateDir, "no-bin") },
    });
    expect(relative.code).toBe(NODE_EXIT_REFUSED);
    expect(relative.err).toContain("KODEL_STATE_DIR must be an absolute path");
  });
});

/**
 * A runtime whose serve cycle is in hand until it is asked to stop, and then takes a moment more to
 * finish: what a stop must wait for.
 */
function slowRuntime(events: string[]) {
  return async (_entry: RegistryEntry): Promise<ProjectRuntime> => ({
    serveWith: () => {
      const daemon: ServeDaemon = {
        plan: async () => ({ config: "error", reason: "-" }),
        cycle: async (signal?: AbortSignal): Promise<ServeCycleResult> => {
          events.push("cycle");
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          await wait(50);
          events.push("finished");
          return { kind: "active" };
        },
        run: async () => ({ exit: 0 }),
        memory: () => ({ attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] }),
      };
      return daemon;
    },
    close: async () => {
      events.push("closed");
    },
  });
}

describe("t44 kodel serve stops cleanly", () => {
  test("t44_serve_stops_cleanly", async () => {
    await register();
    // In the process: an abort is a stop; the records are gone and the exit is 0.
    const opened: string[] = [];
    const controller = new AbortController();
    const node = startNode({ signal: controller.signal, open: realRuntime(opened) });
    // Every registered project has its cycle: the node's autostart is on by default (TASK-ZDXQ).
    await until("the project is active", () => node.projects()[0]?.state === "active");
    expect(existsSync(nodeFile())).toBe(true);
    expect(existsSync(recordFile())).toBe(true);
    // The config outside the serve block changes: the project is built again, and the node goes on.
    writeFileSync(join(storeRoot(), "config.yaml"), `worktree:\n  mode: auto\n${TASKS}`);
    await until("the project is built again", () => opened.length === 2);
    expect(node.out()).toContain("one: the config changed; the project is built again");
    await until("the project is active again", () => node.projects()[0]?.state === "active");
    controller.abort();
    expect(await node.exit).toBe(0);
    expect(node.out()).toContain(`state base: ${stateDir}`);
    expect(node.out()).toContain("projects:   1 (one)");
    expect(node.out()).toContain("the workers go on");
    expect(node.err()).toBe("");
    expect(node.web.closed).toBe(1);
    expect(existsSync(nodeFile())).toBe(false);
    expect(existsSync(recordFile())).toBe(false);
    // An action in hand when the stop comes is finished before the node lets its records go.
    const events: string[] = [];
    const again = new AbortController();
    const slow = startNode({ signal: again.signal, open: slowRuntime(events) });
    await until("a cycle is in hand", () => events.includes("cycle"));
    again.abort();
    expect(await slow.exit).toBe(0);
    expect(events).toEqual(["cycle", "finished", "closed"]);
    expect(existsSync(nodeFile())).toBe(false);
    expect(existsSync(recordFile())).toBe(false);
  }, 30_000);

  posix(
    "t44_serve_stops_cleanly_on_a_signal",
    async () => {
      await register();
      const entry = join(import.meta.dir, "../../local/src/session-holder-entry.ts");
      const adapter = new PipesSessionAdapter({
        base: stateDir,
        root: dir,
        baseEnv: { PATH: process.env.PATH ?? "", HOME: stateDir },
        holder: { exec: process.execPath, args: [entry, "holder"] },
        intermediate: { exec: process.execPath, args: [entry] },
      });
      // A worker that runs while the node stops: it is not the node's child and goes on.
      const worker = await adapter.start({
        argv: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
        cwd: dir,
        name: "kw-r_0mw53d7fj_o2lc",
        origin: "cli",
        timeoutMs: 120_000,
        inheritEnv: true,
      });
      try {
        for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
          // No signal is given to the node: it listens to the process's own, as `kodel daemon run` does.
          const events: string[] = [];
          const node = startNode({ open: slowRuntime(events) });
          await until(`a cycle is in hand (${signal})`, () => events.includes("cycle"));
          expect(existsSync(nodeFile()), signal).toBe(true);
          expect(existsSync(recordFile()), signal).toBe(true);
          process.kill(process.pid, signal);
          expect(await node.exit, signal).toBe(0);
          expect(node.out(), signal).toContain(
            `stopping (${signal}): the actions and calls in hand are finished; the workers go on`,
          );
          expect(events, signal).toEqual(["cycle", "finished", "closed"]);
          expect(existsSync(nodeFile()), signal).toBe(false);
          expect(existsSync(recordFile()), signal).toBe(false);
          expect(process.listenerCount(signal), signal).toBe(0);
          expect((await adapter.status(worker.id)).state, signal).toBe("running");
        }
      } finally {
        await adapter.stop(worker.id).catch(() => undefined);
      }
    },
    60_000,
  );
});

describe("t44 kodel serve --status", () => {
  test("t44_serve_status_acts_on_nothing", async () => {
    writeFileSync(join(storeRoot(), "config.yaml"), `worktree:\n  mode: auto\n${TASKS}${SERVE_ON}`);
    // A registered project keeps its config, tasks and runs in its folder under the state base, where the
    // command reads them.
    await register();
    const folder = join(stateDir, "projects", "one");
    const nodeEnv = { KODEL_STATE_DIR: stateDir };
    const seed = async (title: string) => {
      const opened = await openTaskService({ storeRoot: folder, root: dir, env: nodeEnv });
      const made_ = await opened.service.create({ title });
      if (!made_.ok) throw new Error("could not seed the task");
      return (made_.task as { key: string }).key;
    };
    const orphanKey = await seed("A task with a run and no agent");
    await seed("A task the next cycle starts");
    const h = new LocalPipelineHost({
      root: dir,
      storeRoot: folder,
      heartbeatMs: 0,
      environment: nodeEnv,
    });
    const orphan = await h.start({
      pipeline: "one",
      task: "A task with a run and no agent",
      restart: true,
      task_key: orphanKey,
      caller: { name: "kodel-tui", version: "0.0.0-test" },
    });
    const place = servePlace({ base: stateDir, root: dir });
    const record = await acquireServeRecord(place, { now: Date.now(), build: "test" });
    await record.writeCycle({ state: "active", cycle_at: Date.now() });
    try {
      const before = [...snapshot(dir), ...snapshot(stateDir)];
      const launcher = new FakeLauncher();
      let out = "";
      await printServeStatus({
        root: dir,
        dataDir: folder,
        host: h,
        launcher,
        place,
        version: "0.0.0-test",
        out: (t) => {
          out += t;
        },
      });
      expect(out).toContain(`serve: active (pid ${process.pid}, since`);
      expect(out).toContain(`state base:  ${stateDir}`);
      expect(out).toContain(
        "limits:      working 0 (agents.max none, the executor's max_agents 4), sessions started by hand 0, alive 0, runs with a worker 0 of 1",
      );
      expect(out).toContain("rule 1:      pipeline one, approval required");
      // What the next cycle would do is not shown here (TASK-H9QP).
      expect(out).not.toContain("next cycle");
      expect(out).not.toContain(`start of ${orphanKey}`);
      expect(out).toContain(
        `no agent:    ${orphan.run.runId}: open run with a task and no agent; any agent continues it with pipeline_next_step`,
      );
      expect(launcher.starts).toEqual([]);
      expect(launcher.resumes).toEqual([]);
      expect([...snapshot(dir), ...snapshot(stateDir)]).toEqual(before);
      // Through the command, with no claude on PATH: it still says what runs and writes nothing.
      const shown = await cli(["daemon", "status", "--project", "one"]);
      expect(shown.code).toBe(0);
      expect(shown.out).toContain("kodel daemon: not running for this state base");
      expect(shown.out).toMatch(/one\s+-\s+/);
      expect(shown.out).toContain(`serve: active (pid ${process.pid}`);
      expect(shown.out).toContain(`no agent:    ${orphan.run.runId}`);
      expect(shown.out).toContain("starts:      blocked: claude was not found on PATH");
      expect([...snapshot(dir), ...snapshot(stateDir)]).toEqual(before);
    } finally {
      await record.release();
    }
    let off = "";
    await printServeStatus({
      root: dir,
      dataDir: folder,
      host: h,
      launcher: new FakeLauncher(),
      place,
      version: "0.0.0-test",
      out: (t) => {
        off += t;
      },
    });
    expect(off).toContain(
      "serve: off (kodel daemon does not serve this project (no node runs, or the project is not registered))",
    );
  }, 30_000);
});

describe("t44 kodel serve --status with serve.enabled, which is no longer read", () => {
  test("t44_zdxq_serve_status_says_serve_enabled_is_not_read", async () => {
    writeFileSync(
      join(storeRoot(), "config.yaml"),
      `worktree:\n  mode: auto\n${TASKS}serve:\n  enabled: false\n  start:\n    - pipeline: one\n    - pipeline: one\n      match:\n        priority: [high]\n        approval: any\n`,
    );
    const key = await seedTask("A task a daemon would start");
    let out = "";
    await printServeStatus({
      root: dir,
      dataDir: storeRoot(),
      host: host(),
      launcher: new FakeLauncher(),
      place: servePlace({ base: stateDir, root: dir }),
      version: "0.0.0-test",
      out: (t) => {
        out += t;
      },
    });
    expect(out).toContain(
      "config:      serve.enabled in .kodel/config.yaml is no longer read: the node starts tasks by its own autostart setting",
    );
    expect(out).toContain(`start queue: 1. ${key}`);
    expect(out).toContain(
      "rule 1:      pipeline one, approval required\nrule 2:      pipeline one, priority high, approval any\n",
    );
    expect(out).not.toContain("next cycle");
  });
});

describe("t44 one launcher", () => {
  test("t44_one_launcher_factory", async () => {
    const src = (name: string) => readFileSync(join(import.meta.dir, "../src", name), "utf8");
    const cli_ = src("cli.ts");
    expect(cli_).not.toContain("createSessionWorkerLauncher");
    const action = (command: string) => {
      const at = cli_.indexOf(`.command("${command}")`);
      const next = cli_.indexOf(".command(", at + 1);
      return cli_.slice(at, next < 0 ? undefined : next);
    };
    expect(action("tui")).toContain("await openWorkerLauncher()");
    // The node builds each project's launcher through the project's scope, the same factory.
    expect(action("run")).toContain("scopeOfEntry(entry)");
    expect(src("node/runtime.ts")).toContain("await scope.openWorkerLauncher()");
    expect(action("status")).toContain("await scope.openWorkerLauncher()");
    // The factory is the one place outside the session launcher itself that builds a launcher.
    const users = readdirSync(join(import.meta.dir, "../src"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => src(f).includes("createSessionWorkerLauncher("));
    expect(users.sort()).toEqual(["worker-factory.ts", "worker-launcher-session.ts"]);
    // The daemon's port is that launcher: the same starts, and the records with their last output.
    const launcher = new FakeLauncher();
    const port = serveLauncherOf(launcher);
    await port.start({ runId: "r_0mw53d7fj_o2lc", workdir: "/w", title: "t" });
    expect(launcher.starts).toEqual([{ runId: "r_0mw53d7fj_o2lc", workdir: "/w", title: "t" }]);
    const status = launcher.statusMap.get("r_0mw53d7fj_o2lc");
    if (!status) throw new Error("no status");
    launcher.statusMap.set("r_0mw53d7fj_o2lc", { ...status, lastOutputAt: 1_234 });
    expect((await port.statuses(["r_0mw53d7fj_o2lc"])).get("r_0mw53d7fj_o2lc")).toEqual(
      serveWorkerOf({ ...status, lastOutputAt: 1_234 }),
    );
    expect(serveWorkerOf({ ...status, lastOutputAt: 1_234 }).lastOutputAt).toBe(1_234);
    expect("lastOutputAt" in serveWorkerOf(status)).toBe(false);
  });
});

describe("t44 a dead worker in status and report", () => {
  test("t44_status_and_report_show_a_dead_worker", async () => {
    const key = await seedTask("Add a flag");
    const h = host();
    const started = await h.start({
      pipeline: "one",
      task: "Add a flag",
      restart: true,
      task_key: key,
      caller: { name: "kodel-serve", version: "0.0.0-test" },
    });
    const runId = started.run.runId;
    const run = (await h.open(runId)) as LocalRun;
    const at = new Date(2026, 10, 6, 10, 2).getTime();
    expect(
      await run.noteWorker({ worker: `kw-${runId}`, id: "a_0mw5abcde_x1y2", reason: "lost", at }),
    ).toEqual({ written: true });
    const status = await cli(["status", runId]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(
      `worker:    agent kw-${runId} lost at 10:02 (its holder is gone); any agent continues the run with pipeline_next_step`,
    );
    const report = await cli(["report", runId]);
    expect(report.code).toBe(0);
    expect(report.out).toContain("background agents that the daemon saw gone:");
    // local time, as status gives it
    expect(report.out).toContain(`2026-11-06 10:02  kw-${runId}  lost`);
    const json = await cli(["report", runId, "--json"]);
    expect(JSON.parse(json.out).workers_gone).toEqual([
      { at, worker: `kw-${runId}`, id: "a_0mw5abcde_x1y2", reason: "lost" },
    ]);
    // The TUI reads the same note into the session.
    const loaded = await loadSessions(h, Date.now());
    expect(loaded.sessions.find((s) => s.id === runId)?.workerGone).toEqual({
      worker: `kw-${runId}`,
      id: "a_0mw5abcde_x1y2",
      reason: "lost",
      at,
    });
  });
});

describe("t46 kodel serve --status shows the queues", () => {
  test("t46_status_prints_the_queues", async () => {
    writeFileSync(
      join(storeRoot(), "config.yaml"),
      `worktree:\n  mode: auto\n${TASKS}serve:\n  enabled: false\n  start:\n    - pipeline: one\n`,
    );
    const opened = await openTaskService({ storeRoot: storeRoot() });
    // Shaped like a token; put together here so that no file holds one.
    const secret = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const seed = async (input: Record<string, unknown>): Promise<string> => {
      const made_ = await opened.service.create({ title: `A task ${secret}`, ...input });
      if (!made_.ok) throw new Error(JSON.stringify(made_));
      return (made_.task as { key: string }).key;
    };
    const low = await seed({ priority: "low" });
    const normal = await seed({});
    const high = await seed({ priority: "high", depends_on: [low] });
    const other = await seed({ conflicts_with: [normal] });
    const h = host();
    // A run of the task `other` must not run beside, started in a session.
    const going = await h.start({
      pipeline: "one",
      task: "going",
      restart: true,
      task_key: normal,
      caller: { name: "kodel-tui", version: "0.0.0-test" },
    });
    const before = [...snapshot(dir), ...snapshot(stateDir)];
    let out = "";
    await printServeStatus({
      root: dir,
      dataDir: storeRoot(),
      host: h,
      launcher: new FakeLauncher(),
      place: servePlace({ base: stateDir, root: dir }),
      version: "0.0.0-test",
      out: (t) => {
        out += t;
      },
    });
    // The low task goes first: the high task that waits for it raised it.
    expect(out).toContain(
      `start queue: 1. ${low}: priority high (raised by ${high}), unblocks 1\n`,
    );
    expect(out).not.toContain("start queue: 2.");
    expect(out).toContain(`blocked:     ${high} waits for ${low} (open)\n`);
    expect(out).toContain(
      `blocked:     ${other} conflicts with ${normal} (run ${going.run.runId})\n`,
    );
    // The same as the plan says, and never a title.
    expect(out).toContain(`start queue: 1. ${low}: priority high`);
    expect(out).not.toContain(secret);
    expect(out).not.toContain("ghp_");
    expect([...snapshot(dir), ...snapshot(stateDir)]).toEqual(before);
  }, 30_000);
});

describe("t44 the decision id", () => {
  test("t44_test_names_carry_the_decision_id", () => {
    const repo = join(import.meta.dir, "../../..");
    // The decision ids as docs/serve.md names them (T-44, and T-45 and T-46 for the task links); the test
    // names carry one of them in lower case, without the dash.
    const headings = [
      ...readFileSync(join(repo, "docs/serve.md"), "utf8").matchAll(/^## Decision (T-\d+)\s*$/gm),
    ].map((m) => (m[1] ?? "").toLowerCase().replace("-", ""));
    expect(headings).toContain("t44");
    const prefix = new RegExp(`\\b(?:${headings.join("|")})_`);
    const files = [
      ...readdirSync(join(repo, "packages/pipeline-core/test"))
        .filter((f) => /^serve-.*\.test\.ts$/.test(f))
        .map((f) => join("packages/pipeline-core/test", f)),
      ...readdirSync(join(repo, "packages/local/test"))
        .filter((f) => /^serve-.*\.test\.ts$/.test(f))
        .map((f) => join("packages/local/test", f)),
      "packages/local/test/config-serve.test.ts",
      "packages/local/test/task-mark.test.ts",
      "packages/cli/test/serve.test.ts",
    ];
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const text = readFileSync(join(repo, file), "utf8");
      const aliases = [...text.matchAll(/const (\w+) = test\.skipIf\(/g)].map((m) => m[1]);
      const callee = ["test", ...aliases].join("|");
      const pattern = new RegExp(
        `\\b(?:${callee})(?:\\.(?:skipIf|if)\\((?:[^()]|\\([^()]*\\))*\\)|\\.only|\\.todo)?\\(\\s*(["'\`])((?:(?!\\1).)*)\\1`,
        "g",
      );
      const names = [...text.matchAll(pattern)].map((m) => m[2] ?? "");
      expect(names.length, file).toBeGreaterThan(0);
      for (const name of names) expect(name, file).toMatch(prefix);
    }
  });
});

describe("t44 the tool surface", () => {
  test("t44_tool_surface_has_no_note_and_no_approve", () => {
    const decider: AgentDecider = {
      decideGate: async () => ({ ok: true }),
      acceptChange: async () => ({ ok: true }),
    };
    const tools = [
      ...TOOLS,
      ...toolsFor({ taskLink: true }),
      ...toolsFor({ taskLink: false }),
      ...HISTORY_TOOLS,
      ...decisionTools({ gate: true, pipelineChange: true }, decider),
      ...buildTaskTools({
        subtasks: true,
        runs: "full",
        comment: "append",
        fields: true,
        priority: true,
        types: true,
        provenance: true,
      }),
    ];
    expect(tools.length).toBeGreaterThan(10);
    const forbidden = /worker_note|noteWorker|note_worker/i;
    for (const tool of tools) {
      expect(tool.name, tool.name).not.toMatch(/approv/i);
      expect(tool.name, tool.name).not.toMatch(forbidden);
      expect(tool.description, tool.name).not.toMatch(forbidden);
      for (const [key, schema] of Object.entries(tool.shape)) {
        // The mark is set by the service from who calls, never from a tool's input.
        expect(key, tool.name).not.toMatch(/approv|created_by|agent_edited_at|note/i);
        expect(schema.description ?? "", `${tool.name}.${key}`).not.toMatch(forbidden);
        expect(JSON.stringify(schema._def) ?? "", `${tool.name}.${key}`).not.toMatch(forbidden);
      }
    }
    for (const text of [
      SERVER_INSTRUCTIONS,
      serverInstructions({ decisions: { gate: true, pipelineChange: true } }),
      TASK_INSTRUCTIONS,
    ]) {
      expect(text).not.toMatch(forbidden);
    }
  });
});

// ── the real adapter ─────────────────────────────────────────────────────────

/**
 * A `claude` on PATH that does what a worker does, without a model: it opens the run named in its
 * prompt through a host of this source and completes each agent step until the run waits for a
 * person or is done, then prints its session as stream-json. The worker's environment has no
 * `KODEL_*`, so the script is given the state places the test process uses.
 */
function drivingClaude(base: string, root: string, hang = false): string {
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  const script = join(base, "claude.ts");
  const local = join(import.meta.dir, "../../local/src/index.ts");
  const xdg = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  writeFileSync(
    script,
    [
      `process.env.XDG_STATE_HOME = ${JSON.stringify(xdg)};`,
      process.env.KODEL_STATE_DIR === undefined
        ? "delete process.env.KODEL_STATE_DIR;"
        : `process.env.KODEL_STATE_DIR = ${JSON.stringify(process.env.KODEL_STATE_DIR)};`,
      `const { LocalPipelineHost } = await import(${JSON.stringify(local)});`,
      "const argv = process.argv.slice(2);",
      "if (argv[0] === 'auth') { process.stdout.write(JSON.stringify({ loggedIn: true }) + '\\n'); process.exit(0); }",
      "const valueOf = (flag) => { const at = argv.indexOf(flag); return at < 0 ? undefined : argv[at + 1]; };",
      "const id = valueOf('--session-id') ?? valueOf('--resume') ?? 'none';",
      "const runId = /r_[0-9a-z]{9}_[0-9a-z]{4}/.exec(argv.join(' '))?.[0];",
      "process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, tools: [] }) + '\\n');",
      // A hanging worker keeps running until a test kills it.
      hang ? "setInterval(() => {}, 60_000); await new Promise(() => {});" : "",
      `const host = new LocalPipelineHost({ root: ${JSON.stringify(root)}, heartbeatMs: 0 });`,
      "const run = await host.open(runId);",
      "for (let i = 0; i < 20; i++) {",
      "  const next = await run.nextStep();",
      "  if (!('node' in next)) break;",
      "  await run.completeStep(next.node.slug, next.node.attempt, 'done by the script');",
      "}",
      "process.stdout.write(JSON.stringify({ type: 'result', session_id: id, num_turns: 1 }) + '\\n');",
      "",
    ].join("\n"),
  );
  const claude = join(bin, "claude");
  writeFileSync(
    claude,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
  );
  chmodSync(claude, 0o755);
  return bin;
}

/** The daemon over the real session adapter, the real launcher and a script standing for `claude`. */
async function realWorld(hang = false) {
  writeFileSync(join(storeRoot(), "config.yaml"), `worktree:\n  mode: auto\n${TASKS}${SERVE_ON}`);
  execFileSync("git", ["commit", "-qam", "serve on"], { cwd: dir, stdio: "ignore" });
  await seedTask("Add a flag");
  const base = mkdtempSync(join(tmpdir(), "kodel-serve-real-"));
  made.push(base);
  const bin = drivingClaude(base, dir, hang);
  const environment: Record<string, string | undefined> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: process.env.HOME,
    KODEL_STATE_DIR: stateDir,
  };
  const entry = join(import.meta.dir, "../../local/src/session-holder-entry.ts");
  const main = join(import.meta.dir, "../src/main.ts");
  const adapter = new PipesSessionAdapter({
    base: stateDir,
    root: dir,
    baseEnv: environment,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
  });
  // `claude auth status` is asked of the script, not of a claude on this machine.
  const exec: Exec = (file, args, options) =>
    execChild(file === "claude" ? join(bin, "claude") : file, args, options);
  const launcher = createSessionWorkerLauncher({
    adapter,
    self: { exec: process.execPath, args: [main] },
    root: dir,
    stateBase: stateDir,
    environment,
    rules: [],
    servedTools: TOOLS.map((t) => t.name),
    which: async () => join(bin, "claude"),
    exec,
    platform: process.platform,
    clock: Date.now,
    uuid: () => "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c",
    engines: async () => ({ ok: true, engines: { claude: { worker: "print" } } }),
  });
  const opened = await openTaskService({ storeRoot: storeRoot() });
  const h = host();
  const lines: string[] = [];
  const daemon = createServeDaemon({
    root: dir,
    storeRoot: storeRoot(),
    host: h,
    launcher: serveLauncherOf(launcher),
    tasks: serveTasksOf(opened.service),
    log: (line) => lines.push(line),
    version: "0.0.0-test",
  });
  return { adapter, daemon, h, lines };
}

describe("t44 the real session adapter", () => {
  real(
    "t44_serve_real_adapter_through_a_gate",
    async () => {
      const { adapter, daemon, h, lines } = await realWorld();
      const settle = async (name: string) => {
        for (let i = 0; i < 200; i++) {
          const found = (await adapter.list({ name }))[0];
          if (found !== undefined) {
            await adapter.wait(found.id, { timeoutMs: 30_000 });
            return found.id;
          }
          await wait(50);
        }
        throw new Error(`no record ${name}: ${lines.join("\n")}`);
      };
      expect(await daemon.cycle()).toMatchObject({ kind: "active" });
      const runId = (await h.runSummaries())[0]?.meta.runId ?? "";
      expect(runId).not.toBe("");
      await settle(`kw-${runId}`);
      const run = (await h.open(runId)) as LocalRun;
      expect(await run.inspect()).toMatchObject({ waiting: { node_slug: "approve" } });
      // The person approves (`kodel gate approved`); the next cycle resumes the worker after it.
      await run.decideHuman("approve", "approved");
      await run.waitForRest(5_000);
      expect(await daemon.cycle()).toMatchObject({ kind: "active" });
      const seq = (await run.journal()).findLast((r) => r.event === "gate_decided")?.seq;
      await settle(`kw-${runId}-d${seq}`);
      expect((await run.state()).status, lines.join("\n")).toBe("completed");
      // Once per decision: a later cycle resumes nothing more.
      expect(await daemon.cycle()).toMatchObject({ kind: "active" });
      expect((await adapter.list()).map((r) => r.name).sort()).toEqual([
        `kw-${runId}`,
        `kw-${runId}-d${seq}`,
      ]);
      const journal = await run.journal();
      expect(journal.some((r) => r.event === "worker_note")).toBe(false);
    },
    120_000,
  );

  real(
    "t44_serve_real_adapter_notes_a_killed_holder",
    async () => {
      const { adapter, daemon, h, lines } = await realWorld(true);
      expect(await daemon.cycle()).toMatchObject({ kind: "active" });
      const runId = (await h.runSummaries())[0]?.meta.runId ?? "";
      expect(runId).not.toBe("");
      let pids: { holder: number; child: number } | undefined;
      let id = "";
      for (let i = 0; i < 200 && pids === undefined; i++) {
        id = (await adapter.list({ name: `kw-${runId}` }))[0]?.id ?? "";
        const file = join(adapter.place.dir, id, "status.json");
        if (id !== "" && existsSync(file)) {
          const status = JSON.parse(readFileSync(file, "utf8"));
          if (status.state === "running" && status.child?.pid !== undefined) {
            pids = { holder: status.holder.pid, child: status.child.pid };
          }
        }
        if (pids === undefined) await wait(50);
      }
      if (pids === undefined) throw new Error(`no running worker: ${lines.join("\n")}`);
      const { holder, child } = pids;
      try {
        process.kill(holder, "SIGKILL");
        for (let i = 0; i < 100; i++) {
          if ((await adapter.status(id)).state === "lost") break;
          await wait(50);
        }
        // The cycle reads the records through `kodel agent ls --json`, as a person's daemon does.
        expect(await daemon.cycle()).toMatchObject({ kind: "active" });
        const run = (await h.open(runId)) as LocalRun;
        // T-44 as revised by T-47: while the process the holder started still runs, the worker is
        // alive for every rule. No note yet; one line with the command that stops it.
        expect(await adapter.status(id)).toMatchObject({ state: "lost", childAlive: true });
        expect((await run.journal()).filter((r) => r.event === "worker_note")).toEqual([]);
        expect(lines).toContain(
          `child_alive: run ${runId}: kw-${runId}: its process still runs without a holder; stop it: kodel agent stop ${id}`,
        );
        // The process is gone at last: a holder that is gone is noted, within one cycle.
        process.kill(-child, "SIGKILL");
        for (let i = 0; i < 100; i++) {
          if ((await adapter.status(id)).childAlive !== true) break;
          await wait(50);
        }
        expect(await daemon.cycle()).toMatchObject({ kind: "active" });
        const notes = (await run.journal()).filter((r) => r.event === "worker_note");
        expect(notes, lines.join("\n")).toHaveLength(1);
        expect(notes[0]).toMatchObject({ worker: `kw-${runId}`, session_id: id, reason: "lost" });
        expect(lines.some((l) => l.startsWith(`noted: run ${runId}`))).toBe(true);
      } finally {
        // The holder's child outlives the holder and is stopped here, by its pid: its group may have no leader.
        try {
          process.kill(child, "SIGKILL");
        } catch {
          // already gone
        }
      }
    },
    120_000,
  );
});

describe("t44 kodel serve --status with workers that stay alive at a wait (T-47)", () => {
  const LIMITS = "serve:\n  enabled: true\n  start:\n    - pipeline: one\n";

  /** Two runs with a worker in a terminal each: the first waits at its gate, the second has a step open. */
  async function twoRuns() {
    writeFileSync(join(storeRoot(), "config.yaml"), `worktree:\n  mode: auto\n${TASKS}${LIMITS}`);
    // The limits are the host's: one agent of the project at work, three runs with an agent.
    const home = await projectHome(dir, { KODEL_STATE_DIR: stateDir });
    const settings = await readProjectSettings(home);
    await writeProjectSettings(home, {
      ...settings,
      agents: { ...settings.agents, max: 1, max_runs: 3 },
    });
    const h = host();
    const launcher = new FakeLauncher();
    const started: string[] = [];
    for (const title of ["Waits at its gate", "Has a step open"]) {
      const key = await seedTask(title);
      const made = await h.start({
        pipeline: "one",
        task: title,
        restart: true,
        task_key: key,
        caller: { name: "kodel-tui", version: "0.0.0-test" },
      });
      await launcher.start({ runId: made.run.runId, workdir: dir, title });
      const status = launcher.statusMap.get(made.run.runId);
      if (status === undefined) throw new Error("no worker");
      launcher.statusMap.set(made.run.runId, { ...status, terminal: true });
      started.push(made.run.runId);
    }
    const [waiting, working] = started as [string, string];
    const run = (await h.open(waiting)) as LocalRun;
    await run.completeStep("write", 1);
    await run.waitForRest(10_000);
    return { h, launcher, waiting, working };
  }

  const status = async (
    h: LocalPipelineHost,
    launcher: FakeLauncher,
    now: number,
  ): Promise<string> => {
    let out = "";
    await printServeStatus({
      root: dir,
      dataDir: storeRoot(),
      host: h,
      launcher,
      place: servePlace({ base: stateDir, root: dir }),
      version: "0.0.0-test",
      now,
      out: (t) => {
        out += t;
      },
    });
    return out;
  };

  test("t44_status_names_working_and_alive", async () => {
    const { h, launcher } = await twoRuns();
    const before = [...snapshot(dir), ...snapshot(stateDir)];
    // The worker at its gate is alive and holds no worker place; both runs hold a run place.
    const out = await status(h, launcher, launcher.started + 60_000);
    expect(out).toContain(
      "limits:      working 1 (agents.max 1, the executor's max_agents 4), sessions started by hand 0, alive 2, runs with a worker 2 of 3",
    );
    expect(out).not.toContain("stalled:");
    // It reads and writes nothing, and acts on nothing.
    expect([...snapshot(dir), ...snapshot(stateDir)]).toEqual(before);
    expect(launcher.finished).toEqual([]);
    expect(launcher.resumes).toEqual([]);
    // The record a daemon writes names both, and `workers` stays what stands beside `max_workers`.
    const place = servePlace({ base: stateDir, root: dir });
    const record = await acquireServeRecord(place, { now: Date.now(), build: "test" });
    try {
      await record.writeCycle({
        state: "active",
        cycle_at: Date.now(),
        counts: { workers: 1, alive: 2, max_workers: 1, runs: 2, max_runs: 3 },
      });
      const stored = JSON.parse(readFileSync(place.file, "utf8")) as { counts: unknown };
      expect(stored.counts).toEqual({ workers: 1, alive: 2, max_workers: 1, runs: 2, max_runs: 3 });
    } finally {
      await record.release();
    }
  });

  test("t44_status_lists_stalled_workers", async () => {
    const { h, launcher, waiting, working } = await twoRuns();
    // Hours later neither printed anything nor called the engine. No daemon runs: the quiet time is
    // the worker's own. The one with a step open is stalled, and the line says what it holds; the
    // one that waits with the person is not.
    const later = launcher.started + 2 * 3_600_000;
    const out = await status(h, launcher, later);
    expect(out).toContain(
      `stalled:     kw-${working} (run ${working}): quiet for 7200 s; it holds a worker place and a run place; nothing stops it but you: kodel agent attach kw-${working}, or kodel agent stop kw-${working}`,
    );
    expect(out).not.toContain(`stalled:     kw-${waiting}`);
    expect(out).toContain(
      "limits:      working 1 (agents.max 1, the executor's max_agents 4), sessions started by hand 0, alive 2, runs with a worker 2 of 3",
    );
    // A daemon that started a moment ago has not watched it for that long: nothing is listed yet.
    const place = servePlace({ base: stateDir, root: dir });
    const record = await acquireServeRecord(place, { now: later - 5_000, build: "test" });
    try {
      await record.writeCycle({ state: "active", cycle_at: later });
      expect(await status(h, launcher, later)).not.toContain("stalled:");
    } finally {
      await record.release();
    }
    // Output puts it off.
    const printing = launcher.statusMap.get(working);
    if (printing === undefined) throw new Error("no worker");
    launcher.statusMap.set(working, { ...printing, lastOutputAt: later - 60_000 });
    expect(await status(h, launcher, later)).not.toContain("stalled:");
  });

  test("t44_status_offers_a_stalled_print_worker_its_log_not_attach", async () => {
    const { h, launcher, working } = await twoRuns();
    // A print worker has no terminal: `kodel agent attach` would refuse it, so the line names its log.
    const print = launcher.statusMap.get(working);
    if (print === undefined) throw new Error("no worker");
    const { terminal: _none, ...plainWorker } = print;
    launcher.statusMap.set(working, plainWorker);
    const out = await status(h, launcher, launcher.started + 2 * 3_600_000);
    expect(out).toContain(
      `stalled:     kw-${working} (run ${working}): quiet for 7200 s; it holds a worker place and a run place; nothing stops it but you: kodel agent logs kw-${working}, or kodel agent stop kw-${working}`,
    );
    expect(out).not.toContain("kodel agent attach");
  });
});
