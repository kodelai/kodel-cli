/**
 * The manager's reads over a real store (decision 5M9D; the watch and the ids are TASK-VAKC's, which
 * replaced the watch of 5M9D): the inbox, the watch, and that looking changes nothing. The project is made by `helpers/run-states.ts` with the real host; the reads go
 * through the manager tools of `@kodel-ai/pipeline-core/mcp`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyMonitorBase,
  encodeCursorBase,
  factId,
  type JournalRecord,
  type ManagerHost,
  monitorKey,
  PipelineService,
  ROLE_TOOLS,
  type SessionListEntry,
  type Task,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import {
  HISTORY_TOOLS,
  invokeHistoryTool,
  invokeManagerTool,
  invokeTool,
} from "@kodel-ai/pipeline-core/mcp";
import {
  createEventSource,
  createManagerReads,
  LocalPipelineHost,
  type ManagerReadsOptions,
  monitorDeps,
  sessionAgents,
} from "../src";
import { runOfName, statusOf } from "./helpers/fake-events";
import { askLink, makeStates, type States, snapshotAll, TASK_KEY } from "./helpers/run-states";

// biome-ignore lint/suspicious/noExplicitAny: the answers are read as loose JSON, each test names what it checks
type Loose = any;

let tmp: string;
let states: States;

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-manager-")));
  states = await makeStates(tmp);
}, 60_000);
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const call = (host: ManagerHost, name: string, args: Record<string, unknown> = {}) =>
  invokeManagerTool(host, name, args) as Promise<Record<string, Loose>>;

const openTask: Task = {
  key: TASK_KEY,
  title: "close me",
  status: "in progress",
  state: "progress",
  runs: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};
const waiting: TaskSummary = {
  key: "KDL-NEW",
  title: "made by an agent",
  status: "todo",
  state: "todo",
  needs_approval: true,
};
const tasks: NonNullable<ManagerReadsOptions["tasks"]> = {
  list: async () => ({
    tasks: [waiting, { key: "KDL-OK", title: "a person's", status: "todo", state: "todo" }],
    truncated: false,
    problems: [],
  }),
  get: async (key) => (key === TASK_KEY ? openTask : undefined),
};

/** A clock and a timer a test drives: a sleep moves the clock and runs what the test planted. */
function fakeTime() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  let onSleep: ((count: number) => Promise<void> | void) | undefined;
  return {
    clock: () => now,
    sleeps,
    onSleep(fn: (count: number) => Promise<void> | void) {
      onSleep = fn;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
      await onSleep?.(sleeps.length);
    },
  };
}

