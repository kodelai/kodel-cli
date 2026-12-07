/**
 * The node through its real wiring (TASK-JEGN): `runNode` with `openProjectRuntime` and the real serve
 * cycle (`createServeDaemon`) over real projects and runs, with a launcher without processes. Two
 * projects resumed and noted each once; a restart that finds a live worker and starts nothing; a cycle
 * that hung across a resume by the person's path and starts nothing when it wakes; a config change that
 * rebuilds a project's MCP tools (a spawned `kodel daemon run --mcp`); and `--demo`, which writes no
 * registry and no record. What needs a socket is skipped with its reason where none can be bound.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addProject,
  LocalPipelineHost,
  type LocalRun,
  nodePlace,
  servePlace,
} from "@kodel-ai/local";
import type { JournalRecord } from "@kodel-ai/pipeline-core";
import type { RegistryEntry } from "@kodel-ai/pipeline-core/node";
import { decisionOf } from "@kodel-ai/pipeline-core/serve";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runCli } from "../src/cli";
import { runNode } from "../src/daemon-command";
import type { NodeDaemon, ProjectRuntime } from "../src/node/daemon";
import { openProjectRuntime } from "../src/node/runtime";
import { createWorkerOptions } from "../src/tui/worker-start";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, type WebApi } from "../src/web/handler";
import { TokenStore } from "../src/web/tokens";
import type { WorkerStatus } from "../src/worker-launcher";
import { FakeLauncher } from "./fake-launcher";
import { daemonRunRefused } from "./web-source";

const GATED = [
  "name: gated",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: do it",
  "  - slug: review",
  "    kind: human",
  "    prompt: look at it",
  "  - slug: ship",
  "    kind: agent",
  "    prompt: ship it",
  "edges:",
  "  - { from: write, to: review }",
  "  - { from: review, to: ship }",
  "  - { from: review, to: write, when: rejected }",
  "",
].join("\n");

const SERVED = "worktree:\n  mode: off\nserve:\n  enabled: true\n";

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createNetServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the node's socket tests: ${loopback}`);
const daemonTest = test.skipIf(loopback !== undefined || daemonRunRefused !== undefined);

let stateDir: string;
const made: string[] = [];

beforeEach(() => {
  stateDir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-node-wiring-state-")));
  made.push(stateDir);
});
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A committed project with the gated pipeline, at its canonical path (as the registry keeps it). */
function makeProject(config: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kodel-node-wiring-")));
  made.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(root, ".kodel", "pipelines", "gated.yaml"), GATED);
  writeFileSync(join(root, ".kodel", "config.yaml"), config);
  writeFileSync(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  return root;
}

const hostOf = (root: string) => new LocalPipelineHost({ root, heartbeatMs: 0, environment: {} });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(
  what: string,
  done: () => boolean | Promise<boolean>,
  ms = 15_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return;
    await wait(20);
  }
  if (!(await done())) throw new Error(`not in time: ${what}`);
}

async function openRun(host: LocalPipelineHost, runId: string): Promise<LocalRun> {
  const run = (await host.open(runId)) as LocalRun | undefined;
  if (run === undefined) throw new Error(`no run ${runId}`);
  return run;
}

/** Starts a run as an agent of the project would and works it until it waits (or `steps` agent steps are done). */
async function startRun(host: LocalPipelineHost, title: string, steps = 10): Promise<string> {
  const started = await host.start({
    pipeline: "gated",
    task: title,
    restart: true,
    caller: { name: "test-agent", version: "0.0.0" },
  });
  const runId = started.run.runId;
  const run = await openRun(host, runId);
  for (let done = 0, i = 0; i < 20 && done < steps; i++) {
    const next = await run.nextStep();
    if ("node" in next) {
      await run.completeStep(next.node.slug, next.node.attempt, "done by the test agent");
      await run.waitForRest(10_000);
      done += 1;
      continue;
    }
    if ("running" in next) {
      await run.waitForRest(10_000);
      continue;
    }
    break;
  }
  return runId;
}

const journalOf = async (root: string, runId: string): Promise<JournalRecord[]> =>
  (await openRun(hostOf(root), runId)).journal();
const notesOf = async (root: string, runId: string) =>
  (await journalOf(root, runId)).filter((r) => r.event === "worker_note");

/** A worker record as the launcher would read it. */
function worker(runId: string, over: Partial<WorkerStatus>): WorkerStatus {
  return {
    id: `a_${runId.slice(2, 11)}_fake`,
    name: `kw-${runId}`,
    state: "exited",
    label: "exited (0)",
    started: Date.now(),
    sessionId: `session-${runId}`,
    resumed: [],
    resumes: 0,
    ...over,
  };
}

