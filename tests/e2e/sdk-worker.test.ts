/**
 * A background agent of `worker: sdk` on the built binary (TASK-FHXB): the real launcher, the real session adapter
 * and holder (`kodel session-holder`), the real claude adapter, and a fake `claude` that speaks stream-json and
 * drives the run through the real kodel server of its `--mcp-config` (`writeFakeClaudeStream`). The holder's watcher
 * is the built `kodel wait --json`; a person's decision is made through the host, as `kodel gate` makes it.
 *
 * Like the other e2e tests these build `packages/cli/dist/kodel.js` themselves. A holder binds a unix socket: where
 * none can be bound (a sandbox) they are skipped with the reason, before anything is built.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { webAgent } from "../../packages/cli/src/web/agent";
import { demoApi } from "../../packages/cli/src/web/command";
import { DeviceStore } from "../../packages/cli/src/web/devices";
import { createHandler, type WebApi } from "../../packages/cli/src/web/handler";
import { fixedSource } from "../../packages/cli/src/web/node-web";
import { serveLauncherOf, workerServedTools } from "../../packages/cli/src/worker-factory";
import type { WorkerLauncher } from "../../packages/cli/src/worker-launcher";
import {
  createSessionWorkerLauncher,
  execChild,
  findOnPath,
} from "../../packages/cli/src/worker-launcher-session";
import {
  createServeDaemon,
  LocalPipelineHost,
  type LocalRun,
  openTaskService,
  PipesSessionAdapter,
  serveTasksOf,
} from "../../packages/local/src";
import { shortDir, socketSkipReason } from "../../packages/local/test/helpers/socket-env";
import type { SessionListEntry } from "../../packages/pipeline-core/src";
import {
  writeFakeClaudeStream,
  writeFakeCodexServer,
  writeFakeOpencodeServer,
} from "../../packages/testkit/src";

const REPO = resolve(import.meta.dir, "..", "..");
const ARTIFACT = join(REPO, "packages", "cli", "dist", "kodel.js");
const hasNode = spawnSync("node", ["--version"]).status === 0;
const skip =
  socketSkipReason ??
  (hasNode ? undefined : "the built kodel runs on node, and node is not on PATH");
if (skip !== undefined) console.log(`sdk e2e skipped: ${skip}`);
const e2e = test.skipIf(skip !== undefined);

const DEMO = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write greeting.txt for {{task}}",
  "  - slug: approve",
  "    kind: human",
  "    prompt: Looks fine?",
  // An agent's step after the gate: the approval is told to the agent, which goes on to the end.
  "  - slug: finish",
  "    kind: agent",
  "    prompt: say it is done",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: finish }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

/** How long the holder has to tell the agent of a decision (AC-5), with room for a slow machine. */
const WAKE_MS = 10_000;

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
  if (skip !== undefined) return;
  const built = spawnSync("bun", ["run", "build"], { cwd: REPO, stdio: "pipe", encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
  if (!existsSync(ARTIFACT)) throw new Error(`the build left no ${ARTIFACT}`);
}, 180_000);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until<T>(
  what: string,
  check: () => Promise<T | undefined> | T | undefined,
  ms = 30_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`not reached in ${ms} ms: ${what}`);
    await sleep(100);
  }
}

