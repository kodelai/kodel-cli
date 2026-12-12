/**
 * The launcher and `worker: sdk` (TASK-FHXB, STEP-7): what it hands the holder (the mode, the prompt over the input,
 * the watcher), how the serve rule and the TUI read a worker that stays alive at a wait without a terminal, which
 * mode a resume takes, and the worker's own kodel server (no decision tools, no wait command). Over the scripted
 * session adapter and the real server from source; no socket and no engine.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UnattendedEngines } from "@kodel-ai/local";

/** The settings of one profile as a start nobody watches gets them. */
type WorkerSettings = Extract<UnattendedEngines, { ok: true }>["engines"][string];

import {
  SessionError,
  type SessionListEntry,
  type SessionSpec,
  validateSpec,
} from "@kodel-ai/pipeline-core";
import { decisionTools } from "@kodel-ai/pipeline-core/mcp";
import {
  decisionOf,
  planServe,
  resumeVerdict,
  type ServeInput,
  type ServeRunView,
  servePlaces,
} from "@kodel-ai/pipeline-core/serve";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import { type AgentProfile, agentProfile } from "../src/agent-profiles";
import { type Exec, WORKER_WATCH_TIMEOUT_S } from "../src/claude-worker";
import type { Session } from "../src/tui/session";
import { resumeOffer } from "../src/tui/worker-resume";
import { serveLauncherOf, serveWorkerOf } from "../src/worker-factory";
import { WORKER_TERMINAL_TIMEOUT_MS, type WorkerDecision } from "../src/worker-launcher";
import {
  createSessionWorkerLauncher,
  type SessionLauncherDeps,
  workerStatusOf,
} from "../src/worker-launcher-session";

const UUID = "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c";
const RUN = "r_0mw53d7fj_o2lc";
const WORKTREE = "/proj/.kodel/worktrees/x";
const MAIN = join(import.meta.dir, "../src/main.ts");
const DECISION: WorkerDecision = {
  seq: 17,
  ts: 5_000,
  kind: "gate",
  node: "plan-approval",
  outcome: "approved",
};

/** The scripted adapter with the real one's rule for names: a name is taken once. */
class NamedAdapter extends ScriptedSessionAdapter {
  private readonly taken = new Set<string>();
  override async start(spec: SessionSpec) {
    const name = spec.name?.toLowerCase();
    if (name !== undefined) {
      if (this.taken.has(name)) throw new SessionError("NAME_TAKEN", `the name ${name} is taken`);
      this.taken.add(name);
    }
    return super.start(spec);
  }
}

/** `kodel agent ls --json` over the fake's sessions, as the real command prints them. */
const fakeExec =
  (adapter: ScriptedSessionAdapter): Exec =>
  async (file, args) => {
    if (file === "claude") {
      return { stdout: `{"loggedIn":true}\n`, stderr: "", code: 0 };
    }
    if (args.includes("ls")) {
      const rows: SessionListEntry[] = [...adapter.sessions.values()].map((s) => ({
        id: s.id,
        ...(s.name === undefined ? {} : { name: s.name }),
        command: (s.spec.argv ?? []).join(" "),
        status: { ...s.status },
        mode: s.spec.mode ?? "pipes",
        ...(s.spec.agent === undefined ? {} : { agent: { ...s.spec.agent, source: "chosen" } }),
      }));
      return { stdout: JSON.stringify(rows), stderr: "", code: 0 };
    }
    return { stdout: "", stderr: `unknown ${args.join(" ")}`, code: 2 };
  };

const enginesOf = (claude: WorkerSettings) => async (): Promise<UnattendedEngines> => ({
  ok: true,
  engines: { claude },
});

const deps = (
  adapter: ScriptedSessionAdapter,
  worker: WorkerSettings = { worker: "sdk" },
  over: Partial<SessionLauncherDeps> = {},
): SessionLauncherDeps => ({
  adapter,
  self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
  root: "/proj",
  stateBase: "/home/u/.kodel",
  environment: {
    PATH: "/usr/bin:/bin",
    HOME: "/home/u",
    KODEL_STATE_DIR: "/home/u/state",
    KODEL_ENGINE: "1",
    CLAUDECODE: "1",
  },
  rules: [],
  servedTools: ["pipeline_next_step", "pipeline_complete_step"],
  which: async (name) => (name === "claude" ? "/usr/bin/claude" : undefined),
  exec: fakeExec(adapter),
  platform: "darwin",
  clock: () => 1_000,
  uuid: () => UUID,
  engines: enginesOf(worker),
  // Where a terminal can run, unless a test says not: the sdk mode never asks.
  ptyProbe: () => ({ ok: true }),
  ...over,
});