/** The run's worker exited at its gate (a print worker's turn ends there), then the person decided. */
async function decidedAfterExit(
  root: string,
  launcher: FakeLauncher,
  title: string,
): Promise<string> {
  const host = hostOf(root);
  const started = Date.now();
  const runId = await startRun(host, title);
  launcher.statusMap.set(
    runId,
    worker(runId, { state: "exited", exitCode: 0, started, since: Date.now() }),
  );
  const decided = await (await openRun(host, runId)).decideHuman("review", "approved");
  expect(decided.ok).toBe(true);
  return runId;
}

interface Wired {
  root: string;
  launcher: FakeLauncher;
  /** The host the node's runtime gets; a fresh one when absent. */
  host?: () => LocalPipelineHost;
}

/** The project's set of objects as `kodel daemon run` builds it, over the given launcher, with a page that answers nothing. */
function realOpen(projects: Map<string, Wired>) {
  return (entry: RegistryEntry, log: (line: string) => void): Promise<ProjectRuntime> => {
    const wired = projects.get(entry.id);
    if (wired === undefined) throw new Error(`no project ${entry.id} in this test`);
    return openProjectRuntime({
      entry,
      scope: {
        project: async () => ({
          root: wired.root,
          dataDir: join(wired.root, ".kodel"),
          via: "explicit" as const,
        }),
        host: async () => wired.host?.() ?? hostOf(wired.root),
        storagePlace: async () => {
          throw new Error("no storage place in this test");
        },
        openWorkerLauncher: async () => wired.launcher,
      },
      web: async () => ({
        api: {} as WebApi,
        work: { pending: () => false, wait: async () => undefined, stop: async () => undefined },
        redact: (text) => text,
      }),
      platform: process.platform,
      environment: {},
      base: stateDir,
      launcher: { exec: process.execPath, args: [] },
      version: "0.0.0-test",
      log,
      webs: new Map(),
    });
  };
}

/** `runNode` as `kodel daemon run` calls it, with a web server that binds no port. */
function startNode(projects: Map<string, Wired>, signal: AbortSignal) {
  let out = "";
  let err = "";
  let node: (() => NodeDaemon | undefined) | undefined;
  const exit = runNode({
    base: stateDir,
    build: "0.0.0-test",
    platform: process.platform as NodeJS.Platform,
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
    open: realOpen(projects),
    startWeb: async (current) => {
      node = current;
      return {
        url: "http://127.0.0.1:4317",
        retireProject: async () => undefined,
        projectChanged: () => undefined,
        close: async () => undefined,
      };
    },
    signal,
  });
  return {
    exit,
    out: () => out,
    err: () => err,
    projects: () => node?.()?.projects() ?? [],
  };
}

const statusReads = (launcher: FakeLauncher) =>
  launcher.calls.filter((c) => c === "statuses").length;

/** Lets `n` more cycles of the project pass (each reads the worker records at least once). */
async function moreCycles(launcher: FakeLauncher, n: number): Promise<void> {
  const from = statusReads(launcher);
  await until(`${n} more cycles`, () => statusReads(launcher) >= from + n);
}