describe("5m9d the inbox", () => {
  test("5m9d_inbox_lists_everything_that_waits_for_a_person", async () => {
    const host = states.reader({ runTaskLink: askLink });
    await host.proposePipeline({
      yaml: "name: fresh\nnodes:\n  - { slug: only, kind: agent, prompt: go }\nedges: []\n",
      summary: "a pipeline for small fixes",
    });
    const reads = createManagerReads({ host, tasks });
    const inbox = await call(reads, "manager_inbox");
    expect(inbox.ok).toBe(true);
    const items = inbox.waiting as Loose[];
    const of = (kind: string, runId?: string) =>
      items.filter((i) => i.kind === kind && (runId === undefined || i.run_id === runId));
    // Every entry has the id of its wait (TASK-VAKC), and no two share one.
    for (const item of items) expect(item.id, item.kind).toMatch(/^ev_[0-9a-f]{12}$/);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);

    // A gate, with the slug and the attempt the decision names.
    expect(of("gate", states.runs.gate)).toEqual([
      expect.objectContaining({
        pipeline: "gated",
        node_slug: "approve",
        attempt: 1,
        prompt: "Looks fine?",
        command: expect.stringContaining(`kodel gate approve|reject ${states.runs.gate}`),
      }),
    ]);
    // The open run of format 1 is read through its codec like any other.
    expect(of("gate", states.runs.v1)).toEqual([
      expect.objectContaining({ node_slug: "approve", attempt: 1 }),
    ]);
    expect(of("paused", states.runs.paused)).toEqual([
      expect.objectContaining({
        node_slug: "test",
        command: `kodel resume ${states.runs.paused}`,
      }),
    ]);
    // A change of a run's pipeline: its hash, the agent's summary and what differs, as `changes show` prints.
    expect(of("pipeline_change", states.runs.change)).toEqual([
      expect.objectContaining({
        hash: states.changeHash,
        source: "proposal",
        summary: "review twice, the first pass misses things",
        changes: [{ slug: "review", changes: ["work"] }],
        command: `kodel pipeline changes apply ${states.runs.change}`,
      }),
    ]);
    expect(of("proposal")).toEqual([
      expect.objectContaining({
        name: "fresh",
        proposal: "new",
        summary: "a pipeline for small fixes",
        command: "kodel pipeline proposals apply fresh",
      }),
    ]);
    expect(of("task_approval")).toEqual([
      expect.objectContaining({ key: "KDL-NEW", command: "kodel task approve KDL-NEW" }),
    ]);
    // A finished run whose task the engine did not close (tasks.on_run.mode: ask).
    expect(of("task_open", states.runs.tasked)).toEqual([
      expect.objectContaining({
        key: TASK_KEY,
        title: "close me",
        command: expect.stringContaining(`kodel task set ${TASK_KEY}`),
      }),
    ]);
    // Nothing waits in the fork or behind the orphaned command: they are not in the inbox.
    expect(items.filter((i) => i.run_id === states.runs.fork)).toEqual([]);
    expect(items.filter((i) => i.run_id === states.runs.orphan)).toEqual([]);
    expect(inbox.off).toBeUndefined();

    // A background worker the daemon saw gone, while nobody has worked the run since.
    const fork = await host.open(states.runs.fork);
    await fork?.apply({
      type: "worker_note",
      what: "gone",
      worker: `kw-${states.runs.fork}`,
      reason: "lost",
      at: 5,
    } as never);
    const again = (await call(reads, "manager_inbox")).waiting as Loose[];
    expect(again.filter((i) => i.kind === "worker_gone")).toEqual([
      expect.objectContaining({
        run_id: states.runs.fork,
        worker: `kw-${states.runs.fork}`,
        reason: "lost",
      }),
    ]);
  }, 30_000);

  test("5m9d_inbox_survives_runs_it_cannot_read", async () => {
    const runFile = (id: string, file: string) => join(states.root, ".kodel", "runs", id, file);
    const rewrite = async (id: string, change: (state: Loose) => Loose | string) => {
      const path = runFile(id, "state.json");
      const next = change(JSON.parse(await readFile(path, "utf8")));
      await writeFile(path, typeof next === "string" ? next : JSON.stringify(next));
    };
    // A newer format, a state that does not fit its format, a state changed outside kodel, a run of
    // another checkout, and a run from before pipelines were kept in versions.
    await rewrite(states.runs.gate, (state) => ({ ...state, v: 99 }));
    await rewrite(states.runs.paused, (state) => ({ ...state, pauses: "none" }));
    await rewrite(states.runs.change, (state) => ({ ...state, slug: "edited-by-hand" }));
    const metaOf = async (id: string) =>
      JSON.parse(await readFile(runFile(id, "meta.json"), "utf8")) as Loose;
    await writeFile(
      runFile(states.runs.fork, "meta.json"),
      JSON.stringify({ ...(await metaOf(states.runs.fork)), root: "/another/checkout" }),
    );
    await writeFile(
      runFile(states.runs.orphan, "meta.json"),
      JSON.stringify({ ...(await metaOf(states.runs.orphan)), v: 1 }),
    );

    const reads = createManagerReads({ host: states.reader() });
    const inbox = await call(reads, "manager_inbox");
    expect(inbox.ok).toBe(true);
    const items = inbox.waiting as Loose[];
    const rows = (id: string) => items.filter((i) => i.run_id === id);

    expect(rows(states.runs.gate)).toEqual([
      expect.objectContaining({
        kind: "unreadable",
        problem: "newer_format",
        message: expect.stringContaining("upgrade kodel"),
      }),
    ]);
    expect(rows(states.runs.paused)).toEqual([
      expect.objectContaining({
        kind: "unreadable",
        problem: "cannot_read",
        message: expect.stringContaining("pauses"),
      }),
    ]);
    expect(rows(states.runs.change)).toEqual([
      expect.objectContaining({ kind: "unreadable", problem: "modified" }),
    ]);
    // Another checkout's run is not shown, as in history_runs.
    expect(rows(states.runs.fork)).toEqual([]);
    // One marked row, never a failed answer.
    expect(rows(states.runs.orphan).every((row) => row.kind === "unreadable")).toBe(true);
    expect(rows(states.runs.orphan).length).toBeLessThanOrEqual(1);
    // The readable run is still answered.
    expect(rows(states.runs.v1)).toEqual([expect.objectContaining({ kind: "gate" })]);

    // The format-1 run was not touched by any of it.
    expect(JSON.parse(await readFile(runFile(states.runs.v1, "state.json"), "utf8")).v).toBe(1);
  }, 30_000);
});

