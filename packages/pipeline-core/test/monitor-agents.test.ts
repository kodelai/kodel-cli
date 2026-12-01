/**
 * The agent facts of the event source (TASK-VAKC): the daemon's rules asked by a reader that acts on
 * nothing, with the ids the contract fixes.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type AgentFactsOptions,
  type AgentRunView,
  agentFacts,
  factId,
  type JournalRecord,
  MONITOR_LIMITS,
  type MonitorFact,
  monitorKey,
  monitorLine,
  redactText,
} from "../src";
import {
  decisionOf,
  NOT_MOVING_MS,
  planServe,
  type ServeRunView,
  type ServeWorkerView,
} from "../src/serve";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const NOW = 10_000_000;
const R = "r_0mx0dhxwy_xwk7";
const SESSION = "a_0mx0dhy00_k3p9";
const AGAIN = "a_0mx0dhz00_p1q2";

function build(lines: Partial<JournalRecord>[]): JournalRecord[] {
  return lines.map((l, i) => ({
    v: 2,
    seq: i + 1,
    ts: 1_000 + (i + 1) * 1_000,
    event: "node_entered",
    ...l,
  })) as JournalRecord[];
}
const gateWaiting = build([
  { event: "run_started" },
  { event: "node_entered", node: "plan" },
  { event: "gate_waiting", node: "g" },
]);
/** Waited at a gate (ts 4000), decided at `decidedAt` (seq 4). */
const gateDecided = (decidedAt = 5_000) =>
  build([
    { event: "run_started" },
    { event: "node_entered", node: "plan" },
    { event: "gate_waiting", node: "g" },
    { event: "gate_decided", node: "g", decision: "approved", ts: decidedAt },
  ]);

const worker = (over: Partial<ServeWorkerView> = {}): ServeWorkerView => ({
  id: SESSION,
  name: `kw-${R}`,
  state: "running",
  label: "running",
  started: 0,
  sessionId: "s-1",
  resumed: [],
  resumes: 0,
  ...over,
});
const run = (over: Partial<ServeRunView> = {}): ServeRunView => ({
  runId: R,
  status: "running",
  canNote: true,
  waitsForPerson: false,
  noted: [],
  ...over,
});
const view = (
  over: Partial<ServeRunView> = {},
  more: Partial<AgentRunView> = {},
): AgentRunView => ({ run: run(over), pipeline: "dev", ...more });
const options = (over: Partial<AgentFactsOptions> = {}): AgentFactsOptions => ({
  sha256,
  now: NOW,
  stalledAfterS: 1800,
  processesVisible: true,
  ...over,
});
const facts = (views: AgentRunView[], over: Partial<AgentFactsOptions> = {}) =>
  agentFacts(views, options(over)).facts;
const kinds = (list: MonitorFact[]) =>
  list.map((f) => (f.why === undefined ? f.kind : `${f.kind}:${f.why}`));
const goneId = (session: string | undefined, seq?: number) =>
  factId("worker_gone", monitorKey.worker_gone(R, session, seq), { sha256 });

/** A print worker that died while the run was at work. */
const dead = (over: Partial<ServeWorkerView> = {}) =>
  worker({ state: "killed", label: "killed", since: 9_000_000, ...over });
/** A worker alive in a terminal, with a step open and the journal read now. */
const live = (over: Partial<ServeRunView> = {}, w: Partial<ServeWorkerView> = {}) =>
  view({ worker: worker({ terminal: true, ...w }), marksAt: NOW, ...over });