describe("jegn the node through its real wiring", () => {
  test("jegn_node_resumes_and_notes_in_two_projects", async () => {
    const projects = new Map<string, Wired>();
    const runs = new Map<string, { resume: string; note: string }>();
    for (const id of ["etude", "my-app"]) {
      const root = makeProject(SERVED);
      const launcher = new FakeLauncher();
      projects.set(id, { root, launcher });
      // One run whose worker exited at its gate, decided since: a resume is due.
      const resume = await decidedAfterExit(root, launcher, `resume me in ${id}`);
      // One run whose print worker is gone while its step is open: a note is due.
      const note = await startRun(hostOf(root), `note me in ${id}`, 0);
      launcher.statusMap.set(
        note,
        worker(note, { state: "lost", label: "lost (holder gone)", since: Date.now() }),
      );
      runs.set(id, { resume, note });
      await addProject(stateDir, { root, id });
    }
    const controller = new AbortController();
    const node = startNode(projects, controller.signal);
    try {
      for (const [id, { launcher, root }] of projects) {
        const { resume, note } = runs.get(id) as { resume: string; note: string };
        await until(`${id}: the resume`, () => launcher.resumes.length > 0);
        await until(`${id}: the note`, async () => (await notesOf(root, note)).length > 0);
        expect(launcher.resumes.map((r) => r.runId)).toEqual([resume]);
      }
      // Several more cycles of each project: nothing is done twice.
      for (const { launcher } of projects.values()) await moreCycles(launcher, 5);
      expect(node.projects().map((p) => [p.id, p.state])).toEqual([
        ["etude", "active"],
        ["my-app", "active"],
      ]);
      for (const [id, { launcher, root }] of projects) {
        const { resume, note } = runs.get(id) as { resume: string; note: string };
        expect(
          launcher.resumes.map((r) => r.runId),
          id,
        ).toEqual([resume]);
        expect(launcher.starts, id).toEqual([]);
        const notes = await notesOf(root, note);
        expect(
          notes.map((n) => [n.worker, n.reason]),
          id,
        ).toEqual([[`kw-${note}`, "lost"]]);
        expect(await notesOf(root, resume), id).toEqual([]);
        expect(node.out()).toContain(`${id}: resumed: run ${resume} as kw-${resume}-d`);
        expect(node.out()).toContain(`${id}: noted: run ${note}: agent kw-${note} lost`);
      }
      // Each project's actions stay in it.
      const [a, b] = [...projects.values()] as [Wired, Wired];
      expect(a.launcher.resumes.every((r) => r.workdir === a.root)).toBe(true);
      expect(b.launcher.resumes.every((r) => r.workdir === b.root)).toBe(true);
    } finally {
      controller.abort();
    }
    expect(await node.exit).toBe(0);
    expect(node.err()).toBe("");
  }, 60_000);

  test("jegn_restart_finds_live_workers_and_starts_no_second_agent", async () => {
    const root = makeProject(SERVED);
    const launcher = new FakeLauncher();
    const host = hostOf(root);
    // The worker lives in a terminal of its own: it was at the gate, the person decided, and it goes on
    // by itself. A node that took it for gone would resume it beside itself, or note it.
    const started = Date.now();
    const runId = await startRun(host, "a live worker");
    launcher.statusMap.set(
      runId,
      worker(runId, { state: "running", label: "running", started, terminal: true }),
    );
    expect((await (await openRun(host, runId)).decideHuman("review", "approved")).ok).toBe(true);
    await addProject(stateDir, { root, id: "one" });
    const projects = new Map<string, Wired>([["one", { root, launcher }]]);
    for (const round of ["first", "after the restart"]) {
      const controller = new AbortController();
      const node = startNode(projects, controller.signal);
      try {
        await until(`${round}: active`, () => node.projects()[0]?.state === "active");
        await moreCycles(launcher, 5);
      } finally {
        controller.abort();
      }
      expect(await node.exit, round).toBe(0);
      expect(node.err(), round).toBe("");
      expect(node.out(), round).not.toContain("resumed:");
      expect(node.out(), round).not.toContain("noted:");
      // The node let its records go: the next one takes them as the first did.
      expect(existsSync(nodePlace({ base: stateDir }).file), round).toBe(false);
      expect(existsSync(servePlace({ base: stateDir, root }).file), round).toBe(false);
    }
    expect(launcher.starts).toEqual([]);
    expect(launcher.resumes).toEqual([]);
    expect(launcher.stopped).toEqual([]);
    expect(launcher.finished).toEqual([]);
    expect(launcher.statusMap.get(runId)?.state).toBe("running");
    expect(await notesOf(root, runId)).toEqual([]);
  }, 60_000);
});

/** A host whose first start lock waits for `release` before it is taken: a serve cycle hung in its action. */
class HungLockHost extends LocalPipelineHost {
  entered = false;
  release: () => void = () => undefined;
  private gate: Promise<void> | undefined = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  override async withWorkerStartLock<T>(fn: () => Promise<T>): Promise<T> {
    const gate = this.gate;
    if (gate !== undefined) {
      this.gate = undefined;
      this.entered = true;
      await gate;
    }
    return super.withWorkerStartLock(fn);
  }
}