describe("vakc the watch and the inbox over real runs", () => {
  const runFile = (id: string, file: string) => join(states.root, ".kodel", "runs", id, file);

  test("vakc_manager_watch_waits_for_what_needs_the_person", async () => {
    // TC-42 over the real store; the cursors, the cancel and two calls at once are in `manager-watch.test.ts`.
    const time = fakeTime();
    const host = states.reader();
    const reads = createManagerReads({ host, clock: time.clock, sleep: time.sleep });
    const first = await call(reads, "manager_watch", { wait_s: 0 });
    expect(first).toMatchObject({ ok: true, events: [], timed_out: true });
    expect(first.cursor).toMatch(/^m1\.[A-Za-z0-9_-]+$/);

    // The person approves the gate: the run goes on to its next step, and that is no event (D-18).
    time.onSleep(async (count) => {
      if (count !== 1) return;
      const run = await states.reader().open(states.runs.gate);
      expect((await run?.decideHuman("approve", "approved"))?.ok).toBe(true);
    });
    const moved = await call(reads, "manager_watch", { cursor: first.cursor, wait_s: 12 });
    expect(moved).toMatchObject({ ok: true, events: [], timed_out: true });

    // A run starts and comes to its gate while the watch waits: both are told, with the inbox's id.
    let started = "";
    time.sleeps.length = 0;
    time.onSleep(async (count) => {
      if (count !== 1) return;
      const made = await host.start({ pipeline: "gated", task: "another one", restart: false });
      started = made.run.runId;
      await made.run.completeStep("write", 1, "written");
    });
    const woke = await call(reads, "manager_watch", { cursor: moved.cursor, wait_s: 30 });
    expect(time.sleeps).toHaveLength(1);
    expect(woke.timed_out).toBe(false);
    expect(woke.events).toEqual([
      expect.objectContaining({ kind: "run_started", run_id: started, pipeline: "gated" }),
      expect.objectContaining({
        kind: "gate",
        id: factId("gate", monitorKey.gate(started, "approve", 1), monitorDeps),
        run_id: started,
        node_slug: "approve",
        attempt: 1,
      }),
    ]);
    // The long field of the entry is not in the event.
    expect(woke.events[1].prompt).toBeUndefined();
    time.onSleep(() => undefined);
    const inbox = (await call(reads, "manager_inbox")).waiting as Loose[];
    expect(inbox.find((i) => i.kind === "gate" && i.run_id === started)).toMatchObject({
      id: woke.events[1].id,
      prompt: "Looks fine?",
    });

    // A pipeline proposed outside a run waits for the person: an event of the kind the inbox lists.
    await host.proposePipeline({
      yaml: "name: fresh\nnodes:\n  - { slug: only, kind: agent, prompt: go }\nedges: []\n",
      summary: "s",
    });
    const proposed = await call(reads, "manager_watch", { cursor: woke.cursor, wait_s: 0 });
    expect(proposed.events).toEqual([expect.objectContaining({ kind: "proposal", name: "fresh" })]);
    // A server started again takes the cursor and has nothing more to say.
    const again = createManagerReads({
      host: states.reader(),
      clock: time.clock,
      sleep: time.sleep,
    });
    expect(await call(again, "manager_watch", { cursor: proposed.cursor })).toMatchObject({
      ok: true,
      events: [],
    });
    expect(await call(again, "manager_watch", { cursor: "w000000000000-1" })).toMatchObject({
      ok: false,
      code: "INVALID_CURSOR",
    });
  }, 60_000);

  test("vakc_inbox_waits_for_the_journal_line_of_a_pause", async () => {
    // TC-40, the pause: the state is written before the journal, so the line may be on its way.
    const path = runFile(states.runs.paused, "journal.jsonl");
    const lines = (await readFile(path, "utf8")).split("\n").filter((l) => l.trim() !== "");
    const last = lines.at(-1) ?? "";
    const record = JSON.parse(last) as JournalRecord;
    expect(record.event).toBe("run_paused");
    await writeFile(path, `${lines.slice(0, -1).join("\n")}\n`);
    const pauses = (inbox: Record<string, Loose>) =>
      (inbox.waiting as Loose[]).filter((i) => i.run_id === states.runs.paused);

    // The line does not come: the call waits three seconds at most and answers without the pause.
    const time = fakeTime();
    const make = () =>
      createManagerReads({ host: states.reader(), clock: time.clock, sleep: time.sleep });
    const without = await call(make(), "manager_inbox");
    expect(without.ok).toBe(true);
    expect(pauses(without)).toEqual([]);
    expect(without.off.runs).toContain("the pause is not in the journal yet");
    expect(time.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(3_000);
    expect(time.sleeps.length).toBeGreaterThan(0);
    // The gates of the other runs are answered all the same.
    expect((without.waiting as Loose[]).some((i) => i.run_id === states.runs.gate)).toBe(true);

    // The line comes during the wait: the pause is listed, with the id of its line.
    time.sleeps.length = 0;
    time.onSleep(async (count) => {
      if (count === 2) await writeFile(path, `${await readFile(path, "utf8")}${last}\n`);
    });
    const withLine = await call(make(), "manager_inbox");
    expect(time.sleeps).toHaveLength(2);
    const id = factId(
      "paused",
      monitorKey.paused(states.runs.paused, "test", String(record.reason), record.seq),
      monitorDeps,
    );
    expect(pauses(withLine)).toEqual([expect.objectContaining({ kind: "paused", id })]);
    expect(withLine.off?.runs).toBeUndefined();
    // A source of its own over the same disk gives the pause that id.
    const look = await createEventSource({ project: "", host: states.reader() }).look();
    expect(look.parts.runs.facts.find((f) => f.kind === "paused")?.id).toBe(id);
    // With nothing unconfirmed a call does not wait.
    time.sleeps.length = 0;
    time.onSleep(() => undefined);
    await call(make(), "manager_inbox");
    expect(time.sleeps).toEqual([]);
  }, 60_000);

  test("vakc_watch_and_inbox_write_nothing", async () => {
    // TC-8, the server's half: a gate, a task that waits for approval, a dead session, a run of
    // format 1 and a run that cannot be read; after the watch and the inbox every byte is as it was.
    const state = runFile(states.runs.change, "state.json");
    await writeFile(
      state,
      JSON.stringify({ ...JSON.parse(await readFile(state, "utf8")), slug: "edited-by-hand" }),
    );
    const host = states.reader({ runTaskLink: askLink });
    const dead = {
      id: "a_0mx0dhy00_k3p9",
      name: `kw-${states.runs.fork}`,
      mode: "pipes",
      status: { state: "exited" },
    } as SessionListEntry;
    const sessions = {
      list: async () => [dead],
      status(): never {
        throw new Error("status() settles a record: a reader must not call it");
      },
      wait(): never {
        throw new Error("wait() settles a record: a reader must not call it");
      },
    };
    const reads = createManagerReads({
      host,
      tasks,
      source: async () =>
        createEventSource({
          project: states.root,
          host,
          tasks,
          agents: sessionAgents({
            sessions,
            runOf: runOfName,
            statusOf,
            processes: { rows: () => [{ pid: 1, pgid: 1, state: "S", started: "x" }] },
          }),
          stalledAfterS: 1_800,
        }),
    });
    const before = await snapshotAll(tmp);

    const inbox = await call(reads, "manager_inbox");
    expect(inbox.ok).toBe(true);
    const kindsOf = (runId: string) =>
      (inbox.waiting as Loose[]).filter((i) => i.run_id === runId).map((i) => i.kind);
    expect(kindsOf(states.runs.gate)).toEqual(["gate"]);
    expect(kindsOf(states.runs.v1)).toEqual(["gate"]);
    expect(kindsOf(states.runs.change)).toEqual(["unreadable"]);
    expect(kindsOf(states.runs.fork)).toEqual(["worker_gone"]);
    expect((inbox.waiting as Loose[]).map((i) => i.kind)).toContain("task_approval");

    const start = await call(reads, "manager_watch", {});
    expect(await call(reads, "manager_watch", { cursor: start.cursor, wait_s: 1 })).toMatchObject({
      ok: true,
      events: [],
      timed_out: true,
    });
    // A cursor that was given nothing: the watch tells everything that waits, and still writes nothing.
    const nothing = encodeCursorBase(
      emptyMonitorBase(states.root, Date.now(), monitorDeps),
      monitorDeps,
    );
    const all = await call(reads, "manager_watch", { cursor: nothing });
    expect(all.ok).toBe(true);
    expect((all.events as Loose[]).map((e) => e.id)).toEqual(
      expect.arrayContaining((inbox.waiting as Loose[]).map((i) => i.id)),
    );

    expect(await snapshotAll(tmp)).toEqual(before);
    expect(JSON.parse(await readFile(runFile(states.runs.v1, "state.json"), "utf8")).v).toBe(1);
  }, 60_000);
});

describe("5m9d reading changes nothing", () => {
  test("5m9d_manager_read_tools_only_read", async () => {
    const host = states.reader({ runTaskLink: askLink });
    const reads = createManagerReads({ host, tasks });
    const service = new PipelineService(host);
    const before = await snapshotAll(tmp);

    const answers: Record<string, Loose>[] = [];
    answers.push(await call(reads, "manager_inbox"));
    const cursor = (await call(reads, "manager_watch", {})).cursor as string;
    answers.push(await call(reads, "manager_watch", { cursor }));
    for (const runId of Object.values(states.runs)) {
      answers.push(await call(reads, "manager_run_report", { run_id: runId }));
      answers.push(await call(reads, "manager_gate_changes", { run_id: runId }));
      // The reads a `--read-only` server has besides: the pipelines and the history.
      await invokeTool(service, "pipeline_resolve", { pipeline: "gated", run_id: runId });
      for (const tool of HISTORY_TOOLS) {
        await invokeHistoryTool(service, tool.name, {
          ...(tool.name === "history_stats" ? { pipeline: "gated" } : {}),
          ...(tool.name === "history_run_details" || tool.name === "history_agent_log"
            ? { run_id: runId }
            : {}),
          ...(tool.name === "history_agent_log" ? { node: "write", attempt: 1 } : {}),
        });
      }
    }
    await invokeTool(service, "pipeline_list", {});
    await invokeTool(service, "pipeline_docs", {});
    await invokeTool(service, "pipeline_plan", { pipeline: "gated", task: "x" });
    expect(answers.every((answer) => answer.ok === true)).toBe(true);

    // The whole run folders (state, journal, served/, snapshots), the proposals, the integrity
    // records, the git refs, index and working tree: byte for byte, with their times.
    expect(await snapshotAll(tmp)).toEqual(before);
    // The orphaned work was not taken over, the claim not renewed, the format-1 run still format 1.
    const orphan = await (await host.open(states.runs.orphan))?.state();
    expect(orphan?.active[0]).toMatchObject({ node: "slow", phase: "engine", owner: "ghost:1" });
    const v1 = JSON.parse(
      await readFile(join(states.root, ".kodel", "runs", states.runs.v1, "state.json"), "utf8"),
    );
    expect(v1.v).toBe(1);

    // The run report names what the history knows, and the changes say why when they cannot be told.
    const report = await call(reads, "manager_run_report", { run_id: states.runs.gate });
    expect(report).toMatchObject({
      run_id: states.runs.gate,
      pipeline: "gated",
      status: "running",
      nodes: [
        { node: "write", gate: false, attempts: 1 },
        { node: "approve", gate: true, attempts: 1 },
      ],
    });
    const changes = await call(reads, "manager_gate_changes", { run_id: states.runs.gate });
    expect(changes).toMatchObject({
      kind: "changes",
      gates: [{ node_slug: "approve", attempt: 1 }],
    });
    expect(await call(reads, "manager_run_report", { run_id: "r_0zzzzzzzz_zzzz" })).toMatchObject({
      ok: false,
      code: "UNKNOWN_RUN",
    });
  }, 60_000);
});

describe("5m9d the answers of a worker", () => {
  test("5m9d_worker_done_answer_names_no_task_update", async () => {
    const served = (servedTools?: readonly string[]) =>
      new LocalPipelineHost({
        root: states.root,
        heartbeatMs: 0,
        integrityDir: states.integrityDir,
        runTaskLink: askLink,
        ...(servedTools === undefined ? {} : { servedTools }),
      });
    const done = async (host: LocalPipelineHost) => {
      const run = await host.open(states.runs.tasked);
      const step = await run?.nextStep({ serve: {} });
      return step !== undefined && "done" in step ? (step.tell_the_person ?? "") : "";
    };
    // A worker's server does not serve task_update: the person closes the task.
    const worker = await done(served(ROLE_TOOLS.worker));
    expect(worker).toContain(`task ${TASK_KEY}`);
    expect(worker).toContain("tell the person the task is still open");
    expect(worker).toContain("kodel task set");
    expect(worker).not.toContain("task_update");
    expect(worker).not.toContain("task_schema");
    // A server that serves it says what it always said.
    for (const host of [served(), served([...ROLE_TOOLS.worker, "task_update"])]) {
      const text = await done(host);
      expect(text).toContain("call task_update with the done status");
    }
  }, 30_000);
});

describe("tne3n the inbox after a cancel", () => {
  test("tne3n_inbox_does_not_list_a_canceled_run_as_waiting", async () => {
    const host = states.reader({ runTaskLink: askLink });
    const reads = createManagerReads({ host, tasks });
    const ids = [states.runs.gate, states.runs.paused, states.runs.change, states.runs.v1];
    const before = (await call(reads, "manager_inbox")).waiting as Loose[];
    // Each of them waits for a person before the cancel.
    for (const id of ids) expect(before.some((i) => i.run_id === id)).toBe(true);
    for (const id of ids) {
      const decision = await (await host.open(id))?.cancel({ reason: "not wanted" });
      expect(decision?.ok).toBe(true);
    }
    const inbox = await call(reads, "manager_inbox");
    expect(inbox.ok).toBe(true);
    const after = inbox.waiting as Loose[];
    for (const id of ids) {
      expect(
        after.filter(
          (i) =>
            i.run_id === id &&
            ["gate", "paused", "pipeline_change", "worker_gone"].includes(i.kind),
        ),
      ).toEqual([]);
    }
    // What else waits is still there.
    expect(after.some((i) => i.kind === "task_open" && i.run_id === states.runs.tasked)).toBe(true);
  }, 30_000);
});
