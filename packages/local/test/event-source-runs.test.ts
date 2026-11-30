/**
 * The event source over a real store (TASK-VAKC): the project of `helpers/run-states.ts`, made with the
 * real host, looked at as `kodel monitor` looks at it. What waits is seen with the ids the contract
 * fixes, a write in flight gives no false event, and a new wait never has the id of an old one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  factId,
  type JournalRecord,
  MONITOR_LIMITS,
  type MonitorFact,
  monitorKey,
  parsePipeline,
  runEndedId,
  runStartedId,
  type Task,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import {
  createEventSource,
  type EventSourceDeps,
  LocalHost,
  LocalPipelineHost,
  monitorDeps,
  projectPlace,
} from "../src";
import { consumer, kinds } from "./helpers/fake-events";
import { askLink, makeStates, type States, snapshotAll, TASK_KEY } from "./helpers/run-states";

let tmp: string;
let states: States;

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-events-")));
  states = await makeStates(tmp);
}, 60_000);
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const runFile = (id: string, file: string) => join(states.root, ".kodel", "runs", id, file);
const journalOf = async (id: string) =>
  (await readFile(runFile(id, "journal.jsonl"), "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as JournalRecord);
const of = (events: readonly MonitorFact[], kind: string, runId?: string) =>
  events.filter((e) => e.kind === kind && (runId === undefined || e.run_id === runId));

/** A source over the project; the confirming read does not wait, and tells the test it was asked for. */
function sourceOf(more: Partial<EventSourceDeps> = {}) {
  const sleeps: number[] = [];
  const hooks = { onSleep: async () => {} };
  const source = createEventSource({
    project: states.root,
    host: states.reader({ runTaskLink: askLink }),
    sleep: async (ms) => {
      sleeps.push(ms);
      await hooks.onSleep();
    },
    ...more,
  });
  return { source, sleeps, hooks };
}

/** Take the pause of the paused run out of its journal, as a crash between the two writes leaves it. */
async function cutPauseLine(): Promise<{ line: string; record: JournalRecord }> {
  const path = runFile(states.runs.paused, "journal.jsonl");
  const lines = (await readFile(path, "utf8")).split("\n").filter((l) => l.trim() !== "");
  const last = lines.at(-1) ?? "";
  const record = JSON.parse(last) as JournalRecord;
  if (record.event !== "run_paused") throw new Error(`the journal ends with ${record.event}`);
  await writeFile(path, `${lines.slice(0, -1).join("\n")}\n`);
  return { line: last, record };
}
const appendLine = async (line: string) => {
  const path = runFile(states.runs.paused, "journal.jsonl");
  await writeFile(path, `${await readFile(path, "utf8")}${line}\n`);
};