describe("jegn a hung cycle through the real wiring", () => {
  test("jegn_hung_cycle_waking_after_a_tui_resume_starts_nothing_for_real", async () => {
    const root = makeProject(SERVED);
    const launcher = new FakeLauncher();
    const runId = await decidedAfterExit(root, launcher, "resumed by the person");
    const daemonHost = new HungLockHost({ root, heartbeatMs: 0, environment: {} });
    await addProject(stateDir, { root, id: "one" });
    const projects = new Map<string, Wired>([["one", { root, launcher, host: () => daemonHost }]]);
    const controller = new AbortController();
    const node = startNode(projects, controller.signal);
    try {
      // The cycle planned the resume and hangs on its way into the start lock.
      await until("the cycle hangs in its resume", () => daemonHost.entered);
      const reads = statusReads(launcher);
      await wait(200);
      // A hung cycle is never run a second time beside itself.
      expect(statusReads(launcher)).toBe(reads);
      expect(launcher.resumes).toEqual([]);
      // Meanwhile the person resumes the run in the TUI (`s`): the same lock, the records read again.
      const { decision } = decisionOf(await journalOf(root, runId));
      if (decision === undefined) throw new Error("no decision");
      const { resumeWorker } = createWorkerOptions({
        host: hostOf(root),
        tasks: { status: "error", message: "none" },
        launcher,
        dialog: false,
        root,
        version: "0.0.0-test",
      });
      if (resumeWorker === undefined) throw new Error("no resumeWorker");
      const resumed = await resumeWorker(runId, decision.seq, `session-${runId}`);
      expect(resumed.ok).toBe(true);
      expect(launcher.resumes).toHaveLength(1);
      // The cycle wakes: it reads the run and the records again under the lock and starts nothing.
      daemonHost.release();
      await until("the woken cycle says so", () =>
        node.out().includes(`one: resumed: run ${runId} was resumed already`),
      );
      await moreCycles(launcher, 5);
    } finally {
      daemonHost.release();
      controller.abort();
    }
    expect(await node.exit).toBe(0);
    expect(launcher.resumes).toHaveLength(1);
    expect(launcher.starts).toEqual([]);
    expect(launcher.statusMap.get(runId)?.resumed).toEqual([
      decisionOf(await journalOf(root, runId)).decision?.seq ?? -1,
    ]);
    expect(node.out()).not.toContain(`resumed: run ${runId} as`);
    expect(node.out()).not.toContain("failed:");
  }, 60_000);
});

/** The environment of a person's shell: a test run under kodel's own engine carries its mark. */
const withoutEngine = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("KODEL_")));

const connect = async (url: URL, token: string) => {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return { client, transport };
};

