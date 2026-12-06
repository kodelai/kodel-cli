/**
 * Restart agent (task ZDXQ): a run whose background agent ended outside a wait gets its agent started again where the
 * run stands. The shared function (`restartRunAgent`) over a fake launcher and host: the lock, the records and the
 * run read again, the daemon's rule, the preflight's refusal in its own words. The launcher's own restart over the
 * scripted session adapter: the same engine and mechanism, a new conversation, the name of the latest record taken
 * over. And the page's route: a question first, the restart at the second call of the same device, the audit.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UnattendedEngines } from "@kodel-ai/local";
import {
  type JournalRecord,
  KodelError,
  type NextStep,
  type SessionSpec,
  type StartResult,
} from "@kodel-ai/pipeline-core";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import type { Exec } from "../src/claude-worker";
import { type ManualRestartHost, restartRunAgent } from "../src/manual-restart";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi, type WebResponse } from "../src/web/handler";
import type { WorkerStatus } from "../src/worker-launcher";
import { createSessionWorkerLauncher } from "../src/worker-launcher-session";
import { FakeLauncher } from "./fake-launcher";
import { at, sourceOf } from "./web-source";

const RUN = "r_0mwwhh8jl_8hsz";
const WORKTREE = "/proj/.kodel/worktrees/x";

const exited = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "exited",
  label: "exited (1)",
  exitCode: 1,
  started: 1_000,
  since: 1_100,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  staysAtWait: true,
  engine: "claude",
  ...over,
});

const record = (event: string, seq: number, ts: number): JournalRecord => ({
  v: 3,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq,
  ts,
  event,
});

interface World {
  host: ManualRestartHost;
  launcher: FakeLauncher;
  locks: number;
}

function world(
  over: {
    status?: string;
    next?: NextStep;
    journal?: JournalRecord[];
    lock?: boolean;
    worker?: WorkerStatus | undefined;
  } = {},
): World {
  const launcher = new FakeLauncher();
  const worker = "worker" in over ? over.worker : exited();
  if (worker !== undefined) launcher.statusMap.set(RUN, worker);
  const w: World = {
    launcher,
    locks: 0,
    host: {
      async runSummaries() {
        return [
          {
            meta: { runId: RUN, slug: "add-a-flag", task: "Add a flag\nwith words" },
            state: { status: over.status ?? "running" },
          },
        ];
      },
      async open() {
        return {
          inspect: async () => over.next ?? ({ node: {} } as unknown as NextStep),
          journal: async () => over.journal ?? [record("run_started", 1, 900)],
          location: async () => ({ path: WORKTREE }),
          inProject: async (path: string) => path,
        };
      },
      async list() {
        return { pipelines: [{ name: "dev" }] };
      },
      ...(over.lock === false
        ? {}
        : {
            async withWorkerStartLock<T>(fn: () => Promise<T>) {
              w.locks += 1;
              return fn();
            },
          }),
    },
  };
  return w;
}

const depsOf = (w: World) => ({
  host: w.host,
  launcher: w.launcher,
  dialog: false,
  root: "/proj",
});

describe("task_zdxq the restart of a run's agent", () => {
  test("task_zdxq_restart_starts_the_same_engine_again_where_the_run_stands", async () => {
    const w = world();
    const answer = await restartRunAgent(depsOf(w), { runId: RUN, via: "web" });
    expect(answer).toEqual({ status: "restarted", agent: `kw-${RUN}`, run_id: RUN });
    expect(w.locks).toBe(1);
    // The preflight is asked about the run's own engine, for a run that is made already.
    expect(w.launcher.preflights).toEqual([
      {
        dialog: false,
        taskLink: true,
        noTask: true,
        pipelines: 1,
        unattended: true,
        engine: "claude",
      },
    ]);
    expect(w.launcher.restarts).toEqual([
      {
        runId: RUN,
        workdir: WORKTREE,
        title: "add-a-flag",
        startedBy: { by: "person", via: "web" },
      },
    ]);
    expect(w.launcher.statusMap.get(RUN)?.state).toBe("running");
  });

  test("task_zdxq_restart_refusal_of_the_preflight_comes_back_in_its_words", async () => {
    const w = world();
    w.launcher.preflightResult = {
      ok: false,
      reason: "claude 2.1.300 is older than 2.1.332, which a background agent needs",
    };
    const answer = await restartRunAgent(depsOf(w), { runId: RUN, via: "web" });
    expect(answer).toEqual({
      status: "refused",
      why: "not_ready",
      reason: "claude 2.1.300 is older than 2.1.332, which a background agent needs",
    });
    expect(w.launcher.restarts).toEqual([]);
  });

  test("task_zdxq_restart_failure_of_the_launch_is_said", async () => {
    const w = world();
    w.launcher.failRestart = new Error("claude was not found on PATH");
    const answer = await restartRunAgent(depsOf(w), { runId: RUN, via: "local" });
    expect(answer).toMatchObject({ status: "refused", why: "not_started" });
    if (answer.status !== "refused") throw new Error("not refused");
    expect(answer.reason).toContain("claude was not found on PATH");
  });

  test("task_zdxq_restart_only_an_agent_that_ended_outside_a_wait", async () => {
    // A run that waits for the person: decide it, its agent goes on after.
    const waiting = world({ next: { waiting: { reason: "gate" } } as unknown as NextStep });
    expect(await restartRunAgent(depsOf(waiting), { runId: RUN, via: "web" })).toMatchObject({
      status: "refused",
      why: "waiting",
    });
    // A live agent.
    const live = world({ worker: exited({ state: "running", label: "running" }) });
    delete live.launcher.statusMap.get(RUN)?.exitCode;
    expect(await restartRunAgent(depsOf(live), { runId: RUN, via: "web" })).toMatchObject({
      why: "alive",
    });
    // An agent the person stopped stays stopped.
    const stopped = world({ worker: exited({ state: "killed", label: "stopped", stopped: true }) });
    expect(await restartRunAgent(depsOf(stopped), { runId: RUN, via: "web" })).toMatchObject({
      why: "not_gone",
    });
    // A print worker that exited at the wait it reached: the decision resumes it.
    const atWait = world({
      worker: exited({ mode: "pipes", staysAtWait: undefined, since: 1_300 }),
      journal: [record("run_started", 1, 900), record("gate_waiting", 2, 1_200)],
    });
    expect(await restartRunAgent(depsOf(atWait), { runId: RUN, via: "web" })).toMatchObject({
      why: "not_gone",
    });
    // A run that is over, and one with no agent of kodel.
    expect(
      await restartRunAgent(depsOf(world({ status: "canceled" })), { runId: RUN, via: "web" }),
    ).toMatchObject({ why: "run_over" });
    expect(
      await restartRunAgent(depsOf(world({ worker: undefined })), { runId: RUN, via: "web" }),
    ).toMatchObject({ why: "no_agent" });
    expect(
      await restartRunAgent(depsOf(world()), { runId: "r_0mwwhh8jl_aaaa", via: "web" }),
    ).toMatchObject({ why: "unknown_run" });
    for (const w of [waiting, live, stopped, atWait]) expect(w.launcher.restarts).toEqual([]);
  });

  test("task_zdxq_restart_needs_the_start_lock", async () => {
    const w = world({ lock: false });
    expect(await restartRunAgent(depsOf(w), { runId: RUN, via: "web" })).toMatchObject({
      why: "no_lock",
    });
    const busy = world();
    busy.host.withWorkerStartLock = async () => {
      throw new KodelError("STATE_LOCKED", "locked");
    };
    expect(await restartRunAgent(depsOf(busy), { runId: RUN, via: "web" })).toMatchObject({
      why: "busy",
      retry: true,
    });
  });
});

/** The scripted adapter, keeping the options of every start (the name a restart takes over). */
class TakingAdapter extends ScriptedSessionAdapter {
  readonly options: ({ takeName?: string } | undefined)[] = [];
  override async start(spec: SessionSpec, options?: { takeName?: string }): Promise<StartResult> {
    this.options.push(options);
    return super.start(spec);
  }
}