describe("vakc the event source over real runs", () => {
  test("vakc_source_sees_what_waits", async () => {
    const host = states.reader({ runTaskLink: askLink });
    await host.proposePipeline({
      yaml: "name: fresh\nnodes:\n  - { slug: only, kind: agent, prompt: go }\nedges: []\n",
      summary: "a pipeline for small fixes",
    });
    const open: Task = {
      key: TASK_KEY,
      title: "close me",
      status: "in progress",
      state: "progress",
      runs: [],
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    let task = open;
    const waiting: TaskSummary = {
      key: "KDL-NEW",
      title: "made by an agent",
      status: "todo",
      state: "todo",
      needs_approval: true,
    };
    const tasks: NonNullable<EventSourceDeps["tasks"]> = {
      list: async () => ({ tasks: [waiting], truncated: false, problems: [] }),
      get: async (key) => (key === TASK_KEY ? task : undefined),
    };
    const { source, sleeps } = sourceOf({ host, tasks });
    const watch = consumer(source);
    const first = await watch.look();
    const { events } = first;
    const pauseLine = (await journalOf(states.runs.paused)).findLast(
      (r) => r.event === "run_paused",
    );
    const proposedLine = (await journalOf(states.runs.change)).findLast(
      (r) => r.event === "pipeline_change_proposed",
    );

    expect(of(events, "gate", states.runs.gate)).toEqual([
      expect.objectContaining({
        id: factId("gate", monitorKey.gate(states.runs.gate, "approve", 1), monitorDeps),
        pipeline: "gated",
        node_slug: "approve",
        attempt: 1,
        prompt: "Looks fine?",
        command: expect.stringContaining(`kodel gate approve|reject ${states.runs.gate}`),
        part: "runs",
      }),
    ]);
    // The open run of format 1 is read through its codec like any other.
    expect(of(events, "gate", states.runs.v1)).toEqual([
      expect.objectContaining({ node_slug: "approve", attempt: 1 }),
    ]);
    expect(of(events, "paused", states.runs.paused)).toEqual([
      expect.objectContaining({
        id: factId(
          "paused",
          monitorKey.paused(states.runs.paused, "test", "consecutive", pauseLine?.seq),
          monitorDeps,
        ),
        node_slug: "test",
        command: `kodel resume ${states.runs.paused}`,
        at: new Date(pauseLine?.ts ?? 0).toISOString(),
      }),
    ]);
    expect(of(events, "pipeline_change", states.runs.change)).toEqual([
      expect.objectContaining({
        id: factId(
          "pipeline_change",
          monitorKey.pipeline_change(states.runs.change, states.changeHash, proposedLine?.seq),
          monitorDeps,
        ),
        hash: states.changeHash,
        source: "proposal",
        summary: "review twice, the first pass misses things",
        command: `kodel pipeline changes apply ${states.runs.change}`,
      }),
    ]);
    expect(of(events, "proposal")).toEqual([
      expect.objectContaining({ name: "fresh", command: "kodel pipeline proposals apply fresh" }),
    ]);
    expect(of(events, "task_approval")).toEqual([
      expect.objectContaining({ key: "KDL-NEW", part: "tracker" }),
    ]);
    // A finished run whose task the engine did not close (tasks.on_run.mode: ask).
    expect(of(events, "task_open", states.runs.tasked)).toEqual([
      expect.objectContaining({
        id: factId("task_open", monitorKey.task_open(states.runs.tasked, TASK_KEY), monitorDeps),
        key: TASK_KEY,
        title: "close me",
      }),
    ]);
    // Nothing waits in the fork or behind the orphaned command.
    const waits = events.filter((e) => !e.kind.startsWith("run_"));
    expect(waits.filter((e) => e.run_id === states.runs.fork)).toEqual([]);
    expect(waits.filter((e) => e.run_id === states.runs.orphan)).toEqual([]);
    expect(of(events, "unreadable")).toEqual([]);
    expect(sleeps).toEqual([]);

    // The same disk a moment later is no event, and neither is it for a second source with the cursor.
    expect((await watch.look()).events).toEqual([]);
    const other = sourceOf({ host: states.reader({ runTaskLink: askLink }), tasks });
    const opened = other.source.open(first.cursor);
    if (!opened.ok) throw new Error(opened.why);
    expect((await consumer(other.source, opened.base).look()).events).toEqual([]);

    // A state changed outside kodel, one that does not fit its format, one of a newer format.
    const rewrite = async (id: string, change: (state: Record<string, unknown>) => unknown) => {
      const path = runFile(id, "state.json");
      await writeFile(path, JSON.stringify(change(JSON.parse(await readFile(path, "utf8")))));
    };
    await rewrite(states.runs.change, (state) => ({ ...state, slug: "edited-by-hand" }));
    await rewrite(states.runs.paused, (state) => ({ ...state, pauses: "none" }));
    await rewrite(states.runs.gate, (state) => ({ ...state, v: 99 }));
    // A pipeline file edited by hand: a change of the run that stands on it.
    await writeFile(
      join(states.root, ".kodel", "pipelines", "fork.yaml"),
      (await readFile(join(states.root, ".kodel", "pipelines", "fork.yaml"), "utf8")).replace(
        "prompt: left",
        "prompt: left with care",
      ),
    );
    // The task of the finished run is closed.
    task = { ...open, state: "done", status: "done" };

    const broken = await watch.look();
    const unreadable = of(broken.events, "unreadable");
    expect(unreadable.map((e) => [e.run_id, e.problem]).sort()).toEqual(
      [
        [states.runs.change, "modified"],
        [states.runs.paused, "cannot_read"],
        [states.runs.gate, "newer_format"],
      ].sort(),
    );
    expect(of(unreadable, "unreadable", states.runs.change)[0]?.command).toBe(
      `kodel ack ${states.runs.change}`,
    );
    // The changed state was read twice before it was told.
    expect(sleeps).toEqual([MONITOR_LIMITS.confirmMs]);
    expect(broken.look.parts.tracker.facts.map((f) => f.kind)).toEqual(["task_approval"]);
    // The edit of the file is told once it rests: at the second look that sees the same text.
    expect(of(broken.events, "pipeline_change")).toEqual([]);
    expect(broken.look.unconfirmed.map((u) => [u.fact.kind, u.fact.run_id])).toEqual([
      ["pipeline_change", states.runs.fork],
    ]);
    const rested = await watch.look();
    expect(rested.events).toEqual([
      expect.objectContaining({
        kind: "pipeline_change",
        run_id: states.runs.fork,
        source: "file",
        command: `kodel pipeline changes apply ${states.runs.fork}`,
      }),
    ]);
    expect((await watch.look()).events).toEqual([]);
    expect(sleeps).toEqual([MONITOR_LIMITS.confirmMs]);
  }, 60_000);

  test("vakc_source_writes_nothing", async () => {
    // AC-14 at the source: looks, a confirming read and a cursor leave every byte under the project
    // and the hash store as they were.
    const { source } = sourceOf();
    const path = runFile(states.runs.change, "state.json");
    await writeFile(
      path,
      JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), slug: "edited-by-hand" }),
    );
    const before = await snapshotAll(tmp);
    const watch = consumer(source);
    const first = await watch.look();
    expect(kinds(first.events)).toContain("unreadable");
    await watch.look({ runs: [states.runs.gate] });
    await watch.look("tasks");
    await watch.look();
    expect(await snapshotAll(tmp)).toEqual(before);
  }, 60_000);

  test("vakc_write_races_give_no_false_events", async () => {
    const { source, sleeps, hooks } = sourceOf();
    const watch = consumer(source, "now");
    // The state has the pause and the journal does not have its line yet: the engine writes the
    // state first. Nothing is told until the line is there.
    const cut = await cutPauseLine();
    const before = await watch.look();
    expect(of(before.look.parts.runs.facts, "paused")).toEqual([]);
    expect(before.look.unconfirmed.map((u) => u.fact.kind)).toEqual(["paused"]);
    await appendLine(cut.line);
    const after = await watch.look();
    // The first look was the base of the watch, and it did not hold the pause: it is an event now,
    // with the id the journal line gives.
    expect(after.events).toEqual([
      expect.objectContaining({
        kind: "paused",
        id: factId(
          "paused",
          monitorKey.paused(states.runs.paused, "test", "consecutive", cut.record.seq),
          monitorDeps,
        ),
      }),
    ]);
    expect((await watch.look()).events).toEqual([]);

    // A state that reads as changed outside kodel and is as kodel wrote it a second later: a write in
    // flight, never an event.
    const path = runFile(states.runs.change, "state.json");
    const written = await readFile(path, "utf8");
    await writeFile(path, JSON.stringify({ ...JSON.parse(written), slug: "half-written" }));
    hooks.onSleep = async () => {
      await writeFile(path, written);
    };
    const racing = await watch.look();
    expect(racing.events).toEqual([]);
    expect(sleeps).toEqual([MONITOR_LIMITS.confirmMs]);
    expect(of(racing.look.parts.runs.facts, "unreadable")).toEqual([]);

    // Changed and left so: told after the confirming read, once.
    hooks.onSleep = async () => {};
    await writeFile(path, JSON.stringify({ ...JSON.parse(written), slug: "edited-by-hand" }));
    const changed = await watch.look();
    expect(changed.events).toEqual([
      expect.objectContaining({
        kind: "unreadable",
        run_id: states.runs.change,
        problem: "modified",
      }),
    ]);
    expect(sleeps).toEqual([MONITOR_LIMITS.confirmMs, MONITOR_LIMITS.confirmMs]);
    expect((await watch.look()).events).toEqual([]);
    expect(sleeps).toHaveLength(2);
  }, 60_000);

  test("vakc_a_pause_without_its_journal_line_still_wakes", async () => {
    let ahead = 0;
    const { source } = sourceOf({ now: () => Date.now() + ahead });
    const cut = await cutPauseLine();
    const watch = consumer(source, "now");
    // The line never comes (a crash between the two writes). While the state file is young the
    // pause is not a fact: the line may still be on its way.
    const young = await watch.look();
    expect(young.look.unconfirmed).toEqual([
      expect.objectContaining({ why: expect.stringContaining("journal") }),
    ]);
    ahead = MONITOR_LIMITS.pauseFallbackMs - 5_000;
    expect((await watch.look()).events).toEqual([]);
    // A minute after the state was written the pause is told, by the key that has no line.
    ahead = MONITOR_LIMITS.pauseFallbackMs + 1_000;
    const told = await watch.look();
    expect(told.events).toEqual([
      expect.objectContaining({
        kind: "paused",
        run_id: states.runs.paused,
        id: factId(
          "paused",
          monitorKey.paused(states.runs.paused, "test", "consecutive"),
          monitorDeps,
        ),
      }),
    ]);
    expect(told.events[0]?.id).not.toBe(
      factId(
        "paused",
        monitorKey.paused(states.runs.paused, "test", "consecutive", cut.record.seq),
        monitorDeps,
      ),
    );
    expect(told.look.unconfirmed).toEqual([]);
    expect((await watch.look()).events).toEqual([]);
    // Another process, a minute on, gives the same id.
    const other = sourceOf({ now: () => Date.now() + ahead });
    const again = (await other.source.look()).parts.runs.facts;
    expect(of(again, "paused")[0]?.id).toBe(told.events[0]?.id);
  }, 60_000);

  test("vakc_a_late_pause_line_gives_one_id", async () => {
    for (const late of [4_000, 30_000]) {
      let ahead = 0;
      const { source } = sourceOf({ now: () => Date.now() + ahead });
      const cut = await cutPauseLine();
      const watch = consumer(source, "now");
      const ids: string[] = [];
      for (let at = 0; at < late; at += 2_000) {
        ahead = at;
        ids.push(...(await watch.look()).events.map((e) => e.id));
      }
      expect(ids).toEqual([]);
      // The line reaches the journal: one event, with the id that has its number.
      await appendLine(cut.line);
      ahead = late;
      const withSeq = factId(
        "paused",
        monitorKey.paused(states.runs.paused, "test", "consecutive", cut.record.seq),
        monitorDeps,
      );
      expect((await watch.look()).events.map((e) => e.id)).toEqual([withSeq]);
      // Long after, nothing more: the fallback id was never given.
      ahead = MONITOR_LIMITS.pauseFallbackMs * 3;
      expect((await watch.look()).events).toEqual([]);
    }
  }, 60_000);

  test("vakc_a_pipeline_being_edited_wakes_once", async () => {
    let at = Date.now();
    const { source } = sourceOf({ now: () => at });
    const watch = consumer(source, "now");
    await watch.look();
    const path = join(states.root, ".kodel", "pipelines", "gated.yaml");
    const text = await readFile(path, "utf8");
    const events: MonitorFact[] = [];
    // Five saves in twenty seconds, a safety look every five.
    for (let save = 1; save <= 5; save++) {
      await writeFile(path, text.replace("prompt: ship it", `prompt: ship it draft ${save}`));
      at += MONITOR_LIMITS.safetyMs;
      events.push(...(await watch.look()).events);
    }
    expect(events).toEqual([]);
    for (let look = 0; look < 4; look++) {
      at += MONITOR_LIMITS.safetyMs;
      events.push(...(await watch.look()).events);
    }
    expect(events).toEqual([
      expect.objectContaining({
        kind: "pipeline_change",
        run_id: states.runs.gate,
        source: "file",
      }),
    ]);
  }, 60_000);

  test("vakc_run_start_and_end_are_always_reported", async () => {
    // TC-60: the runs are made, moved and ended by the real engine; the source only looks.
    // The store is the project's own, kept as a store that several checkouts share keeps it: each
    // run records the checkout that made it.
    const dataDir = join(states.root, ".kodel");
    const clone = join(tmp, "clone");
    execFileSync("git", ["clone", "-q", states.root, clone], { stdio: "ignore" });
    const checkout = (root: string) =>
      new LocalPipelineHost({
        root,
        heartbeatMs: 0,
        integrityDir: states.integrityDir,
        isOwnerAlive: () => false,
        runTaskLink: askLink,
        storage: { ...projectPlace(dataDir), checkoutRoot: root },
      });
    const host = checkout(states.root);
    const known = new Map<string, Task>();
    for (const key of ["KDL-TWO", "KDL-FAR"]) {
      known.set(key, {
        key,
        title: `the task ${key}`,
        status: "in progress",
        state: "progress",
        runs: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
    }
    const tasks: NonNullable<EventSourceDeps["tasks"]> = {
      list: async () => ({ tasks: [], truncated: false, problems: [] }),
      get: async (key) => known.get(key),
    };
    const { source } = sourceOf({ host, tasks });
    const watch = consumer(source, "now");
    expect((await watch.look()).events).toEqual([]);

    // Two runs start, one of them for a task: one `run_started` each.
    const plain = await host.start({ pipeline: "change", task: "no task here", restart: false });
    const tasked = await host.start({
      pipeline: "tasked",
      task: "for the second task",
      restart: false,
      task_key: "KDL-TWO",
    });
    const gated = await host.start({ pipeline: "gated", task: "to be canceled", restart: false });
    const started = (await watch.look()).events;
    expect(kinds(started)).toEqual(["run_started", "run_started", "run_started"]);
    expect(of(started, "run_started", tasked.run.runId)).toEqual([
      expect.objectContaining({
        id: runStartedId(tasked.run.runId, monitorDeps),
        pipeline: "tasked",
        task_key: "KDL-TWO",
        title: "the task KDL-TWO",
        part: "runs",
      }),
    ]);
    const bare = of(started, "run_started", plain.run.runId)[0];
    expect(bare).toMatchObject({ pipeline: "change" });
    expect(bare).not.toHaveProperty("task_key");
    expect(bare).not.toHaveProperty("title");

    // A run of another checkout of the same store: nothing, at its start or at its end.
    const far = await checkout(clone).start({
      pipeline: "tasked",
      task: "made elsewhere",
      restart: false,
      task_key: "KDL-FAR",
    });
    const farMeta = (await host.runSummaries()).find((r) => r.meta.runId === far.run.runId)?.meta;
    expect(farMeta === undefined ? undefined : host.foreignRootOf(farMeta)).toBe(clone);
    // A run goes on to its next step: no event.
    await plain.run.completeStep("write", 1, "written");
    expect((await plain.run.state()).active.map((v) => v.node)).toEqual(["review"]);
    expect((await watch.look()).events).toEqual([]);

    // Four ends between two looks: completed (its task is left to the person), failed, canceled
    // by the engine's own cancel, and the other checkout's run.
    await tasked.run.completeStep("only", 1, "done");
    expect((await tasked.run.state()).status).toBe("completed");
    await far.run.completeStep("only", 1, "done");
    expect((await far.run.state()).status).toBe("completed");
    expect((await (await host.open(gated.run.runId))?.cancel())?.ok).toBe(true);
    expect((await gated.run.state()).status).toBe("canceled");
    // A run ends `failed` when a branch of a fork dies; the validator lets no pipeline file say
    // that, so the edge that would catch the failure is taken out of the parsed one.
    const routed = parsePipeline(
      [
        "name: doomed",
        "nodes:",
        "  - { slug: plan, kind: agent, prompt: plan }",
        "  - { slug: a, kind: agent, prompt: a }",
        "  - slug: c",
        "    kind: command",
        '    command: node -e "process.exit(1)"',
        "  - { slug: merge, kind: agent, prompt: merge, join: all }",
        "edges:",
        "  - { from: plan, to: a }",
        "  - { from: plan, to: c }",
        "  - { from: a, to: merge }",
        "  - { from: c, to: merge }",
        "  - { from: c, to: merge, when: failed }",
        "",
      ].join("\n"),
    );
    const doomed = new LocalHost(
      { ...routed, edges: routed.edges.filter((e) => !(e.from === "c" && e.when === "failed")) },
      { root: states.root, heartbeatMs: 0, integrityDir: states.integrityDir },
    );
    const dead = await doomed.start("doomed work");
    await dead.run.completeStep("plan", 1, "planned");
    await dead.run.waitForRest(20_000, "c");
    await dead.run.completeStep("a", 1, "done");
    await dead.run.waitForRest(20_000);
    expect((await dead.run.state()).status).toBe("failed");

    const ended = (await watch.look()).events;
    const about = (runId: string) => kinds(ended.filter((e) => e.run_id === runId));
    expect(about(tasked.run.runId).sort()).toEqual(["run_completed", "task_open"]);
    expect(about(gated.run.runId)).toEqual(["run_canceled"]);
    // The failed run started and ended between two looks: both are told, the start first.
    expect(about(dead.run.runId)).toEqual(["run_started", "run_failed"]);
    expect(about(far.run.runId)).toEqual([]);
    expect(about(plain.run.runId)).toEqual([]);
    expect(ended).toHaveLength(5);
    expect(of(ended, "run_completed", tasked.run.runId)[0]).toMatchObject({
      id: runEndedId(tasked.run.runId, "completed", monitorDeps),
      task_key: "KDL-TWO",
      title: "the task KDL-TWO",
    });
    expect(of(ended, "task_open")).toEqual([
      expect.objectContaining({
        id: factId("task_open", monitorKey.task_open(tasked.run.runId, "KDL-TWO"), monitorDeps),
        run_id: tasked.run.runId,
        key: "KDL-TWO",
        part: "tracker",
      }),
    ]);
    expect(of(ended, "run_failed")[0]?.id).toBe(runEndedId(dead.run.runId, "failed", monitorDeps));
    expect(of(ended, "run_canceled")[0]?.id).toBe(
      runEndedId(gated.run.runId, "canceled", monitorDeps),
    );

    // A second look repeats nothing, and neither does a new process with the cursor.
    expect((await watch.look()).events).toEqual([]);
    const fresh = consumer(sourceOf({ host: checkout(states.root), tasks }).source, watch.base());
    expect((await fresh.look()).events).toEqual([]);
  }, 90_000);

  test("vakc_a_new_wait_never_reuses_an_id", async () => {
    const host = states.reader({ runTaskLink: askLink });
    const { source } = sourceOf({ host });
    const watch = consumer(source);
    const first = (await watch.look()).events;

    // A gate at a new attempt.
    const gate = await host.open(states.runs.gate);
    await gate?.decideHuman("approve", "rejected", "not yet");
    await gate?.completeStep("write", 2, "written again");
    // A change of the pipeline dropped and proposed again with the very same text.
    const changed = await host.open(states.runs.change);
    const pinned = await changed?.pendingChange();
    await changed?.discardProposal();
    const dropped = (await watch.look()).events;
    await changed?.proposeChange({
      yaml: pinned?.text ?? "",
      summary: "review twice, the first pass misses things",
    });
    // A run for the same task again: a new run.
    const started = await host.start({
      pipeline: "tasked",
      task: "a task for tasked",
      restart: true,
      task_key: TASK_KEY,
    });

    const second = (await watch.look()).events;
    const idOf = (events: readonly MonitorFact[], kind: string, runId: string) =>
      of(events, kind, runId).map((e) => e.id);
    const gateIds = [
      idOf(first, "gate", states.runs.gate),
      idOf([...dropped, ...second], "gate", states.runs.gate),
    ];
    expect(gateIds.map((ids) => ids.length)).toEqual([1, 1]);
    expect(gateIds[1]).not.toEqual(gateIds[0]);
    expect(of([...dropped, ...second], "gate", states.runs.gate)[0]?.attempt).toBe(2);

    const changeIds = [
      idOf(first, "pipeline_change", states.runs.change),
      idOf(second, "pipeline_change", states.runs.change),
    ];
    expect(changeIds.map((ids) => ids.length)).toEqual([1, 1]);
    expect(changeIds[1]).not.toEqual(changeIds[0]);
    expect(of(second, "pipeline_change", states.runs.change)[0]?.hash).toBe(states.changeHash);

    expect(idOf(second, "run_started", started.run.runId)).toHaveLength(1);
    expect(idOf(second, "run_started", started.run.runId)).not.toEqual(
      idOf(first, "run_started", states.runs.tasked),
    );

    // A run that stopped being readable, was mended, and broke the same way after it went on.
    const path = runFile(states.runs.orphan, "state.json");
    const good = await readFile(path, "utf8");
    await writeFile(path, JSON.stringify({ ...JSON.parse(good), pauses: "none" }));
    const brokenOnce = idOf((await watch.look()).events, "unreadable", states.runs.orphan);
    await writeFile(path, good);
    expect((await watch.look()).events).toEqual([]);
    await writeFile(path, JSON.stringify({ ...JSON.parse(good), pauses: "none", trail: [] }));
    const brokenTwice = idOf((await watch.look()).events, "unreadable", states.runs.orphan);
    expect([brokenOnce.length, brokenTwice.length]).toEqual([1, 1]);
    expect(brokenTwice).not.toEqual(brokenOnce);
    expect(kinds(dropped)).not.toContain("pipeline_change");
  }, 60_000);
});