describe("jegn a config change through the node's MCP", () => {
  let child: ChildProcess | undefined;
  afterEach(() => {
    child?.kill("SIGKILL");
    child = undefined;
  });

  daemonTest(
    "jegn_config_change_rebuilds_one_project_tools",
    async () => {
      const config = (gate: boolean) =>
        `version: 1\nworktree:\n  mode: off\ndecisions:\n  agent:\n    gate: ${gate}\n`;
      const root = makeProject(config(true));
      await addProject(stateDir, { root, id: "proj" });
      // A registered project keeps its config and its runs in its folder under the state base.
      const folder = join(stateDir, "projects", "proj");
      const host = new LocalPipelineHost({
        root,
        storeRoot: folder,
        heartbeatMs: 0,
        environment: { KODEL_STATE_DIR: stateDir },
      });
      const runId = await startRun(host, "decided by the agent");
      const other = await startRun(host, "left for the person");
      const journalOf = async (_root: string, id: string): Promise<JournalRecord[]> =>
        (await openRun(host, id)).journal();
      const tokens = new TokenStore(join(stateDir, "web"));
      const { token } = await tokens.add({ name: "laptop", readOnly: false });
      const main = join(import.meta.dir, "..", "src", "main.ts");
      child = spawn("bun", [main, "daemon", "run", "--mcp", "--port", "0", "--host", "127.0.0.1"], {
        env: { ...withoutEngine(process.env), KODEL_STATE_DIR: stateDir },
        stdio: "pipe",
      });
      let out = "";
      child.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
      });
      child.stderr?.on("data", (d: Buffer) => {
        out += d.toString();
      });
      let base = "";
      await until(
        "the node's address",
        () => {
          const m = /MCP \(manager tools\): (\S+)\/v1\/projects\/<id>\/mcp/.exec(out);
          base = m?.[1] ?? "";
          return base !== "";
        },
        20_000,
      );
      const url = new URL(`${base}/v1/projects/proj/mcp`);
      // The project is built only at the node's first look: until then it has no endpoint.
      let old: Awaited<ReturnType<typeof connect>> | undefined;
      await until(
        "the project's endpoint",
        async () => {
          old = await connect(url, token).catch(() => undefined);
          return old !== undefined;
        },
        20_000,
      );
      if (old === undefined) throw new Error("no session");
      const sid = old.transport.sessionId ?? "";
      expect(sid).not.toBe("");
      const before = (await old.client.listTools()).tools.map((t) => t.name);
      expect(before).toContain("pipeline_decide_gate");
      // A decision made on that session is the agent's, and the journal says so.
      const decided = await old.client.callTool({
        name: "pipeline_decide_gate",
        arguments: {
          run_id: runId,
          node_slug: "review",
          attempt: 1,
          decision: "approved",
          instruction: "approve it",
          // What changed is not what this test is about.
          confirm_unverified: true,
        },
      });
      const text = (decided.content as { text?: string }[])[0]?.text ?? "";
      expect(text).not.toContain('"ok":false');
      const line = (await journalOf(root, runId)).findLast((r) => r.event === "gate_decided");
      expect(line?.decided_by).toBe("agent");

      // The person turns the agent's gate decisions off.
      writeFileSync(join(folder, "config.yaml"), config(false));
      const changedAt = Date.now();
      await until(
        "the project is built again",
        () => out.includes("proj: the config changed; the project is built again"),
        20_000,
      );
      // Within two cycles of the node (5 s each), with room for a slow machine.
      expect(Date.now() - changedAt).toBeLessThan(2 * 5_000 + 3_000);
      // The old session is gone: a new call on it is refused, and the client must connect again.
      let refused = 0;
      await until("the old session is refused", async () => {
        const answer = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "mcp-session-id": sid,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
        });
        refused = answer.status;
        return refused === 404;
      });
      expect(refused).toBe(404);
      await old.client.close().catch(() => undefined);
      // A new session is served by the new build: no decision tool, and nothing decided by it. While the project is
      // being built again its pages answer `unknown_project`: a client asks again until it is open.
      let opened: Awaited<ReturnType<typeof connect>> | undefined;
      await until(
        "the project's endpoint again",
        async () => {
          opened = await connect(url, token).catch(() => undefined);
          return opened !== undefined;
        },
        20_000,
      );
      if (opened === undefined) throw new Error("no new session");
      const fresh = opened;
      const after = (await fresh.client.listTools()).tools.map((t) => t.name);
      expect(after).not.toContain("pipeline_decide_gate");
      expect(after).toContain("manager_inbox");
      // An unknown tool is an error answer or a thrown protocol error, by the SDK's version.
      const late = await fresh.client
        .callTool({
          name: "pipeline_decide_gate",
          arguments: {
            run_id: other,
            node_slug: "review",
            attempt: 1,
            decision: "approved",
            instruction: "approve it",
            confirm_unverified: true,
          },
        })
        .then(
          (answer) => answer.isError === true,
          () => true,
        );
      expect(late).toBe(true);
      await fresh.client.close();
      expect((await journalOf(root, other)).some((r) => r.event === "gate_decided")).toBe(false);
    },
    90_000,
  );
});

describe("jegn the demo node", () => {
  test("jegn_demo_node_writes_nothing", async () => {
    const controller = new AbortController();
    let out = "";
    let err = "";
    const exit = runCli(["daemon", "run", "--demo", "--port", "0", "--host", "127.0.0.1"], {
      cwd: stateDir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      interactive: false,
      environment: { KODEL_STATE_DIR: stateDir, PATH: join(stateDir, "no-bin") },
      confirm: async () => true,
      select: async () => [],
      serveSignal: controller.signal,
    });
    try {
      if (loopback === undefined) {
        await until("the demo's address", () => /http:\/\/127\.0\.0\.1:\d+/.test(out));
        const address = /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0] ?? "";
        const devices = new DeviceStore(join(stateDir, "web"));
        const credential =
          (await devices.redeemPairing((await devices.createPairing()).code, "phone"))
            ?.credential ?? "";
        const answer = await fetch(`${address}/v1/projects`, {
          headers: { cookie: `${COOKIE}=${credential}` },
        });
        expect(answer.status).toBe(200);
        const body = (await answer.json()) as { projects: { id: string }[] };
        expect(body.projects.map((p) => p.id)).toEqual(["demo"]);
      } else {
        console.log(`skipped: the demo page's /v1/projects: ${loopback}`);
      }
    } finally {
      controller.abort();
    }
    const code = await exit;
    if (loopback === undefined) {
      expect(code).toBe(0);
      expect(err).toBe("");
    }
    // Sample runs only: no registry, no node record, no serve record, whatever became of the port.
    expect(existsSync(join(stateDir, "projects.yaml"))).toBe(false);
    expect(existsSync(join(stateDir, "daemon"))).toBe(false);
    expect(existsSync(join(stateDir, "serve"))).toBe(false);
  }, 30_000);
});