const input = { runId: RUN, workdir: WORKTREE, sessionId: UUID, decision: DECISION };

describe("fhxb the launcher starts an sdk worker", () => {
  test("fhxb_watcher_does_not_outlive_its_holder_for_long", async () => {
    // The launcher's part: the holder gets the watcher with a limit of ten minutes, the kodel and the state base
    // of the start, and nothing of it reaches the argv or the record.
    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(
      deps(
        adapter,
        { worker: "sdk", permissions: "auto", model: "opus" },
        {
          // No terminal module: an sdk worker does not need one.
          ptyProbe: () => ({ ok: false, reason: "no terminal here" }),
        },
      ),
    );
    expect(await launcher.preflight({ dialog: false, taskLink: true, pipelines: 1 })).toEqual({
      ok: true,
    });
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" });
    const spec = adapter.specs[0] as SessionSpec;
    expect(validateSpec(spec)).toBeUndefined();
    expect(spec.mode).toBe("sdk");
    expect(spec.timeoutMs).toBe(WORKER_TERMINAL_TIMEOUT_MS);
    expect(WORKER_WATCH_TIMEOUT_S).toBe(600);
    expect(spec.sdk?.wake).toEqual({
      argv: [
        "/usr/local/bin/node",
        "/opt/kodel/dist/kodel.js",
        "--root",
        "/proj",
        "wait",
        RUN,
        "--json",
        "--timeout",
        "600",
      ],
      env: { PATH: "/usr/bin:/bin", HOME: "/home/u", KODEL_STATE_DIR: "/home/u/state" },
    });
    expect(spec.sdk).toMatchObject({
      engine: "claude",
      permissions: "auto",
      model: "opus",
      session: UUID,
    });
    expect(spec.sdk?.prompt).toContain(`Kodel run ${RUN} exists`);
    expect(spec.agent).toEqual({ engine: "claude", session: UUID });
    // The argv carries neither the prompt nor the watcher; the agent's environment has no `KODEL_*`.
    const argv = spec.argv ?? [];
    expect(argv.join(" ")).not.toContain("Kodel run");
    expect(argv.join(" ")).not.toContain(`wait ${RUN}`);
    expect(argv).not.toContain("--json");
    expect(argv).toContain("--input-format");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(argv[argv.indexOf("--model") + 1]).toBe("opus");
    expect(Object.keys(spec.env ?? {}).filter((k) => k.startsWith("KODEL_"))).toEqual([]);
    expect(Object.keys(spec.env ?? {})).not.toContain("CLAUDECODE");
  });

  test("fhxb_sdk_worker_has_no_decision_tools_and_no_wait_hint", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "kodel-sdk-server-")));
    const state = realpathSync(mkdtempSync(join(tmpdir(), "kodel-sdk-server-state-")));
    made.push(root, state);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(
      join(root, ".kodel", "pipelines", "demo.yaml"),
      [
        "name: demo",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write it",
        "  - slug: approve",
        "    kind: human",
        "    prompt: fine?",
        "edges:",
        "  - { from: write, to: approve }",
        "  - { from: approve, to: write, when: rejected }",
        "",
      ].join("\n"),
    );
    // A project that lets agents decide gates: a worker's server decides nothing all the same.
    writeFileSync(
      join(root, ".kodel", "config.yaml"),
      "worktree:\n  mode: off\ndecisions:\n  agent:\n    gate: true\n",
    );

    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(
      deps(
        adapter,
        { worker: "sdk" },
        {
          self: { exec: process.execPath, args: [MAIN] },
          root,
          environment: { PATH: process.env.PATH ?? "", HOME: state, KODEL_STATE_DIR: state },
        },
      ),
    );
    await launcher.start({ runId: RUN, workdir: root, title: "t" });
    const argv = adapter.specs[0]?.argv ?? [];
    const config = JSON.parse(argv[argv.indexOf("--mcp-config") + 1] as string) as {
      mcpServers: { kodel: { command: string; args: string[]; env?: Record<string, string> } };
    };
    const server = config.mcpServers.kodel;
    expect(server.args.slice(-8)).toEqual([
      "mcp",
      "--role",
      "worker",
      "--no-decisions",
      "--no-wait-hint",
      "--decide-in-window",
      "--run",
      RUN,
    ]);
    // The worker may not run `kodel wait` itself: its holder watches the run for it.
    const denied = argv[argv.indexOf("--disallowedTools") + 1] ?? "";
    expect(denied).toMatch(/Bash\([^)]*wait/);

    const client = new Client({ name: "fhxb-sdk-worker", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        cwd: root,
        // The engine's mark, as the holder sets it for everything the agent starts.
        env: { PATH: process.env.PATH ?? "", HOME: state, KODEL_ENGINE: "1", ...server.env },
        stderr: "pipe",
      }),
    );
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("pipeline_next_step");
      const deciding = decisionTools(
        { gate: true, pipelineChange: true },
        {} as Parameters<typeof decisionTools>[1],
      ).map((t) => t.name);
      expect(deciding.length).toBeGreaterThan(0);
      for (const name of deciding) expect(names).not.toContain(name);
      const call = async (name: string, args: Record<string, unknown>) =>
        (
          (await client.callTool({ name, arguments: args })) as { content: { text?: string }[] }
        ).content
          .map((c) => c.text ?? "")
          .join("");
      const started = JSON.parse(
        await call("pipeline_start", { pipeline: "demo", task: "t", title: "t" }),
      ) as { run_id: string };
      await call("pipeline_next_step", { run_id: started.run_id });
      await call("pipeline_complete_step", {
        run_id: started.run_id,
        node_slug: "write",
        attempt: 1,
      });
      const waiting = await call("pipeline_next_step", { run_id: started.run_id });
      expect(waiting).toContain('"waiting"');
      expect(waiting).not.toContain("kodel wait");
      expect(waiting).not.toContain(" wait ");
      // Its person decides in the window: the agent points at the gate's buttons, never at the command.
      const said = (JSON.parse(waiting) as { waiting: { tell_the_person: string } }).waiting
        .tell_the_person;
      expect(said).toContain("Send back or Approve on the gate in the window");
      expect(said).not.toContain("the command in `how_to_decide`");
    } finally {
      await client.close();
    }
  }, 60_000);
});

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("fhxb which mode a resume takes", () => {
  test("fhxb_mode_change_applies_only_at_the_next_resume", async () => {
    // The config says terminal while an sdk session lives: it is not touched, and no second agent starts.
    const adapter = new NamedAdapter();
    await createSessionWorkerLauncher(deps(adapter)).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    const changed = createSessionWorkerLauncher(deps(adapter, { worker: "terminal" }));
    await expect(changed.resume(input)).rejects.toMatchObject({ code: "NAME_TAKEN" });
    expect(adapter.starts).toBe(1);
    expect(adapter.only().status.state).toBe("running");
    // After its end, the next resume takes the config of that moment: sdk to terminal...
    adapter.finish(adapter.only().id, { state: "exited", exitCode: 1, since: 9_000 });
    await changed.resume(input);
    const toTerminal = adapter.specs[1];
    expect(toTerminal?.mode).toBe("pty");
    const argv = toTerminal?.argv ?? [];
    expect(argv[argv.indexOf("--resume") + 1]).toBe(UUID);
    expect(toTerminal?.sdk).toBeUndefined();

    // ...and terminal to sdk, with the same conversation and one watcher, the holder's.
    const other = new NamedAdapter();
    await createSessionWorkerLauncher(deps(other, { worker: "terminal" })).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    const written = other.only().id;
    other.finish(written, { state: "exited", exitCode: 0, since: 9_000 });
    await createSessionWorkerLauncher(deps(other)).resume(input);
    const toSdk = other.specs[1];
    expect(toSdk?.mode).toBe("sdk");
    expect(toSdk?.sdk?.resume).toBe(UUID);
    expect(toSdk?.sdk?.wake?.argv).toContain("--json");
    expect(toSdk?.sdk?.prompt).toContain('The person decided: gate "plan-approval" approved');
    expect(toSdk?.agent?.resumes).toBe(written);

    // One mode for every caller: the TUI's launcher and the daemon's port start the same.
    const tui = new ScriptedSessionAdapter();
    const daemon = new ScriptedSessionAdapter();
    await createSessionWorkerLauncher(deps(tui)).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    await serveLauncherOf(createSessionWorkerLauncher(deps(daemon))).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    expect([tui.specs[0]?.mode, daemon.specs[0]?.mode]).toEqual(["sdk", "sdk"]);

    // A profile with one mechanism continues by it, whatever the config and the record say.
    const claude = agentProfile("claude") as AgentProfile;
    const only: AgentProfile = { ...claude, mechanisms: ["sdk"], resumeAcrossModes: false };
    const single = new NamedAdapter();
    await createSessionWorkerLauncher(deps(single, { worker: "sdk" }, { profile: only })).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    single.finish(single.only().id, { state: "exited", exitCode: 0, since: 9_000 });
    await createSessionWorkerLauncher(deps(single, { worker: "print" }, { profile: only })).resume(
      input,
    );
    expect(single.specs[1]?.mode).toBe("sdk");
    // A profile whose conversations do not cross keeps the record's mode: an sdk record resumes as sdk.
    const kept: AgentProfile = { ...claude, resumeAcrossModes: false };
    const record = new NamedAdapter();
    await createSessionWorkerLauncher(deps(record, { worker: "sdk" }, { profile: kept })).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    record.finish(record.only().id, { state: "exited", exitCode: 0, since: 9_000 });
    await createSessionWorkerLauncher(
      deps(record, { worker: "terminal" }, { profile: kept }),
    ).resume(input);
    expect(record.specs[1]?.mode).toBe("sdk");
  });

  test("fhxb_sdk_stopped_session_resumes_the_same_conversation", async () => {
    for (const via of [undefined, "manager", "web"] as const) {
      const adapter = new NamedAdapter();
      const launcher = createSessionWorkerLauncher(deps(adapter));
      await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t" });
      const first = adapter.only();
      // The stop the manager and the web call: the launcher's, the person's.
      await launcher.stop(RUN, via);
      expect(first.status).toMatchObject({ state: "killed", stoppedBy: "person" });
      const status = (await launcher.statuses([RUN])).get(RUN);
      expect(status?.stopped, String(via)).toBe(true);
      expect(status?.staysAtWait).toBe(true);
      await launcher.resume(input);
      const resumed = adapter.specs[1];
      expect(resumed?.mode).toBe("sdk");
      expect(resumed?.sdk?.resume).toBe(UUID);
      expect(resumed?.agent).toEqual({ engine: "claude", session: UUID, resumes: first.id });
      const argv = resumed?.argv ?? [];
      expect(argv[argv.indexOf("--resume") + 1]).toBe(UUID);
    }
  });
});

