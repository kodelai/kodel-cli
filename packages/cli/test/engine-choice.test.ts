/**
 * The engine of a run's agent (TASK-FHXB, STEP-10): chosen once at the start (a `serve.start` rule, `--engine`, the
 * TUI's question, a manager's or the web's start by the rule) and kept while the record of the agent is there. The
 * code is generic over the table of profiles: a fake second profile with one mechanism (`sdk`) stands for the
 * engines that come later. Over the scripted session adapter and the fake launcher; no socket and no engine.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CommittedRuleEngines,
  LocalPipelineHost,
  openTaskService,
  type UnattendedEngines,
} from "@kodel-ai/local";
import { SessionError, type SessionListEntry, type SessionSpec } from "@kodel-ai/pipeline-core";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import { type AgentProfile, agentProfile, workerEngines } from "../src/agent-profiles";
import type { Exec } from "../src/claude-worker";
import {
  type ManualServe,
  type ManualStartDeps,
  type ManualStartHost,
  type ManualTask,
  startManual,
} from "../src/manual-start";
import type { TaskRow, TasksLoad } from "../src/tui/tasks-load";
import {
  COMMENT_GUARD_MS,
  type Effect,
  initialModel,
  type Model,
  takeEffects,
  update,
  withStartReady,
  withTasks,
} from "../src/tui/view";
import { serveLauncherOf } from "../src/worker-factory";
import type { WorkerDecision } from "../src/worker-launcher";
import {
  createSessionWorkerLauncher,
  type SessionLauncherDeps,
} from "../src/worker-launcher-session";
import { FakeLauncher } from "./fake-launcher";

const UUID = "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c";
const RUN = "r_0mw53d7fj_o2lc";
const WORKTREE = "/proj/.kodel/worktrees/x";
const DECISION: WorkerDecision = {
  seq: 17,
  ts: 5_000,
  kind: "gate",
  node: "plan-approval",
  outcome: "approved",
};

const claude = agentProfile("claude") as AgentProfile;
/** A second engine as codex and opencode will be: a worker only over its own protocol. */
const fake: AgentProfile = {
  ...claude,
  name: "fake",
  program: "fake",
  mechanisms: ["sdk"],
  resumeAcrossModes: false,
  workerArgv: (input) => ["fake", ...claude.workerArgv(input).slice(1)],
  workerArgvProblem: (argv, expected) =>
    expected.program === "fake"
      ? claude.workerArgvProblem(["claude", ...argv.slice(1)], { ...expected, program: "claude" })
      : `the program is not ${expected.program}`,
};
const PROFILES = { claude, fake };

type Block = Extract<UnattendedEngines, { ok: true }>["engines"];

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