describe("agent facts", () => {
  test("vakc_source_sees_agent_problems", () => {
    // Died outside a wait, and no daemon wrote a note.
    const died = view(
      { worker: dead(), taskKey: "TASK-E6ZK" },
      { title: "fix it", step: { node_slug: "impl", attempt: 3 } },
    );
    const answer = agentFacts([died], options());
    expect(answer.read).toBe("full");
    expect(answer.off).toBeUndefined();
    expect(answer.facts).toEqual([
      {
        kind: "worker_gone",
        id: goneId(SESSION),
        run_id: R,
        pipeline: "dev",
        node_slug: "impl",
        attempt: 3,
        task_key: "TASK-E6ZK",
        title: "fix it",
        worker: `kw-${R}`,
        reason: "killed",
        command: "kodel agent ls",
        note: "the run is open and has no agent: any agent of the project continues it, or kodel daemon resumes it after a decision",
        at: new Date(9_000_000).toISOString(),
        part: "agents",
      },
    ]);
    expect(monitorLine(answer.facts[0] as MonitorFact, (t) => redactText(t))).toBe(
      `worker_gone ${R} impl#3 TASK-E6ZK "fix it" killed id=${goneId(SESSION)}`,
    );
    // The daemon noted the same death: one fact, the same id.
    const note = { seq: 7, worker: `kw-${R}`, id: SESSION, reason: "killed", at: 9_000_000 };
    const noted = facts([view({ worker: dead(), noted: [SESSION] }, { gone: note })]);
    expect(noted.map((f) => f.id)).toEqual([goneId(SESSION)]);
    // A worker that exited at its wait is not gone; one a person stopped is not either.
    const atGate = { waitsForPerson: true, marks: decisionOf(gateWaiting) };
    expect(facts([view({ ...atGate, worker: worker({ state: "exited", since: 4_500 }) })])).toEqual(
      [],
    );
    expect(facts([view({ worker: dead({ stopped: true }) })])).toEqual([]);

    // Stalled: by the output of a print worker, whether or not a daemon is on; 0 turns it off.
    const quiet = view({ worker: worker({ started: 1_000, lastOutputAt: NOW - 1_860_000 }) });
    for (const daemon of [
      undefined,
      { active: true, free: true },
      { active: false, free: false },
    ]) {
      const [stalled] = facts([quiet], daemon === undefined ? {} : { daemon });
      expect(stalled).toMatchObject({
        kind: "worker_stalled",
        id: factId("worker_stalled", [R, SESSION, NOW - 1_860_000], { sha256 }),
        worker: `kw-${R}`,
        quiet_s: 1860,
        command: `kodel agent stop ${SESSION}`,
        rank: NOW - 1_860_000,
      });
    }
    expect(facts([quiet], { stalledAfterS: 0 })).toEqual([]);
    expect(facts([quiet], { stalledAfterS: 1900 })).toEqual([]);
    // A worker in a terminal whose run only waits for the person is alive and not stalled.
    const idle = { started: 1_000, lastOutputAt: 2_000 };
    expect(facts([live({ idleAtWait: true, waitsForPerson: true }, idle)])).toEqual([]);
    expect(kinds(facts([live({ lastAgentAt: 3_000 }, idle)]))).toEqual(["worker_stalled"]);
    expect(facts([live({ lastAgentAt: 3_000 }, idle)])[0]).toMatchObject({
      command: `kodel agent attach ${SESSION}`,
    });

    // Not moving: no call of the engine after its start, and none since the person's decision.
    const started = NOW - NOT_MOVING_MS - 1_000;
    expect(kinds(facts([live({}, { started, lastOutputAt: NOW })]))).toEqual([
      "worker_not_moving:no_first_call",
    ]);
    const decidedAt = NOW - NOT_MOVING_MS;
    const moving = (decided: number) =>
      live({ marks: decisionOf(gateDecided(decided)), lastAgentAt: 3_500 }, { lastOutputAt: NOW });
    expect(facts([moving(decidedAt)])).toMatchObject([
      {
        kind: "worker_not_moving",
        why: "since_decision",
        seconds: NOT_MOVING_MS / 1000,
        id: factId("worker_not_moving", [R, "since_decision", 4], { sha256 }),
        command: `kodel agent attach ${SESSION}`,
      },
    ]);
    expect(facts([moving(decidedAt + 1)])).toEqual([]);

    // Not resumed (D-6): only with a daemon that lives and has a place, five minutes after the decision.
    const waited = (decided: number) =>
      view({
        marks: decisionOf(gateDecided(decided)),
        worker: worker({ state: "exited", label: "exited (0)", since: 4_500 }),
      });
    const late = NOW - MONITOR_LIMITS.notResumedMs;
    const daemon = { active: true, free: true };
    expect(facts([waited(late)], { daemon })).toMatchObject([
      {
        kind: "worker_not_moving",
        why: "not_resumed",
        seconds: 300,
        id: factId("worker_not_moving", [R, "not_resumed", 4], { sha256 }),
      },
    ]);
    expect(facts([waited(late + 1)], { daemon })).toEqual([]);
    expect(facts([waited(late)])).toEqual([]);
    expect(facts([waited(late)], { daemon: { active: false, free: true } })).toEqual([]);
    expect(facts([waited(late)], { daemon: { active: true, free: false } })).toEqual([]);
    // Another checkout's run is not this reader's.
    expect(facts([view({ worker: dead(), foreign: true })])).toEqual([]);
  });

  test("vakc_the_daemon_and_the_source_ask_the_same_rules", () => {
    // What the plan notes or logs, the facts say, over the same views.
    const cases: [ServeRunView, string[], string[]][] = [
      [run({ worker: dead() }), ["note"], ["worker_gone"]],
      [
        run({ worker: worker({ started: 1_000, lastOutputAt: NOW - 1_860_000 }) }),
        ["stalled"],
        ["worker_stalled"],
      ],
      [
        run({
          worker: worker({ terminal: true, started: NOW - NOT_MOVING_MS, lastOutputAt: NOW }),
          marksAt: NOW,
        }),
        ["no_first_call"],
        ["worker_not_moving:no_first_call"],
      ],
      [
        run({
          worker: worker({ terminal: true, lastOutputAt: NOW }),
          marksAt: NOW,
          lastAgentAt: 3_500,
          marks: decisionOf(gateDecided(NOW - NOT_MOVING_MS)),
        }),
        ["not_moving"],
        ["worker_not_moving:since_decision"],
      ],
      [run({ worker: worker({ lastOutputAt: NOW }) }), [], []],
    ];
    for (const [one, planned, said] of cases) {
      const plan = planServe({
        now: NOW,
        rules: { enabled: true, max_workers: 1, max_runs: 1, stalled_after_s: 1800, start: [] },
        runs: [one],
        memory: { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] },
        unreadable: [],
        quietFrom: 0,
        environment: { ok: true },
      });
      const got: string[] = plan.actions.map((a) => (a.kind === "log" ? a.problem : a.kind));
      expect(got).toEqual(planned);
      expect(kinds(facts([{ run: one, pipeline: "dev" }]))).toEqual(said);
    }
  });

  test("vakc_stall_is_seen_by_short_lived_readers", () => {
    // Quiet for 31 minutes by the times in the storage: a reader born now sees it, with one id.
    const quietSince = NOW - 31 * 60_000;
    const quiet = (lastOutputAt: number) =>
      view({ worker: worker({ started: 1_000, lastOutputAt }) });
    const [first] = facts([quiet(quietSince)]);
    const [second] = facts([quiet(quietSince)], { now: NOW + 5_000 });
    expect(first).toMatchObject({ kind: "worker_stalled", quiet_s: 31 * 60 });
    expect(second?.id).toBe(first?.id as string);
    expect(second?.rank).toBe(quietSince);
    // It printed and fell quiet again: a new id.
    const later = NOW + 40 * 60_000;
    const [again] = facts([quiet(NOW + 60_000)], { now: later });
    expect(again?.kind).toBe("worker_stalled");
    expect(again?.id).not.toBe(first?.id as string);
    // A gap between two looks of a long stream (the machine slept): the quiet counts from its end.
    expect(facts([quiet(quietSince)], { quietFrom: NOW - 60_000 })).toEqual([]);
    const [afterGap] = facts([quiet(quietSince)], { now: later, quietFrom: NOW - 60_000 });
    expect(afterGap?.id).toBe(
      factId("worker_stalled", monitorKey.worker_stalled(R, SESSION, NOW - 60_000), { sha256 }),
    );
    // A fresh process after a jump of the clock has no gap to know of and says the stall: accepted.
    expect(kinds(facts([quiet(quietSince)], { now: NOW + 9 * 3_600_000 }))).toEqual([
      "worker_stalled",
    ]);
  });

  test("vakc_agent_died_in_a_format_1_run", () => {
    // Format 1 keeps no worker notes: the record alone says it, and the fact needs no note.
    const old = view({ canNote: false, worker: dead({ state: "exited", exitCode: 1 }) });
    expect(facts([old])).toMatchObject([
      { kind: "worker_gone", id: goneId(SESSION), reason: "exited", run_id: R },
    ]);
  });

  test("vakc_hidden_processes_are_said_not_guessed", () => {
    const lost = view({ worker: dead({ state: "lost", label: "lost" }) });
    expect(kinds(facts([lost]))).toEqual(["worker_gone"]);
    // The processes cannot be seen: nothing is said gone by the process table, and it is said so.
    const hidden = agentFacts([lost], options({ processesVisible: false }));
    expect(hidden.facts).toEqual([]);
    expect(hidden.read).toBe("partial");
    expect(hidden.off).toMatchObject({ part: "agents" });
    // What the storage itself says is still told: the holder's exit record, the time of the output.
    const told = agentFacts(
      [
        view({ worker: dead() }),
        view({
          runId: "r_0mx0dhxwz_aaaa",
          worker: worker({ started: 1_000, lastOutputAt: 2_000 }),
        }),
      ],
      options({ processesVisible: false }),
    );
    expect(kinds(told.facts)).toEqual(["worker_gone", "worker_stalled"]);
    expect(told.read).toBe("partial");
    // A record whose process table could not be read is the same blind spot.
    const unread = agentFacts(
      [view({ worker: dead({ state: "lost", label: "lost", groupUnread: true }) })],
      options(),
    );
    expect(unread).toMatchObject({ facts: [], read: "partial", off: { part: "agents" } });

    // A record of the run's own agent that cannot be read: the agents are not watched, nobody is said gone.
    for (const problem of ["NEWER_FORMAT", "CANNOT_READ", undefined] as const) {
      const unknown = agentFacts(
        [view({ worker: worker({ state: "unknown", label: "?" }) }, problem ? { problem } : {})],
        options(),
      );
      expect(unknown.facts).toEqual([]);
      expect(unknown.read).toBe("partial");
      expect(unknown.off?.part).toBe("agents");
    }
    // A session of another machine is passed over in silence.
    const foreign = agentFacts(
      [view({ worker: worker({ state: "unknown", label: "?" }) }, { problem: "FOREIGN" })],
      options(),
    );
    expect(foreign).toEqual({ facts: [], read: "full" });
  });

  test("vakc_worker_gone_ends_when_someone_takes_the_run", () => {
    const note = { seq: 7, worker: `kw-${R}`, id: SESSION, reason: "lost", ts: 8_000 };
    // By the daemon's note alone (the record was removed).
    expect(facts([view({}, { gone: note })]).map((f) => f.id)).toEqual([goneId(SESSION)]);
    expect(facts([view({}, { gone: note, movedSeq: 6 })])).toHaveLength(1);
    // Another agent was served a step after the death: the run has an agent.
    expect(facts([view({}, { gone: note, movedSeq: 8 })])).toEqual([]);
    expect(
      facts([view({ worker: dead(), lastAgentAt: 9_000_001 }, { gone: note, movedSeq: 8 })]),
    ).toEqual([]);
    expect(facts([view({ worker: dead(), lastAgentAt: 8_999_999 })])).toHaveLength(1);
    // The run ended.
    for (const status of ["completed", "failed", "canceled"] as const) {
      expect(facts([view({ status, worker: dead() }, { gone: note })])).toEqual([]);
    }
    // A session of another machine never gives it.
    expect(
      facts([view({ worker: worker({ state: "unknown" }) }, { problem: "FOREIGN", gone: note })]),
    ).toEqual([]);
    // A launch that left no record is told, with its reason.
    const unlaunched = { seq: 9, worker: `kw-${R}`, reason: "not_started", at: 8_500 };
    expect(facts([view({}, { gone: unlaunched })])).toMatchObject([
      {
        kind: "worker_gone",
        reason: "not_started",
        worker: `kw-${R}`,
        at: new Date(8_500).toISOString(),
      },
    ]);
    // The id of the worker is its session's, never its name.
    const [fact] = facts([view({ worker: dead() })]);
    expect(fact?.worker).toBe(`kw-${R}`);
    expect(fact?.id).toBe(goneId(SESSION));
    expect(fact?.id).not.toBe(goneId(`kw-${R}`));
  });

  test("vakc_worker_gone_key_is_the_session_not_the_name", () => {
    // The record, the daemon's note of it, and the note after the record was removed: one id.
    const note = { seq: 7, worker: `kw-${R}`, id: SESSION, reason: "killed" };
    const byRecord = facts([view({ worker: dead() })]);
    const byBoth = facts([view({ worker: dead() }, { gone: note })]);
    const byNote = facts([view({}, { gone: note })]);
    for (const list of [byRecord, byBoth, byNote]) {
      expect(list.map((f) => f.id)).toEqual([goneId(SESSION)]);
    }
    expect(goneId(SESSION)).toBe(
      `ev_${sha256(`kodel-ev1\nworker_gone\n${R}\n${SESSION}\n`).slice(0, 12)}`,
    );
    // Started again under the same name and dead again: another id, and only the later death is told.
    const again = facts([view({ worker: dead({ id: AGAIN, since: 9_500_000 }) }, { gone: note })]);
    expect(again.map((f) => f.id)).toEqual([goneId(AGAIN)]);
    expect(goneId(AGAIN)).not.toBe(goneId(SESSION));
    // Two notes of a launch that left no record, in one run: each its own id, by its journal line.
    const unlaunched = (seq: number) =>
      facts([view({}, { gone: { seq, worker: `kw-${R}`, reason: "not_started" } })]);
    expect(unlaunched(9)[0]?.id).toBe(goneId(undefined, 9));
    expect(unlaunched(15)[0]?.id).toBe(goneId(undefined, 15));
    expect(goneId(undefined, 9)).not.toBe(goneId(undefined, 15));
    expect(goneId(undefined, 9)).toBe(
      `ev_${sha256(`kodel-ev1\nworker_gone\n${R}\n\n9`).slice(0, 12)}`,
    );
    // A note whose id is the worker's name reads as a note without one.
    const named = facts([
      view({}, { gone: { seq: 9, worker: `kw-${R}`, id: `kw-${R}`, reason: "lost" } }),
    ]);
    expect(named[0]?.id).toBe(goneId(undefined, 9));
  });

  test("vakc_a_new_wait_never_reuses_an_id", () => {
    // `since_decision` and `not_resumed` after one decision are two things; a later decision is a third.
    const ids = [
      monitorKey.worker_not_moving(R, "since_decision", 4),
      monitorKey.worker_not_moving(R, "not_resumed", 4),
      monitorKey.worker_not_moving(R, "since_decision", 9),
      monitorKey.worker_not_moving(R, "no_first_call", SESSION),
      monitorKey.worker_not_moving(R, "no_first_call", AGAIN),
    ].map((key) => factId("worker_not_moving", key, { sha256 }));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