/** The scripted adapter with a send that an idle session takes and a busy one refuses (the host's turn). */
class TurnAdapter extends NamedAdapter {
  readonly sent: { id: string; text: string; host?: boolean }[] = [];
  busy = false;
  async send(id: string, text: string, opts: { host?: boolean } = {}) {
    if (opts.host === true && this.busy) return { bytes: 0 };
    this.sent.push({ id, text, ...(opts.host === true ? { host: true } : {}) });
    return { bytes: text.length };
  }
}

describe("v13 the launcher starts an agent the host drives one step at a time", () => {
  test("v13_an_agent_the_host_drives_has_no_watcher_and_says_so_in_its_record", async () => {
    const adapter = new TurnAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter));
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag", driver: "host" });
    const spec = adapter.specs[0] as SessionSpec;
    expect(validateSpec(spec)).toBeUndefined();
    expect(spec.sdk?.wake).toBeUndefined();
    expect(spec.agent).toEqual({ engine: "claude", session: UUID, driver: "host" });
    expect(spec.sdk?.prompt).toContain("Kodel drives this run one step at a time");
    // Its server ends a turn at each completion.
    const argv = spec.argv ?? [];
    const config = argv[argv.indexOf("--mcp-config") + 1] ?? "";
    expect(config).toContain("--host-drives");
    const status = (await launcher.statuses([RUN])).get(RUN);
    expect(status?.hostDriven).toBe(true);
  });

  test("v13_the_host_gives_its_agent_a_turn_only_when_it_is_idle", async () => {
    const adapter = new TurnAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter));
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t", driver: "host" });
    const id = adapter.only().id;
    adapter.busy = true;
    expect(await launcher.turn?.(RUN, "step b")).toBe(false);
    adapter.busy = false;
    expect(await launcher.turn?.(RUN, "step b")).toBe(true);
    expect(adapter.sent).toEqual([{ id, text: "step b", host: true }]);
  });

  test("v13_an_agent_that_drives_its_run_itself_is_never_given_a_turn", async () => {
    const adapter = new TurnAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter));
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t" });
    expect(adapter.specs[0]?.sdk?.wake).toBeDefined();
    await expect(launcher.turn?.(RUN, "step b") ?? Promise.resolve()).rejects.toThrow(
      "drives its run itself",
    );
    expect(adapter.sent).toEqual([]);
  });

  test("v13_a_terminal_agent_drives_its_run_itself_whatever_the_host_asks", async () => {
    const adapter = new TurnAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter, { worker: "terminal" }));
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t", driver: "host" });
    expect(adapter.specs[0]?.agent?.driver).toBeUndefined();
  });

  test("v13_a_resume_of_an_agent_the_host_drove_stays_the_hosts_to_drive", async () => {
    const adapter = new TurnAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter));
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t", driver: "host" });
    const first = adapter.only();
    await launcher.stop(RUN);
    expect(first.status.state).toBe("killed");
    await launcher.resume(input);
    const resumed = adapter.specs[1];
    expect(resumed?.agent).toEqual({
      engine: "claude",
      session: UUID,
      resumes: first.id,
      driver: "host",
    });
    expect(resumed?.sdk?.wake).toBeUndefined();
  });

  test("t_gate_question_a_session_that_ended_at_a_gate_is_continued_for_the_question", async () => {
    // The scripted adapter takes a name over as the real one does (`takeName`).
    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter));
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t", driver: "host" });
    const first = adapter.only();
    // A live agent is asked in its own session, never continued beside it.
    await expect(
      launcher.ask?.({ runId: RUN, workdir: WORKTREE, text: "q", shown: "q", via: "web" }) ??
        Promise.resolve(),
    ).rejects.toThrow("is alive");
    // It ended at the gate (the holder's end, not a person's stop).
    first.status = { state: "exited", exitCode: 0 };
    await launcher.ask?.({
      runId: RUN,
      workdir: WORKTREE,
      text: "Kodel run …: the person's question. Why?",
      shown: "Why?",
      via: "web",
    });
    const asked = adapter.specs[1] as SessionSpec;
    expect(validateSpec(asked)).toBeUndefined();
    // The same name, the same conversation, the question as a person's first turn, and still the host's to drive.
    expect(asked.name).toBe(first.name);
    expect(asked.sdk?.resume).toBe(UUID);
    expect(asked.sdk?.person_first).toBe(true);
    expect(asked.sdk?.personText).toBe("Why?");
    expect(asked.sdk?.prompt).toContain("the person's question. Why?");
    expect(asked.agent).toMatchObject({ engine: "claude", resumes: first.id, driver: "host" });
    expect(asked.startedBy).toEqual({ by: "person", via: "web" });
  });
});