const UUIDS = ["7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c", "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"];

function launcherOver(adapter: TakingAdapter) {
  let n = 0;
  const exec: Exec = async (file, args) => {
    if (file === "claude") return { stdout: `{"loggedIn":true}\n`, stderr: "", code: 0 };
    if (args.includes("ls")) {
      const rows = [...adapter.sessions.values()].map((s) => ({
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
  return createSessionWorkerLauncher({
    adapter,
    self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
    root: "/proj",
    stateBase: "/home/u/.kodel",
    environment: { PATH: "/usr/bin:/bin", HOME: "/home/u", KODEL_STATE_DIR: "/home/u/state" },
    rules: [],
    servedTools: ["pipeline_next_step", "pipeline_complete_step"],
    which: async (name) => (name === "claude" ? "/usr/bin/claude" : undefined),
    exec,
    platform: "darwin",
    clock: () => 1_000,
    uuid: () => UUIDS[n++ % UUIDS.length] ?? "",
    engines: async (): Promise<UnattendedEngines> => ({
      ok: true,
      engines: { claude: { worker: "sdk" } },
    }),
    ptyProbe: () => ({ ok: true }),
  });
}

describe("task_zdxq the launcher starts the agent of a run again", () => {
  test("task_zdxq_launcher_restart_takes_the_name_in_a_new_conversation", async () => {
    const adapter = new TakingAdapter();
    const launcher = launcherOver(adapter);
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" });
    const first = adapter.only();
    adapter.finish(first.id, { state: "exited", exitCode: 1 });
    const restarted = await launcher.restart?.({ runId: RUN, workdir: WORKTREE, title: "t" });
    expect(restarted?.name).toBe(`kw-${RUN}`);
    expect(adapter.options[1]).toEqual({ takeName: first.id });
    const spec = adapter.specs[1];
    expect(spec?.name).toBe(`kw-${RUN}`);
    // The same engine and mechanism, a conversation of its own, told to go on with the run.
    expect(spec?.mode).toBe("sdk");
    expect(spec?.agent).toEqual({ engine: "claude", session: UUIDS[1] });
    expect(spec?.sdk?.prompt).toContain(`pipeline_next_step with run_id ${RUN}`);
    expect(spec?.sdk?.resume).toBeUndefined();
    // Of the two records with one name, the newer one is the run's agent now.
    const latest = (await launcher.statuses([RUN])).get(RUN);
    expect(latest?.state).toBe("running");
    expect(latest?.id).not.toBe(first.id);
    expect(latest?.sessionId).toBe(UUIDS[1]);
    expect(latest?.resumed).toEqual([]);
  });

  test("task_zdxq_launcher_restart_refuses_a_live_agent", async () => {
    const adapter = new TakingAdapter();
    const launcher = launcherOver(adapter);
    await launcher.start({ runId: RUN, workdir: WORKTREE, title: "Add a flag" });
    await expect(
      launcher.restart?.({ runId: RUN, workdir: WORKTREE, title: "t" }),
    ).rejects.toMatchObject({ code: "NAME_TAKEN" });
    expect(adapter.specs).toHaveLength(1);
  });
});

// ── the page's route ─────────────────────────────────────────────────────────

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-restart-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

async function paired(api: WebApi) {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const web = createHandler({
    source: sourceOf([{ api, redact: (t) => t.replaceAll("sk-secret", "[redacted]") }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const pair = async (name: string) => {
    const { code } = await devices.createPairing();
    const answer = await web.handle({
      method: "POST",
      path: "/v1/pair",
      query: new URLSearchParams(),
      headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
      body: JSON.stringify({ code, name }),
      ip: "127.0.0.1",
    });
    return (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  };
  const callAs = (cookie: string) => (method: string, path: string, body?: unknown) =>
    web.handle({
      method,
      path: at(api.project, path),
      query: new URLSearchParams(),
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        cookie,
        "content-type": "application/json",
      },
      body: body === undefined ? "" : JSON.stringify(body),
      ip: "127.0.0.1",
    });
  return { call: callAs(await pair("phone")), callAs, pair, audit };
}

describe("task_zdxq the page restarts the agent of a run", () => {
  test("task_zdxq_route_asks_first_and_restarts_at_the_second_call", async () => {
    const restarts: { runId: string; via?: string }[] = [];
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      source: "project",
      async restartAgent(runId, via) {
        restarts.push({ runId, ...(via === undefined ? {} : { via }) });
        return { status: "restarted", agent: `kw-${runId}`, run_id: runId };
      },
    };
    const { call, callAs, pair, audit } = await paired(api);
    expect(bodyOf(await call("GET", "/me"))).toMatchObject({ canRestartAgent: true });
    const first = bodyOf(await call("POST", `/runs/${RUN}/agent/restart`, {}));
    expect(first.step).toBe("confirm");
    expect(restarts).toEqual([]);
    // Another device, another run: nothing was asked of them.
    const other = callAs(await pair("tablet"));
    expect((await other("POST", `/runs/${RUN}/agent/restart`, { flow: first.flow })).status).toBe(
      409,
    );
    expect(
      (await call("POST", "/runs/r_0mwwhh8jl_aaaa/agent/restart", { flow: first.flow })).status,
    ).toBe(409);
    const again = bodyOf(await call("POST", `/runs/${RUN}/agent/restart`, {})).flow;
    const done = bodyOf(await call("POST", `/runs/${RUN}/agent/restart`, { flow: again }));
    expect(done).toEqual({
      ok: true,
      step: "done",
      result: { status: "restarted", agent: `kw-${RUN}`, run_id: RUN },
    });
    expect(restarts).toEqual([{ runId: RUN, via: "web" }]);
    expect(
      audit.some((l) => /^device \S+ restarted the agent of r_0mwwhh8jl_8hsz \(kw-/.test(l)),
    ).toBe(true);
    // A flow is used once.
    expect((await call("POST", `/runs/${RUN}/agent/restart`, { flow: again })).status).toBe(409);
  });

  test("task_zdxq_route_refusal_is_redacted_and_audited", async () => {
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      source: "project",
      async restartAgent() {
        return { status: "refused", why: "not_ready", reason: "claude said: sk-secret is wrong" };
      },
    };
    const { call, audit } = await paired(api);
    const flow = bodyOf(await call("POST", `/runs/${RUN}/agent/restart`, {})).flow;
    const done = bodyOf(await call("POST", `/runs/${RUN}/agent/restart`, { flow }));
    expect(done.result).toEqual({
      status: "refused",
      why: "not_ready",
      reason: "claude said: [redacted] is wrong",
    });
    expect(audit.some((l) => l.endsWith("refused (not_ready)"))).toBe(true);
  });

  test("task_zdxq_route_without_the_action_is_refused", async () => {
    const { call } = await paired(await demoApi(Date.now()));
    expect(bodyOf(await call("GET", "/me"))).toMatchObject({ canRestartAgent: false });
    expect((await call("POST", `/runs/${RUN}/agent/restart`, {})).status).toBe(403);
  });
});