/** A project, the fake claude (or codex, or opencode) first on PATH, the real adapter and launcher of `worker: sdk`. */
function world(config: string, engine: "claude" | "codex" | "opencode" = "claude") {
  const root = shortDir("kd-e2e-sdk-r-");
  const state = shortDir("kd-e2e-sdk-s-");
  made.push(root, state);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(root, ".kodel", "pipelines", "demo.yaml"), DEMO);
  writeFileSync(join(root, ".kodel", "config.yaml"), config);
  writeFileSync(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n.kodel/tasks\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  const bin = join(state, "bin");
  mkdirSync(bin, { recursive: true });
  // Every turn drives the run: `pipeline_next_step`, the step for real, until an answer is not a step.
  const fake = writeFakeClaudeStream({
    dir: bin,
    mcp: true,
    rest: { steps: [{ drive: true, do: "printf hello > greeting.txt" }] },
  });
  // codex: its first turn asks an approval (kodel declines it), then drives the run like every later turn.
  const codex = writeFakeCodexServer({
    dir: join(state, "codex-bin"),
    mcp: true,
    turns: [
      {
        steps: [
          { ask: "touch /etc/kodel-probe" },
          { drive: true, do: "printf hello > greeting.txt" },
        ],
      },
    ],
    rest: { steps: [{ drive: true, do: "printf hello > greeting.txt" }] },
  });
  // opencode: its first turn asks a permission (kodel rejects it), then drives the run like every later turn.
  const opencode = writeFakeOpencodeServer({
    dir: join(state, "opencode-bin"),
    mcp: true,
    turns: [
      {
        steps: [
          { ask: "touch /etc/kodel-probe" },
          { drive: true, do: "printf hello > greeting.txt" },
        ],
      },
    ],
    rest: { steps: [{ drive: true, do: "printf hello > greeting.txt" }] },
  });
  const environment: Record<string, string | undefined> = {
    // The three engines found on the node's machine are these fakes, whatever the machine of the test has installed:
    // the engine of the test first.
    PATH: [
      engine === "codex" ? codex.bin : engine === "opencode" ? opencode.bin : bin,
      bin,
      codex.bin,
      opencode.bin,
      process.env.PATH ?? "",
    ].join(":"),
    HOME: state,
    KODEL_STATE_DIR: state,
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  };
  const noTerminal = () => ({ ok: false as const, reason: "an sdk worker needs no terminal" });
  const adapter = new PipesSessionAdapter({
    base: state,
    root,
    baseEnv: environment,
    holder: { exec: "node", args: [ARTIFACT, "session-holder", "holder"] },
    intermediate: { exec: "node", args: [ARTIFACT, "session-holder"] },
    ptyProbe: noTerminal,
  });
  const launcher = createSessionWorkerLauncher({
    adapter,
    self: { exec: "node", args: [ARTIFACT] },
    root,
    stateBase: state,
    environment,
    rules: [],
    servedTools: () => workerServedTools(join(root, ".kodel")),
    which: (name) => findOnPath(name, environment),
    exec: execChild,
    platform: process.platform,
    clock: Date.now,
    uuid: () => randomUUID(),
    engines: async () => ({
      ok: true,
      engines: {
        claude: { worker: "sdk" as const },
        ...(engine === "codex" ? { codex: { worker: "sdk" as const } } : {}),
        ...(engine === "opencode"
          ? { opencode: { worker: "sdk" as const, model: "openai/gpt-5.4-mini" } }
          : {}),
      },
    }),
    ptyProbe: noTerminal,
  });
  const host = new LocalPipelineHost({
    root,
    integrityDir: state,
    heartbeatMs: 0,
    environment: {},
  });
  const stopAll = async () => {
    for (const row of await adapter.list().catch(() => [])) {
      if (row.status.state === "running" || row.status.childAlive) {
        await adapter.stop(row.id).catch(() => {});
      }
    }
  };
  return { root, state, fake, codex, opencode, adapter, launcher, host, stopAll };
}

/** The messages the holder sent the agent: the turns that name a decision. */
const wakes = (fake: ReturnType<typeof writeFakeClaudeStream>, runId: string) =>
  fake
    .events()
    .filter((e) => e.event === "turn" && String(e.text).startsWith(`Kodel run ${runId}: `))
    .map((e) => String(e.text));

const latestOf = async (adapter: PipesSessionAdapter, name: string) =>
  (await adapter.list({ name })).sort((a, b) => (a.id < b.id ? 1 : -1))[0];

/**
 * The worker's turn is over: a person decides after the agent told them what waits, not while its turn still goes
 * (a decision made before the agent's last call to kodel is one it has seen, and the holder rightly stays silent).
 */