const fakeExec =
  (adapter: ScriptedSessionAdapter): Exec =>
  async (file, args) => {
    if (file === "claude") return { stdout: `{"loggedIn":true}\n`, stderr: "", code: 0 };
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

const deps = (
  adapter: ScriptedSessionAdapter,
  engines: Block,
  over: Partial<SessionLauncherDeps> = {},
): SessionLauncherDeps => ({
  adapter,
  self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
  root: "/proj",
  stateBase: "/home/u/.kodel",
  environment: { PATH: "/usr/bin:/bin", HOME: "/home/u" },
  rules: [],
  servedTools: ["pipeline_next_step", "pipeline_complete_step"],
  which: async (name) => (name === "claude" || name === "fake" ? `/usr/bin/${name}` : undefined),
  exec: fakeExec(adapter),
  platform: "darwin",
  clock: () => 1_000,
  uuid: () => UUID,
  engines: async () => ({ ok: true, engines }),
  ptyProbe: () => ({ ok: true }),
  profiles: PROFILES,
  ...over,
});

const BOTH: Block = { claude: { worker: "sdk" }, fake: { worker: "sdk" } };
const CHECK = { dialog: false, taskLink: true, pipelines: 1 };
const resumeInput = { runId: RUN, workdir: WORKTREE, sessionId: UUID, decision: DECISION };

// ── a real host for the starts by request ───────────────────────────────────

let dir: string;
const made: string[] = [];
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
const PIPELINE = [
  "name: one",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write it",
  "    checks:",
  "      - { kind: command, command: 'node -e 0' }",
  "  - slug: approve",
  "    kind: human",
  "    prompt: ok?",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-engine-choice-"));
  made.push(dir);
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "pipelines", "one.yaml"), PIPELINE);
  writeFileSync(
    join(dir, ".kodel", "config.yaml"),
    "worktree:\n  mode: off\ntasks:\n  enabled: true\n  adapters:\n    local:\n      prefix: KDL\n",
  );
  writeFileSync(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function service() {
  const opened = await openTaskService({ storeRoot: join(dir, ".kodel") });
  if (!opened) throw new Error("tasks are off");
  return opened.service;
}

async function seed(title: string, priority?: string): Promise<string> {
  const created = await (await service()).create({
    title,
    ...(priority === undefined ? {} : { priority }),
  });
  if (!created.ok) throw new Error(JSON.stringify(created));
  return (created.task as { key: string }).key;
}

const readTask = async (key: string): Promise<ManualTask> => {
  const read = await (await service()).get({ key });
  if (!read.ok) return { status: "missing" };
  const t = read.task as {
    key: string;
    title: string;
    status: string;
    state: "todo";
    priority?: string;
    runs: string[];
  };
  return {
    status: "ready",
    title: t.title,
    text: t.title,
    view: {
      key: t.key,
      title: t.title,
      status: t.status,
      state: t.state,
      ...(t.priority === undefined ? {} : { priority: t.priority }),
      started_runs: t.runs.length,
    },
  };
};

const manualDeps = (launcher: FakeLauncher, serve: ManualServe): ManualStartDeps => ({
  host: new LocalPipelineHost({
    root: dir,
    heartbeatMs: 0,
    environment: {},
  }) as unknown as ManualStartHost,
  launcher,
  readTask,
  serve: async () => serve,
  caller: { name: "test", version: "0.0.0" },
  dialog: false,
  root: dir,
});

// ── the TUI's question ──────────────────────────────────────────────────────

const WIDE = { cols: 120, rows: 30 };
const row = (key: string): TaskRow => ({
  key,
  title: `title of ${key}`,
  state: "todo",
  status: "todo",
  priority: "normal",
  runCount: 0,
});
const backlog = (): Model => {
  const load: TasksLoad = {
    status: "ready",
    rows: [row("T-A1")],
    more: false,
    problems: 0,
    todo: [row("T-A1")],
    todoCut: false,
  };
  return update(
    withTasks(initialModel({ sessions: [], proposals: 0 }, "project", 0), load),
    "down",
    WIDE,
  );
};
const later = (m: Model, key: string) =>
  update({ ...m, now: m.now + COMMENT_GUARD_MS + 1 }, key, WIDE);
const startOf = (m: Model) =>
  takeEffects(m)[1].find(
    (e): e is Extract<Effect, { type: "start_task" }> => e.type === "start_task",
  );

describe("fhxb the engine of a run's agent", () => {
  test("fhxb_engine_choice_is_fixed_for_a_run", async () => {
    // Which engines can be the agent: every one whose mechanisms take the profile's `worker:` (sdk when it is
    // absent); the default first.
    expect(workerEngines({}, PROFILES)).toEqual(["claude", "fake"]);
    expect(workerEngines({ fake: { worker: "terminal" } }, PROFILES)).toEqual(["claude"]);
    expect(workerEngines({ fake: { worker: "sdk" } }, PROFILES)).toEqual(["claude", "fake"]);
    expect(workerEngines({ fake: { worker: "sdk" } })).toEqual(["claude", "codex", "opencode"]);

    // The preflight offers the engines a person may choose among, and only when there is a choice.
    const adapter = new NamedAdapter();
    const launcher = createSessionWorkerLauncher(deps(adapter, BOTH));
    expect(await launcher.preflight(CHECK)).toEqual({ ok: true, engines: ["claude", "fake"] });
    // A profile that names another mechanism takes an engine out of the choice.
    const alone = createSessionWorkerLauncher(
      deps(adapter, { claude: { worker: "sdk" }, fake: { worker: "terminal" } }),
    );
    expect(await alone.preflight(CHECK)).toEqual({ ok: true });
    expect(await launcher.preflight({ ...CHECK, engine: "fake" })).toMatchObject({ ok: true });
    expect(await launcher.preflight({ ...CHECK, engine: "nope" })).toEqual({
      ok: false,
      reason: "nope cannot be the agent of a run: this build of kodel has no profile for it",
    });
    // An engine that is a worker only over its protocol is none where its profile does not say so.
    expect(await alone.preflight({ ...CHECK, engine: "fake" })).toEqual({
      ok: false,
      reason: "fake cannot be a worker with worker: terminal",
    });
    await expect(
      alone.start({ runId: RUN, workdir: WORKTREE, title: "t", engine: "fake" }),
    ).rejects.toThrow("fake cannot be a worker with worker: terminal");
    await expect(
      launcher.start({ runId: RUN, workdir: WORKTREE, title: "t", engine: "nope" }),
    ).rejects.toThrow("has no profile");
    expect(adapter.starts).toBe(0);

    // `--engine fake` (or a person's choice): the run's agent is fake, over its protocol, and the record says so.
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "t", engine: "fake" });
    const first = adapter.specs[0];
    expect(first?.mode).toBe("sdk");
    expect(first?.argv?.[0]).toBe("fake");
    expect(first?.sdk?.engine).toBe("fake");
    expect(first?.agent).toEqual({ engine: "fake", session: UUID });

    // The config changes in the middle of the run (fake is gone, claude in a terminal): a live agent is not
    // touched, and after its end the resume keeps the run's engine, over its one mechanism.
    const changed = createSessionWorkerLauncher(deps(adapter, { claude: { worker: "terminal" } }));
    await expect(changed.resume(resumeInput)).rejects.toMatchObject({ code: "NAME_TAKEN" });
    adapter.finish(adapter.only().id, { state: "exited", exitCode: 0, since: 9_000 });
    expect((await changed.statuses([RUN])).get(RUN)?.engine).toBe("fake");
    await changed.resume(resumeInput);
    const resumed = adapter.specs[1];
    expect(resumed?.mode).toBe("sdk");
    expect(resumed?.argv?.[0]).toBe("fake");
    expect(resumed?.sdk?.resume).toBe(UUID);
    expect(resumed?.agent?.engine).toBe("fake");

    // The record of the agent is gone (removed by a person): a new start chooses again, and the default is claude.
    const fresh = new NamedAdapter();
    await createSessionWorkerLauncher(deps(fresh, BOTH)).start({
      runId: RUN,
      workdir: WORKTREE,
      title: "t",
    });
    expect(fresh.specs[0]?.agent?.engine).toBe("claude");
    expect(fresh.specs[0]?.argv?.[0]).toBe("claude");

    // A start by a `serve.start` rule (the daemon's port): the rule's engine, held to the commit.
    const committed =
      (engines: (string | undefined)[]) => async (): Promise<CommittedRuleEngines> => ({
        ok: true,
        engines,
      });
    const byRule = new NamedAdapter();
    const daemon = serveLauncherOf(
      createSessionWorkerLauncher(deps(byRule, BOTH, { ruleEngines: committed(["fake"]) })),
    );
    expect(
      await daemon.preflight({ ...CHECK, unattended: true, engine: "fake", rules: [0] }),
    ).toMatchObject({ ok: true });
    await daemon.start({ runId: RUN, workdir: WORKTREE, title: "t", engine: "fake", rule: 0 });
    expect(byRule.specs[0]?.agent?.engine).toBe("fake");
    expect(byRule.specs[0]?.mode).toBe("sdk");
    // The same rule with an engine the commit does not name: refused before anything starts.
    const edited = new NamedAdapter();
    const refusing = serveLauncherOf(
      createSessionWorkerLauncher(deps(edited, BOTH, { ruleEngines: committed([undefined]) })),
    );
    const words =
      "serve.start[0].engine is used only as committed: commit .kodel/config.yaml or put the rule back as it was";
    expect(
      await refusing.preflight({ ...CHECK, unattended: true, engine: "fake", rules: [0] }),
    ).toEqual({ ok: false, reason: words });
    await expect(
      refusing.start({ runId: RUN, workdir: WORKTREE, title: "t", engine: "fake", rule: 0 }),
    ).rejects.toThrow(words);
    // A rule whose committed engine is not known starts only the default.
    const unknown = createSessionWorkerLauncher(
      deps(edited, BOTH, {
        ruleEngines: async () => ({ ok: false, reason: "git rev-parse failed: locked" }),
      }),
    );
    expect(await unknown.preflight({ ...CHECK, engine: "fake", rules: [0] })).toEqual({
      ok: false,
      reason: "serve.start[0].engine is used only as committed, and git rev-parse failed: locked",
    });
    expect(await unknown.preflight({ ...CHECK, rules: [0] })).toMatchObject({ ok: true });
    expect(edited.starts).toBe(0);

    // A start by request: the manager (and the web by default) take the engine of the rule that matches the task;
    // a task no rule matches gets the default; a person's choice (the TUI's question) is taken as it is.
    const rules: ManualServe = {
      max_workers: 9,
      max_runs: 9,
      start: [
        { pipeline: "one", match: { priority: ["low"], approval: "any" } },
        { pipeline: "one", engine: "fake", match: { priority: ["high"], approval: "any" } },
      ],
    };
    const fakeLauncher = new FakeLauncher();
    const manual = manualDeps(fakeLauncher, rules);
    const high = await seed("High", "high");
    const plain = await seed("Plain");
    const chosen = await seed("Chosen", "high");
    const web = await seed("From the web", "high");
    for (const [key, via] of [
      [high, "manager"],
      [web, "web"],
    ] as const) {
      const result = await startManual(manual, {
        key,
        by: via === "web" ? "person" : "agent",
        via,
      });
      expect(result.status, JSON.stringify(result)).toBe("started");
    }
    expect(await startManual(manual, { key: plain, by: "agent", via: "manager" })).toMatchObject({
      status: "started",
    });
    expect(
      await startManual(manual, { key: chosen, by: "person", via: "tui", engine: "claude" }),
    ).toMatchObject({ status: "started" });
    expect(fakeLauncher.starts.map((s) => [s.engine, s.rule])).toEqual([
      ["fake", 1],
      ["fake", 1],
      [undefined, undefined],
      // The default engine is named by no field, as before an engine could be chosen.
      [undefined, undefined],
    ]);
    expect(fakeLauncher.preflights.map((p) => [p.engine, p.rules])).toEqual([
      ["fake", [1]],
      ["fake", [1]],
      [undefined, undefined],
      [undefined, undefined],
    ]);

    // The TUI: `s` asks for the engine after the pipeline, only where more than one can be the agent.
    const pressed = update(backlog(), "s", WIDE);
    const asked = takeEffects(pressed)[1].find((e) => e.type === "prepare_start");
    if (asked?.type !== "prepare_start") throw new Error("no prepare_start");
    const ready = withStartReady(
      takeEffects(pressed)[0],
      asked.seq,
      asked.key,
      ["one"],
      undefined,
      undefined,
      ["claude", "fake"],
    );
    const afterPipeline = later(ready, "y");
    expect(startOf(afterPipeline)).toBeUndefined();
    expect(afterPipeline.start?.pipeline).toBe("one");
    const picked = later(afterPipeline, "2");
    expect(startOf(picked)).toMatchObject({ key: "T-A1", pipeline: "one", engine: "fake" });
    // Only claude can be the agent: no question about the engine, and the start names none.
    const one = withStartReady(
      takeEffects(pressed)[0],
      asked.seq,
      asked.key,
      ["one"],
      undefined,
      undefined,
      ["claude"],
    );
    const direct = startOf(later(one, "y"));
    expect(direct).toMatchObject({ key: "T-A1", pipeline: "one" });
    expect(direct !== undefined && "engine" in direct).toBe(false);
  });
});