/** The records of one sdk worker as the launcher reads them. */
const sdkEntry = (over: Partial<SessionListEntry["status"]> = {}): SessionListEntry => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  mode: "sdk",
  status: { state: "running", ...over },
  agent: { engine: "claude", session: UUID, source: "chosen" },
});

const NOW = 10_000_000;
const gateWaiting = [
  {
    v: 3,
    id: "00000000-0000-7000-8000-000000000000",
    epoch: 1,
    seq: 1,
    ts: 1_000,
    event: "run_started",
  },
  {
    v: 3,
    id: "00000000-0000-7000-8000-000000000000",
    epoch: 1,
    seq: 2,
    ts: 2_000,
    event: "node_entered",
    node: "plan",
  },
  {
    v: 3,
    id: "00000000-0000-7000-8000-000000000000",
    epoch: 1,
    seq: 3,
    ts: 4_000,
    event: "gate_waiting",
    node: "g",
  },
] as const;
const gateDecided = [
  ...gateWaiting,
  {
    v: 3,
    id: "00000000-0000-7000-8000-000000000000",
    epoch: 1,
    seq: 4,
    ts: 5_000,
    event: "gate_decided",
    node: "g",
    decision: "approved",
  },
] as const;

const serveInput = (runs: ServeRunView[]): ServeInput => ({
  now: NOW,
  rules: {
    max_workers: 1,
    max_runs: 2,
    stalled_after_s: 1800,
    start: [],
  },
  runs,
  memory: { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] },
  unreadable: [],
  quietFrom: 0,
  tasks: { list: [], complete: true, priorities: ["urgent", "high", "medium", "low"] },
  environment: { ok: true },
});