const idle = (w: ReturnType<typeof world>, runId: string, turns: number) =>
  until("the agent's turn is over", async () => {
    const row = await latestOf(w.adapter, `kw-${runId}`);
    if (row === undefined) return undefined;
    const feed = await w.adapter.feed(row.id);
    const done = feed.filter((e) => e.type === "turn.completed").length;
    const last = feed.filter((e) => e.type === "session.status").at(-1);
    return done >= turns && last !== undefined && "status" in last && last.status === "idle"
      ? true
      : undefined;
  });

/** A run of the demo pipeline and its sdk worker, started the way `s` in the TUI starts one, at its gate. */
async function atGate(w: ReturnType<typeof world>, launcher: WorkerLauncher = w.launcher) {
  const run = (await w.host.start({ pipeline: "demo", task: "greet", restart: false }))
    .run as LocalRun;
  expect(await launcher.preflight({ dialog: false, taskLink: true, pipelines: 1 })).toMatchObject({
    ok: true,
  });
  await launcher.start({ runId: run.runId, workdir: w.root, title: "greet" });
  await until("the run waits at its gate", async () =>
    "waiting" in (await run.inspect()) ? true : undefined,
  );
  await idle(w, run.runId, 1);
  return run;
}

describe("fhxb a claude sdk worker on the built kodel", () => {
  e2e(
    "fhxb_sdk_gate_decision_wakes_the_session_once",
    async () => {
      const w = world("worktree:\n  mode: off\n");
      try {
        const run = await atGate(w);
        const name = `kw-${run.runId}`;
        // Alive at its gate, and told nothing yet.
        expect((await latestOf(w.adapter, name))?.status.state).toBe("running");
        expect(wakes(w.fake, run.runId)).toEqual([]);

        // A rejection with a reason: one message, and the reason comes from pipeline_next_step.
        const rejectedAt = Date.now();
        await run.decideHuman("approve", "rejected", "write hello world instead");
        await until(
          "the rejection is told",
          () => (wakes(w.fake, run.runId).length === 1 ? true : undefined),
          WAKE_MS,
        );
        expect(Date.now() - rejectedAt).toBeLessThan(WAKE_MS);
        expect(wakes(w.fake, run.runId)[0]).toBe(
          `Kodel run ${run.runId}: rejected at "approve". Call pipeline_next_step with run_id ${run.runId} and go on from its answer; never call pipeline_start.`,
        );
        await until("the run waits at its gate again", async () => {
          const step = await run.inspect();
          const attempt = (await run.state()).active.find((v) => v.node === "approve")?.attempt;
          return "waiting" in step && attempt === 2 ? true : undefined;
        });
        await idle(w, run.runId, 2);
        const answers = w.fake
          .events()
          .filter((e) => e.event === "kodel" && e.name === "pipeline_next_step")
          .map((e) => JSON.stringify(e.answer));
        expect(answers.some((a) => a.includes("write hello world instead"))).toBe(true);

        // The approval: one more message, and never two for one decision.
        await run.decideHuman("approve", "approved");
        await until(
          "the approval is told",
          () => (wakes(w.fake, run.runId).length === 2 ? true : undefined),
          WAKE_MS,
        );
        await sleep(3_000);
        const told = wakes(w.fake, run.runId);
        expect(told).toHaveLength(2);
        expect(told[1]).toContain(`Kodel run ${run.runId}: approved at "approve".`);
        // One conversation, one engine process: nobody started a second agent.
        expect(w.fake.starts()).toHaveLength(1);
        // The agent never ran `kodel wait`: its holder watched the run for it.
        const calls = JSON.stringify(w.fake.events().filter((e) => e.event === "kodel"));
        expect(calls).not.toContain("kodel wait");
      } finally {
        await w.stopAll();
      }
    },
    120_000,
  );

  e2e(
    "fhxb_chat_leaves_no_decision_in_the_journal",
    async () => {
      const w = world("worktree:\n  mode: off\n");
      try {
        const run = await atGate(w);
        // The web UI as `kodel web` serves it, with the chat on the real launcher and adapter.
        const api: WebApi = {
          ...(await demoApi(Date.now())),
          source: "project",
          ...webAgent({
            statuses: (ids) => w.launcher.statuses(ids),
            adapter: w.adapter,
            redact: (text) => text,
          }),
        };
        const devices = new DeviceStore(join(w.state, "web"));
        const audit: string[] = [];
        const web = createHandler({
          source: fixedSource([{ id: "demo", api, redact: (text) => text, inbox: async () => [] }]),
          devices,
          assets: { html: "", js: "", css: "" },
          secureCookie: false,
          audit: (line) => audit.push(line),
        });
        const headers = {
          host: "127.0.0.1:4317",
          origin: "http://127.0.0.1:4317",
          "content-type": "application/json",
        };
        const { code } = await devices.createPairing();
        const paired = await web.handle({
          method: "POST",
          path: "/v1/pair",
          query: new URLSearchParams(),
          headers,
          body: JSON.stringify({ code, name: "phone" }),
          ip: "127.0.0.1",
        });
        const cookie = (paired.headers["set-cookie"] ?? "").split(";")[0] ?? "";
        const post = (what: string, body: unknown) =>
          web.handle({
            method: "POST",
            path: `/v1/projects/demo/runs/${run.runId}/agent/${what}`,
            query: new URLSearchParams(),
            headers: { ...headers, cookie },
            body: JSON.stringify(body),
            ip: "127.0.0.1",
          });

        // A person writes "approve" to the agent at its gate, then interrupts it: text for the agent, no decision.
        expect(String((await post("send", { text: "approve" })).body)).toBe('{"ok":true}');
        await idle(w, run.runId, 2);
        expect(String((await post("interrupt", {})).body)).toBe('{"ok":true}');
        await sleep(1_000);

        const decisions = [
          "gate_decided",
          "run_resumed",
          "pipeline_accepted",
          "manual_edit",
          "report_accepted",
        ];
        const journal = await run.journal();
        expect(journal.filter((r) => decisions.includes(r.event)).map((r) => r.event)).toEqual([]);
        expect(journal.some((r) => r.agent_decided !== undefined)).toBe(false);
        // The run still waits for the person at its gate, and the holder told the agent of no decision.
        expect("waiting" in (await run.inspect())).toBe(true);
        expect(wakes(w.fake, run.runId)).toEqual([]);
        expect(audit.filter((l) => l.startsWith("device "))).toEqual([
          expect.stringMatching(/ sent a message to the agent of r_\S+ \(7 characters\)$/),
          expect.stringMatching(/ interrupted the agent of r_\S+$/),
        ]);
      } finally {
        await w.stopAll();
      }
    },
    120_000,
  );

  e2e(
    "fhxb_sdk_session_ends_when_the_run_is_over",
    async () => {
      const w = world("worktree:\n  mode: off\n");
      try {
        const run = await atGate(w);
        await run.decideHuman("approve", "approved");
        const name = `kw-${run.runId}`;
        const ended = await until("the session ends", async () => {
          const row = await latestOf(w.adapter, name);
          return row !== undefined && row.status.state !== "running" ? row : undefined;
        });
        expect((await run.state()).status).toBe("completed");
        expect(ended.status).toMatchObject({ state: "exited", exitCode: 0 });
        expect(ended.mode).toBe("sdk");
      } finally {
        await w.stopAll();
      }
    },
    120_000,
  );

  e2e(
    "fhxb_e2e_claude_sdk_run_through_a_gate",
    async () => {
      const w = world("worktree:\n  mode: off\n");
      try {
        const run = await atGate(w);
        const name = `kw-${run.runId}`;
        const live = (await latestOf(w.adapter, name)) as SessionListEntry;
        expect(live).toMatchObject({ mode: "sdk", agent: { engine: "claude" } });
        // The session's feed and tail say what it does, and its record holds no prompt.
        // The holder writes the tail at most every second: it may come a moment after the turn's end.
        const tail = await until("the tail is written", async () => {
          const text = (await w.adapter.tail(live.id)).text;
          return text === "" ? undefined : text;
        });
        expect(tail).not.toBe("");
        const dir = join(w.adapter.place.dir, live.id);
        for (const file of ["session.json", "status.json", "events.jsonl", "tail.txt"]) {
          const text = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
          expect(text, file).not.toContain("exists for the task");
          expect(text, file).not.toContain("--json");
        }
        await run.decideHuman("approve", "approved");
        await until("the run is done", async () =>
          (await run.state()).status === "completed" ? true : undefined,
        );
        const ended = await until("the session ends", async () => {
          const row = await latestOf(w.adapter, name);
          return row?.status.state === "exited" ? row : undefined;
        });
        expect(ended.status.exitCode).toBe(0);
        expect(readFileSync(join(w.root, "greeting.txt"), "utf8")).toBe("hello");
        // One conversation from the start to the end, with the id the launcher chose.
        expect(w.fake.starts().map((s) => s.session)).toEqual([live.agent?.session]);
        expect(w.fake.starts()[0]).toMatchObject({ resumed: false, permissionMode: "dontAsk" });
        expect((await w.adapter.list()).map((r) => r.name)).toEqual([name]);
      } finally {
        await w.stopAll();
      }
    },
    120_000,
  );

  e2e(
    "fhxb_e2e_serve_leaves_a_live_sdk_worker_to_its_holder",
    async () => {
      const w = world(
        [
          // `kodel serve` starts tasks only in worktrees (the default mode, auto)
          "engines:",
          "  claude:",
          "    worker: sdk",
          "serve:",
          "  enabled: true",
          "  start:",
          "    - pipeline: demo",
          "",
        ].join("\n"),
      );
      try {
        const opened = await openTaskService({ storeRoot: join(w.root, ".kodel") });
        const created = await opened.service.create({ title: "Greet" });
        if (!created.ok) throw new Error("no task");
        const lines: string[] = [];
        const daemon = createServeDaemon({
          root: w.root,
          storeRoot: join(w.root, ".kodel"),
          host: w.host,
          launcher: serveLauncherOf(w.launcher),
          tasks: serveTasksOf(opened.service),
          log: (line) => lines.push(line),
          version: "0.0.0-test",
        });
        expect(await daemon.cycle()).toMatchObject({ kind: "active" });
        const runId = await until("the daemon starts a run", async () => {
          const first = (await w.host.runSummaries())[0]?.meta.runId;
          return first === undefined || first === "" ? undefined : first;
        });
        const run = (await w.host.open(runId)) as LocalRun;
        await until("the run waits at its gate", async () =>
          "waiting" in (await run.inspect()) ? true : undefined,
        );
        // At its gate the live worker holds no worker place, and the daemon starts or resumes nothing.
        const atWait = await daemon.plan();
        if (atWait.config !== "ok") throw new Error(atWait.reason);
        expect(atWait.plan.counts).toMatchObject({ workers: 0, alive: 1 });
        expect(atWait.plan.stalled).toEqual([]);
        expect(await daemon.cycle()).toMatchObject({ kind: "active" });

        // The person decides: the holder tells the agent, and the daemon continues nothing beside it.
        await run.decideHuman("approve", "approved");
        expect(await daemon.cycle()).toMatchObject({ kind: "active" });
        await until(
          "the approval is told",
          () => (wakes(w.fake, runId).length === 1 ? true : undefined),
          WAKE_MS,
        );
        await until("the run is done", async () =>
          (await run.state()).status === "completed" ? true : undefined,
        );
        await until("the session ends", async () => {
          const row = await latestOf(w.adapter, `kw-${runId}`);
          return row?.status.state === "exited" ? true : undefined;
        });
        expect(await daemon.cycle()).toMatchObject({ kind: "active" });
        // Exactly one continuation, the holder's message: no record of a resume, no second engine process.
        expect((await w.adapter.list()).map((r) => r.name)).toEqual([`kw-${runId}`]);
        expect(w.fake.starts()).toHaveLength(1);
        expect(wakes(w.fake, runId)).toHaveLength(1);
        expect((await run.journal()).some((r) => r.event === "worker_note")).toBe(false);
      } finally {
        await w.stopAll();
      }
    },
    180_000,
  );

  e2e(
    "fhxb_e2e_codex_sdk_run_through_a_gate",
    async () => {
      const w = world("worktree:\n  mode: off\n", "codex");
      try {
        const run = (await w.host.start({ pipeline: "demo", task: "greet", restart: false }))
          .run as LocalRun;
        const preflight = await w.launcher.preflight({
          dialog: false,
          taskLink: true,
          pipelines: 1,
          engine: "codex",
        });
        expect(preflight).toEqual({ ok: true, engines: ["claude", "codex", "opencode"] });
        await w.launcher.start({
          runId: run.runId,
          workdir: w.root,
          title: "greet",
          engine: "codex",
        });
        await until("the run waits at its gate", async () =>
          "waiting" in (await run.inspect()) ? true : undefined,
        );
        await idle(w, run.runId, 1);
        const name = `kw-${run.runId}`;
        const live = (await latestOf(w.adapter, name)) as SessionListEntry;
        // codex named its thread; the holder wrote it into the record once.
        expect(live).toMatchObject({ mode: "sdk", agent: { engine: "codex", source: "observed" } });
        const thread = live.agent?.session;
        expect(thread).toMatch(/^[0-9a-f-]{36}$/);
        // The approval codex asked was declined, at once, and shown as the holder's refusal.
        const answers = w.codex.events().filter((e) => e.event === "answer");
        expect(answers.map((e) => (e.answer as { result?: unknown }).result)).toEqual([
          { decision: "decline" },
        ]);
        const feed = await w.adapter.feed(live.id);
        expect(feed.filter((e) => e.type === "permission.denied")).toEqual([
          expect.objectContaining({
            name: "shell",
            by: "holder",
            detail: "touch /etc/kodel-probe",
          }),
        ]);
        // kodel's server of the agent: the holder's HTTP endpoint, the token in the environment, approved tools
        // (TASK-M4CA); the server itself is the holder's child, never the engine's.
        const start = w.codex.starts()[0] as { overrides: string[]; engine: string };
        expect(start.engine).toBe("1");
        const kodel = start.overrides.find((o) => o.startsWith("mcp_servers.kodel=")) ?? "";
        expect(kodel).toMatch(/^mcp_servers\.kodel=\{url="http:\/\/127\.0\.0\.1:\d+\/mcp"/);
        expect(kodel).toContain('bearer_token_env_var="KODEL_MCP_TOKEN"');
        expect(kodel).toContain('default_tools_approval_mode="approve"');
        expect(kodel).not.toContain("--role");

        // The person approves: the holder tells the agent, which drives the run to its end.
        await run.decideHuman("approve", "approved");
        await until("the run is done", async () =>
          (await run.state()).status === "completed" ? true : undefined,
        );
        const ended = await until("the session ends", async () => {
          const row = await latestOf(w.adapter, name);
          return row?.status.state === "exited" ? row : undefined;
        });
        expect(ended.status.exitCode).toBe(0);
        expect(readFileSync(join(w.root, "greeting.txt"), "utf8")).toBe("hello");
        // One app-server, one thread, from the start to the end; the wake was a turn of the same thread.
        expect(w.codex.starts()).toHaveLength(1);
        expect(
          w.codex
            .events()
            .filter((e) => e.event === "thread")
            .map((e) => e.method),
        ).toEqual(["thread/start"]);
        const turns = w.codex
          .events()
          .filter((e) => e.event === "turn")
          .map((e) => String(e.text));
        expect(turns).toHaveLength(2);
        expect(turns[1]).toBe(
          `Kodel run ${run.runId}: approved at "approve". Call pipeline_next_step with run_id ${run.runId} and go on from its answer; never call pipeline_start.`,
        );
        expect((await w.adapter.list()).map((r) => r.name)).toEqual([name]);
      } finally {
        await w.stopAll();
      }
    },
    120_000,
  );
  e2e(
    "fhxb_e2e_opencode_sdk_run_through_a_gate",
    async () => {
      const w = world("worktree:\n  mode: off\n", "opencode");
      try {
        const run = (await w.host.start({ pipeline: "demo", task: "greet", restart: false }))
          .run as LocalRun;
        const preflight = await w.launcher.preflight({
          dialog: false,
          taskLink: true,
          pipelines: 1,
          engine: "opencode",
        });
        expect(preflight).toEqual({ ok: true, engines: ["claude", "codex", "opencode"] });
        await w.launcher.start({
          runId: run.runId,
          workdir: w.root,
          title: "greet",
          engine: "opencode",
        });
        await until("the run waits at its gate", async () =>
          "waiting" in (await run.inspect()) ? true : undefined,
        );
        await idle(w, run.runId, 1);
        const name = `kw-${run.runId}`;
        const live = (await latestOf(w.adapter, name)) as SessionListEntry;
        // kodel chose the session's id, and opencode's session was made with it.
        expect(live).toMatchObject({
          mode: "sdk",
          agent: { engine: "opencode", source: "chosen" },
        });
        const session = live.agent?.session;
        expect(session).toMatch(/^ses_[0-9a-f]{32}$/);
        const made = w.opencode
          .requests()
          .find((r) => r.method === "POST" && r.path === "/api/session");
        expect(made?.body).toMatchObject({
          id: session,
          model: { providerID: "openai", id: "gpt-5.4-mini" },
        });
        // The permission opencode asked was rejected, at once, and shown as the holder's refusal.
        const answers = w.opencode.events().filter((e) => e.event === "answer");
        expect(answers.map((e) => (e.answer as { decision?: unknown }).decision)).toEqual([
          "reject",
        ]);
        const feed = await w.adapter.feed(live.id);
        expect(feed.filter((e) => e.type === "permission.denied")).toEqual([
          expect.objectContaining({
            name: "shell",
            by: "holder",
            detail: "touch /etc/kodel-probe",
          }),
        ]);
        // kodel's server of the agent: the one MCP server, a worker by its argv.
        const start = w.opencode.starts()[0] as {
          engine: string;
          config: {
            mcp: {
              servers: Record<
                string,
                { type: string; url: string; headers: Record<string, string> }
              >;
            };
          };
        };
        expect(start.engine).toBe("1");
        expect(Object.keys(start.config.mcp.servers)).toEqual(["kodel"]);
        // The holder's HTTP endpoint, the token by opencode's own {env:…} (TASK-M4CA).
        expect(start.config.mcp.servers.kodel?.type).toBe("remote");
        expect(start.config.mcp.servers.kodel?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
        expect(start.config.mcp.servers.kodel?.headers.Authorization).toBe(
          "Bearer {env:KODEL_MCP_TOKEN}",
        );

        // The person approves: the holder tells the agent, which drives the run to its end.
        await run.decideHuman("approve", "approved");
        await until("the run is done", async () =>
          (await run.state()).status === "completed" ? true : undefined,
        );
        const ended = await until("the session ends", async () => {
          const row = await latestOf(w.adapter, name);
          return row?.status.state === "exited" ? row : undefined;
        });
        expect(ended.status.exitCode).toBe(0);
        expect(readFileSync(join(w.root, "greeting.txt"), "utf8")).toBe("hello");
        // One server, one session, from the start to the end; the wake was a turn of the same session.
        expect(w.opencode.starts()).toHaveLength(1);
        const turns = w.opencode
          .events()
          .filter((e) => e.event === "turn")
          .map((e) => String(e.text));
        expect(turns).toHaveLength(2);
        expect(turns[1]).toBe(
          `Kodel run ${run.runId}: approved at "approve". Call pipeline_next_step with run_id ${run.runId} and go on from its answer; never call pipeline_start.`,
        );
        expect((await w.adapter.list()).map((r) => r.name)).toEqual([name]);
      } finally {
        await w.stopAll();
      }
    },
    120_000,
  );
});