describe("fhxb t44 the serve rule and an sdk worker", () => {
  test("fhxb_t44_serve_treats_sdk_worker_at_a_wait_as_alive_and_idle", () => {
    const status = workerStatusOf([sdkEntry({ since: 0 })]);
    expect(status).toMatchObject({ mode: "sdk", staysAtWait: true, engine: "claude" });
    expect(status?.terminal).toBeUndefined();
    expect(status?.idleWrites).toBeUndefined();
    const view = serveWorkerOf(status as NonNullable<typeof status>);
    // For the rule it stays alive at a wait; a person reads it in its logs.
    expect(view).toMatchObject({ terminal: true, look: "logs" });
    expect(view.idleWrites).toBeUndefined();

    // At a wait: alive, holds no worker place, never stalled.
    const atWait: ServeRunView = {
      runId: RUN,
      status: "running",
      canNote: true,
      waitsForPerson: true,
      idleAtWait: true,
      noted: [],
      taskKey: "T-1",
      worker: { ...view, started: 0, lastOutputAt: 0 },
      marks: decisionOf([...gateWaiting]),
      marksAt: NOW,
      lastAgentAt: 0,
    };
    expect(servePlaces([atWait]).workers).toBe(0);
    const idle = planServe(serveInput([atWait]));
    expect(idle.counts.alive).toBe(1);
    expect(idle.stalled).toEqual([]);

    // Outside a wait, quiet with a step open: it holds its place and is called stalled, with its logs.
    const working: ServeRunView = {
      ...atWait,
      waitsForPerson: false,
      idleAtWait: false,
      marks: decisionOf([...gateDecided]),
    };
    expect(servePlaces([working]).workers).toBe(1);
    const quiet = planServe(serveInput([working]));
    expect(quiet.stalled).toMatchObject([{ worker: `kw-${RUN}`, terminal: true, look: "logs" }]);
    const lines = quiet.actions.filter((a) => a.kind === "log").map((a) => JSON.stringify(a));
    expect(lines.join("\n")).not.toContain("kodel agent attach");
    expect(lines.join("\n")).toContain(`kodel agent logs ${status?.id}`);

    // It ended at the wait before the decision (a watcher that failed): the person's decision resumes it.
    const ended = serveWorkerOf(
      workerStatusOf([sdkEntry({ state: "exited", exitCode: 1, since: 4_500 })]) as NonNullable<
        ReturnType<typeof workerStatusOf>
      >,
    );
    const run = { runId: RUN, status: "running" as const, waitsForPerson: false };
    expect(
      resumeVerdict({ ...run, marks: decisionOf([...gateDecided]) }, ended, { refuseMoved: true }),
    ).toMatchObject({ kind: "resume", seq: 4 });
    // It ended after the decision and an agent went on: it died at work, nothing resumes it.
    const after = serveWorkerOf(
      workerStatusOf([sdkEntry({ state: "exited", exitCode: 1, since: 6_000 })]) as NonNullable<
        ReturnType<typeof workerStatusOf>
      >,
    );
    expect(
      resumeVerdict({ ...run, marks: { ...decisionOf([...gateDecided]), moved: true } }, after, {
        refuseMoved: false,
      }),
    ).toEqual({ kind: "no", why: "not_at_wait" });
  });

  test("fhxb_t44_no_second_continuation_beside_a_live_sdk_session", async () => {
    const decided = { runId: RUN, status: "running" as const, waitsForPerson: false };
    const marks = decisionOf([...gateDecided]);
    const live = workerStatusOf([sdkEntry({ since: 0 })]);
    if (live === undefined) throw new Error("no status");
    // `kodel serve`: a live sdk session is told of the decision by its holder; nothing continues it.
    expect(
      resumeVerdict({ ...decided, marks }, serveWorkerOf(live), { refuseMoved: true }),
    ).toEqual({ kind: "no", why: "active" });
    // `s` in the TUI: no offer either.
    const session: Session = {
      id: RUN,
      title: "run",
      pipeline: "dev",
      status: "running",
      step: "impl",
      since: 0,
      steps: [],
      log: [],
      decision: marks.decision as NonNullable<typeof marks.decision>,
      moved: false,
      ...(marks.lastWait === undefined ? {} : { lastWait: marks.lastWait }),
    };
    expect(resumeOffer(session, live, false, NOW).offer).toBeUndefined();

    // Its holder died before it could tell the agent: one continuation, by the rule and by the launcher.
    const lost = workerStatusOf([sdkEntry({ state: "lost", since: 4_500 })]);
    if (lost === undefined) throw new Error("no status");
    expect(
      resumeVerdict({ ...decided, marks }, serveWorkerOf(lost), { refuseMoved: true }),
    ).toMatchObject({ kind: "resume", seq: 4 });
    expect(resumeOffer(session, lost, false, NOW).offer).toMatchObject({ seq: 4 });
    const adapter = new NamedAdapter();
    const tui = createSessionWorkerLauncher(deps(adapter));
    const daemon = serveLauncherOf(createSessionWorkerLauncher(deps(adapter)));
    await tui.start({ runId: RUN, workdir: WORKTREE, title: "t" });
    adapter.finish(adapter.only().id, { state: "lost", since: 4_500 });
    const resumeInput = { ...input, decision: { ...DECISION, seq: 4 } };
    const answers = await Promise.allSettled([tui.resume(resumeInput), daemon.resume(resumeInput)]);
    expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(adapter.specs.filter((s) => s.mode === "sdk")).toHaveLength(2);
  });
});

describe("TASK-M4CA the launcher and the sandbox", () => {
  const disk = async () => ({ mode: "disk" as const, read_paths: [], write_paths: [] });

  test("m4ca_launcher_hands_the_holder_the_server_and_the_sandbox", async () => {
    const base = mkdtempSync(join(tmpdir(), "m4ca-launch-"));
    mkdirSync(join(base, "engines", "claude"), { recursive: true });
    writeFileSync(join(base, "engines", "claude", "oauth-token"), "m4ca-token-0123456789\n");
    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(
      deps(adapter, { worker: "sdk" }, { stateBase: base, sandbox: disk }),
    );
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" });
    const spec = adapter.specs[0] as SessionSpec;
    expect(validateSpec(spec)).toBeUndefined();
    // kodel's server is the holder's to run, never in the engine's argv as a command of its own.
    expect(spec.sdk?.mcp?.argv.slice(0, 4)).toEqual([
      "/usr/local/bin/node",
      "/opt/kodel/dist/kodel.js",
      "--root",
      "/proj",
    ]);
    expect(spec.sdk?.mcp?.argv).toContain("worker");
    expect(spec.sandbox).toEqual({
      settings: { mode: "disk", read_paths: [], write_paths: [] },
      stateBase: base,
      area: WORKTREE,
      homeDir: "/home/u",
    });
    // The token of the sandbox's sign-in reaches the engine in its environment, never its argv.
    expect(spec.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("m4ca-token-0123456789");
    expect(JSON.stringify(spec.argv)).not.toContain("m4ca-token");
    rmSync(base, { recursive: true, force: true });
  });

  test("m4ca_launcher_refuses_an_engine_not_signed_in_for_the_sandbox", async () => {
    const base = mkdtempSync(join(tmpdir(), "m4ca-launch-"));
    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(
      deps(adapter, { worker: "sdk" }, { stateBase: base, sandbox: disk }),
    );
    await expect(
      launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" }),
    ).rejects.toThrow(/kodel agent login claude/);
    expect(adapter.specs).toHaveLength(0);
    rmSync(base, { recursive: true, force: true });
  });

  test("m4ca_launcher_refuses_a_print_worker_under_the_sandbox", async () => {
    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(
      deps(adapter, { worker: "print" }, { sandbox: disk }),
    );
    await expect(
      launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" }),
    ).rejects.toThrow(/runs sdk agents only/);
    expect(adapter.specs).toHaveLength(0);
  });

  test("m4ca_launcher_with_sandbox_none_still_serves_kodel_from_the_holder", async () => {
    const adapter = new ScriptedSessionAdapter();
    const launcher = createSessionWorkerLauncher(
      deps(
        adapter,
        { worker: "sdk" },
        {
          sandbox: async () => ({ mode: "none" as const, read_paths: [], write_paths: [] }),
        },
      ),
    );
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" });
    const spec = adapter.specs[0] as SessionSpec;
    expect(spec.sandbox).toBeUndefined();
    expect(spec.sdk?.mcp).toBeDefined();
  });
});
