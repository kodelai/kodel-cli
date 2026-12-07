/**
 * The event source over the local history (TASK-VAKC): one look at the disk gives the facts that wait
 * for the person and the runs as they stand; `followEvents` turns looks into events against a cursor.
 * The truth is on the disk: a source writes nothing, starts nothing and settles nothing, and each
 * consumer (`kodel monitor`, `manager_watch`, the inbox) makes its own.
 *
 * What a look remembers between two looks is only what cannot change (a run that ended is read once)
 * and what a fact needs to become one (a second read a second later, a file that rests).
 */
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  type AgentRunView,
  advanceMonitorCursor,
  agentFacts,
  type CursorBase,
  type CursorDecoded,
  decodeMonitorCursor,
  encodeCursorBase,
  MONITOR_LIMITS,
  type MonitorFact,
  type MonitorHash,
  type MonitorOff,
  type MonitorPack,
  type MonitorPartState,
  type MonitorRun,
  type MonitorSnapshot,
  type MonitorUnpack,
  monitorEvents,
  type RunState,
  type RunTaskLink,
  runIdTime,
  runStartedId,
  type SessionEvent,
  type SessionListEntry,
  shortId,
  type Task,
} from "@kodel-ai/pipeline-core";
import { idleSinceOf, type ServeWorkerView } from "@kodel-ai/pipeline-core/serve";
import {
  type EventHint,
  type EventHints,
  type EventHintsOptions,
  openEventHints,
} from "./event-hints";
import {
  approvalFacts,
  type EndedRun,
  errorOf,
  type FactsDeps,
  type FactsHost,
  openRunFacts,
  proposalFacts,
  type RunExam,
  runFailedFact,
  taskOpenFact,
  unreadableFact,
} from "./inbox-facts";
import type { LocalPipelineHost, RunSummary } from "./pipeline-host";
import { type ProcessView, systemProcesses } from "./process-table";
import type { ServeTasksPort } from "./serve/daemon";
import { readServeStatus, type ServePlace } from "./serve/files";
import { createRunGatherer } from "./serve/gather";

/** The hashing and the compression the pure half asks for (`@kodel-ai/pipeline-core` reads no `node:*`). */
export const monitorDeps: MonitorHash & MonitorPack & MonitorUnpack = {
  sha256: (text) => createHash("sha256").update(text, "utf8").digest("hex"),
  pack: (text) => deflateRawSync(Buffer.from(text, "utf8"), { level: 9 }),
  unpack(bytes, maxBytes) {
    // The limit is the inflater's own: a body that would grow past it is never held in memory.
    const out = inflateRawSync(bytes, { maxOutputLength: maxBytes });
    return out.length > maxBytes ? undefined : out.toString("utf8");
  },
};

/** A worker as the session records show it, and why its record cannot be read when it cannot. */
export type EventWorkerView = ServeWorkerView & {
  problem?: "FOREIGN" | "NEWER_FORMAT" | "CANNOT_READ";
};

/** The agents of the runs, as much as a reader that acts on nothing may ask. */
export interface EventAgentsPort {
  /**
   * The latest session record of each run named. `blind`: a record that cannot be read and names no
   * run, so it may be any run's. Throws when the records cannot be listed.
   */
  statuses(
    runIds: readonly string[],
  ): Promise<{ workers: Map<string, EventWorkerView>; blind?: string }>;
  /** Whether the processes of other sessions can be seen from here; a sandbox hides them. */
  processesVisible(): boolean;
}

/** Whether the process table shows more than this process's own: its parent, or the first process. */
export function processesVisible(view: Pick<ProcessView, "rows"> = systemProcesses): boolean {
  const rows = view.rows();
  return rows?.some((row) => row.pid === 1 || row.pid === process.ppid) === true;
}

/**
 * The agents port over the list of sessions alone. `list()` reads the records and marks nothing; a
 * session's `status()` and `wait()` would settle a record whose holder is gone (write `lost`), so
 * they are not asked for, and the type does not let them in.
 */
export function sessionAgents(deps: {
  /** `feed`: an sdk session's events, to tell a live agent that waits for a message (`idleSince`). */
  sessions: {
    list(): Promise<SessionListEntry[]>;
    feed?(id: string, from?: number): Promise<SessionEvent[]>;
  };
  /** The run a session name stands for (`kw-<run>`, `kw-<run>-d<seq>`); nothing for another name. */
  runOf(name: string): string | undefined;
  /** The records of one run as one worker (`workerStatusOf`). */
  statusOf(entries: readonly SessionListEntry[]): ServeWorkerView | undefined;
  processes?: Pick<ProcessView, "rows">;
}): EventAgentsPort {
  return {
    async statuses(runIds) {
      const wanted = new Set(runIds);
      const byRun = new Map<string, SessionListEntry[]>();
      let blind: string | undefined;
      for (const entry of await deps.sessions.list()) {
        const run = entry.name === undefined ? undefined : deps.runOf(entry.name);
        if (run === undefined) {
          if (
            entry.name === undefined &&
            entry.problem !== undefined &&
            entry.problem !== "FOREIGN"
          ) {
            blind ??= `the session record ${entry.id} cannot be read (${entry.problem}): if it is an agent of a run, it is not watched`;
          }
          continue;
        }
        if (wanted.has(run)) byRun.set(run, [...(byRun.get(run) ?? []), entry]);
      }
      const workers = new Map<string, EventWorkerView>();
      for (const [run, entries] of byRun) {
        const status = deps.statusOf(entries);
        if (status === undefined) continue;
        const entry = entries.find((e) => e.id === status.id);
        const problem = entry?.problem;
        // A live sdk session that ended its turn waits for a message: its run may wait for the person.
        const idleSince =
          status.state === "running" && entry?.mode === "sdk" && deps.sessions.feed !== undefined
            ? idleSinceOf(await deps.sessions.feed(status.id).catch(() => []))
            : undefined;
        workers.set(run, {
          ...status,
          ...(idleSince === undefined ? {} : { idleSince }),
          ...(problem === undefined ? {} : { problem }),
        });
      }
      return { workers, ...(blind === undefined ? {} : { blind }) };
    },
    processesVisible: () => processesVisible(deps.processes),
  };
}

/** The daemon of the checkout as its record shows it, for `not_resumed`: nothing unless it can be read as alive. */
export const serveDaemonOf =
  (place: ServePlace) =>
  async (now: number): Promise<{ active: boolean; free: boolean } | undefined> => {
    const status = await readServeStatus(place, now);
    if (status.kind !== "active" && status.kind !== "idle" && status.kind !== "silent") {
      return undefined;
    }
    const counts = status.record.counts;
    return {
      active: status.kind === "active",
      free: counts === undefined || counts.workers < counts.max_workers,
    };
  };

export type SourceHost = FactsHost &
  Pick<LocalPipelineHost, "runSummaries" | "foreignRootOf"> & {
    taskLink?(): Promise<RunTaskLink | undefined>;
  };

export interface EventSourceDeps {
  /** What names the project (its `project_id`, else its root): a cursor of another project is refused. */
  project: string;
  host: SourceHost;
  /** The tracker, when tasks are on. Without it the tracker is not a blind part: there is none. */
  tasks?: Pick<ServeTasksPort, "list" | "get">;
  /** The kind of the project's task sources (`tasks.sources`), `several` for mixed ones. Only `local` is read at every look. */
  trackerKind?: string;
  /** The session records. Without it the agents are a part this reader does not watch. */
  agents?: EventAgentsPort;
  daemon?: (now: number) => Promise<{ active: boolean; free: boolean } | undefined>;
  /** `serve.stalled_after_s` of the project; 0 turns the rule off. */
  stalledAfterS?: number;
  /**
   * Why `stalledAfterS` is not known (a project config that cannot be read): the rule is off, and the
   * consumer is told so once (`not_watching config`).
   */
  stalledOff?: string;
  now?: () => number;
  /** The pause before a confirming read. */
  sleep?: (ms: number) => Promise<void>;
  /** The folders to take file-system hints from; without it `hints()` watches nothing. */
  watch?: Omit<EventHintsOptions, "onHint" | "onOff" | "now">;
}

/** A fact a look saw and does not vouch for yet. The inbox lists it; a watch waits. */
export interface UnconfirmedFact {
  fact: MonitorFact;
  why: string;
}

export interface EventLook extends MonitorSnapshot {
  /** Whether every part was looked at; a look at some runs or at the tasks carries the rest as it was. */
  full: boolean;
  unconfirmed: UnconfirmedFact[];
}

export interface EventSource {
  readonly project: string;
  /**
   * Look at the disk. Without an argument everything; with runs named, those runs (and any run not
   * seen before); `"tasks"`, the tracker. `quietFrom` is the earliest moment the caller vouches for
   * (`agentFacts`). `tracker: "ask"` asks the tracker whatever its kind and however lately it was asked
   * (the inbox: a person reads the answer now). It does not throw: a list of runs that cannot be read
   * is a look with `runs.read: false`.
   */
  look(
    part?: { runs?: readonly string[] } | "tasks",
    options?: { quietFrom?: number; tracker?: "ask" },
  ): Promise<EventLook>;
  /** Read a cursor of this project. The runs it knows as open are read by the next look, whatever their age. */
  open(cursor: string): CursorDecoded;
  /** Start taking file-system hints; the answer stops it. Nothing is watched before, and nothing after. */
  hints(onHint: (hint: EventHint) => void): () => void;
}

type Live =
  | { kind: "open"; summary: RunSummary; run: MonitorRun; exam: RunExam }
  | { kind: "broken"; summary: RunSummary; fact: MonitorFact };

const isOpen = (state: RunState) => state.status === "running" || state.status === "paused";
const iso = (ms: number): string => new Date(ms).toISOString();
const isModified = (fact: MonitorFact) => fact.kind === "unreadable" && fact.problem === "modified";
const isLost = (fact: MonitorFact) => fact.kind === "worker_gone" && fact.reason === "lost";
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const NO_AGENTS = "the agent sessions are not read here";
const MANY_TASKS =
  "the tracker has more tasks than one look reads: a task that waits for approval may be missed";

export function createEventSource(deps: EventSourceDeps): EventSource {
  const { host, tasks } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? pause;
  const hash: MonitorHash = { sha256: monitorDeps.sha256 };
  const localTracker = (deps.trackerKind ?? "local") === "local";

  /** Own runs that are open or cannot be read: looked at again at every whole look. */
  const live = new Map<string, Live>();
  /** Own runs that ended: read once, nothing about them changes any more. */
  const ended = new Map<string, EndedRun>();
  /** Runs of other checkouts, read once for the key of their task. */
  const foreign = new Map<string, string | undefined>();
  /** Runs from before the cursor's window that it does not know: never read (a project without tasks). */
  const passed = new Set<string>();
  const startShort = new Map<string, string>();
  const firstSeen = new Map<string, number>();
  let touched = new Set<string>();
  /** Facts that needed a second read and got it. */
  const confirmed = new Set<string>();
  /** A pipeline file edited by hand, per run: the fact it makes and at how many whole looks in a row. */
  const edits = new Map<string, { id: string; looks: number }>();
  const titles = new Map<string, string | undefined>();
  const taskCache = new Map<string, { task: Task | undefined; at: number; fact: boolean }>();

  let known: { n: Set<string>; h: number } | undefined;
  let looked = false;
  let lookAt = 0;
  let link: { asks: boolean; linked: boolean; manual: readonly string[] } | undefined;
  let proposals: { facts: MonitorFact[]; off?: string } = { facts: [] };
  let tracker: { state: MonitorPartState; off?: string; readAt?: number } = {
    state: { read: tasks === undefined ? "full" : "none", facts: [] },
  };
  let agents: { state: MonitorPartState; off?: string } = {
    state: { read: "none", facts: [] },
    ...(deps.agents === undefined ? { off: NO_AGENTS } : {}),
  };
  const watchers = new Set<EventHints>();
  let fsOff: string | undefined;

  const seenAt = (id: string): number => {
    touched.add(id);
    const seen = firstSeen.get(id);
    if (seen !== undefined) return seen;
    firstSeen.set(id, lookAt);
    return lookAt;
  };
  const taskTitle = async (key: string): Promise<string | undefined> => {
    if (tasks === undefined) return undefined;
    if (titles.has(key)) return titles.get(key);
    const task = await tasks.get(key);
    titles.set(key, task?.title);
    return task?.title;
  };
  const facts: FactsDeps = { host, sha256: hash.sha256, taskTitle, seenAt };

  const shortOf = (runId: string): string => {
    let short = startShort.get(runId);
    if (short === undefined) {
      short = shortId(runStartedId(runId, hash));
      startShort.set(runId, short);
    }
    return short;
  };

  /**
   * A run a consumer with a cursor has no use for, in a project whose runs are not tied to tasks: it
   * is older than the window of the cursor and the cursor does not know it as open, so it gives no
   * event whatever its state says. Decided at the first look; a run made later is always read.
   */
  const outOfSight = (runId: string): boolean => {
    if (known === undefined || link?.linked !== false) return false;
    if (known.n.has(shortOf(runId))) return false;
    const time = runIdTime(runId);
    return time !== undefined && time < known.h - MONITOR_LIMITS.recentMs;
  };

  const classify = async (summary: RunSummary): Promise<boolean> => {
    const runId = summary.meta.runId;
    const { state, unreadable } = summary;
    if (state === undefined) {
      const fact = await unreadableFact(
        summary,
        unreadable?.code ?? "ERROR",
        unreadable?.message ?? "the run cannot be read",
        facts,
      );
      live.set(runId, { kind: "broken", summary, fact });
      return false;
    }
    // The title is for the events of the run: one that ended long ago and that nobody watched gives none.
    const named =
      isOpen(state) ||
      live.has(runId) ||
      (runIdTime(runId) ?? 0) >= lookAt - MONITOR_LIMITS.recentMs ||
      known?.n.has(shortOf(runId)) === true;
    const title =
      state.taskKey === undefined || !named
        ? undefined
        : await taskTitle(state.taskKey).catch(() => undefined);
    const run: MonitorRun = {
      runId,
      status: state.status,
      pipeline: summary.meta.pipeline,
      ...(summary.meta.slug === undefined ? {} : { slug: summary.meta.slug }),
      ...(state.taskKey === undefined ? {} : { taskKey: state.taskKey }),
      ...(title === undefined ? {} : { title }),
      startedAt: state.startedAt,
    };
    if (!isOpen(state)) {
      live.delete(runId);
      edits.delete(runId);
      ended.set(runId, {
        runId,
        status: state.status,
        pipeline: run.pipeline,
        ...(run.slug === undefined ? {} : { slug: run.slug }),
        ...(state.taskKey === undefined ? {} : { taskKey: state.taskKey }),
        startedAt: state.startedAt,
        ...(state.finishedAt === undefined ? {} : { endedAt: state.finishedAt }),
      });
      return true;
    }
    let exam: RunExam;
    try {
      exam = await openRunFacts(summary, state, facts);
    } catch (error) {
      const { code, message } = errorOf(error);
      exam = {
        facts: [await unreadableFact(summary, code, message, facts)],
        edited: [],
        unlogged: [],
        agent: {},
      };
    }
    live.set(runId, { kind: "open", summary, run, exam });
    return false;
  };

  /** Read the runs `skip` does not name. `true` when one of them was read ended. */
  const readRuns = async (skip: (runId: string) => boolean, whole: boolean): Promise<boolean> => {
    const summaries = await host.runSummaries({ skip });
    const listed = new Set<string>();
    let sawEnd = false;
    for (const summary of summaries) {
      const runId = summary.meta.runId;
      listed.add(runId);
      if (host.foreignRootOf(summary.meta) !== undefined) {
        // Another checkout's run gives no event here; the key of its task is set at its start.
        if (summary.skipped !== true) foreign.set(runId, summary.state?.taskKey);
        continue;
      }
      if (summary.skipped === true) continue;
      passed.delete(runId);
      if (await classify(summary)) sawEnd = true;
    }
    if (whole) {
      // A run whose folder is gone drops out without a word.
      for (const map of [live, ended, foreign]) {
        for (const runId of map.keys()) if (!listed.has(runId)) map.delete(runId);
      }
    }
    return sawEnd;
  };

  const modifiedSuspects = (): Set<string> => {
    const runs = new Set<string>();
    for (const [runId, entry] of live) {
      const own = entry.kind === "broken" ? [entry.fact] : entry.exam.facts;
      if (own.some((fact) => isModified(fact) && !confirmed.has(fact.id))) runs.add(runId);
    }
    return runs;
  };

  // ── the agents ────────────────────────────────────────────────────────────

  let blind: string | undefined;
  let problems = new Map<string, EventWorkerView["problem"]>();
  const gatherer =
    deps.agents === undefined
      ? undefined
      : createRunGatherer({
          host: {
            open: (runId) => host.open(runId),
            // The gatherer reads no state itself: it is handed the open and unreadable runs of this look.
            runSummaries: async () => [...live.values()].map((entry) => entry.summary),
          },
          launcher: {
            async statuses(runIds) {
              const answer = await (deps.agents as EventAgentsPort).statuses(runIds);
              blind = answer.blind;
              problems = new Map(
                [...answer.workers].map(([runId, worker]) => [runId, worker.problem]),
              );
              return answer.workers;
            },
          },
          now,
        });

  const readAgents = async (at: number, quietFrom: number) => {
    if (gatherer === undefined || deps.agents === undefined) {
      return { state: { read: "none" as const, facts: [] }, off: NO_AGENTS };
    }
    try {
      blind = undefined;
      const gathered = await gatherer.gather();
      const views: AgentRunView[] = [];
      for (const run of gathered.runs) {
        const entry = live.get(run.runId);
        if (entry?.kind !== "open") continue;
        const problem = problems.get(run.runId);
        views.push({
          run,
          pipeline: entry.run.pipeline,
          ...(entry.run.title === undefined ? {} : { title: entry.run.title }),
          ...entry.exam.agent,
          ...(problem === undefined ? {} : { problem }),
        });
      }
      const daemon = await deps.daemon?.(at).catch(() => undefined);
      const found = agentFacts(views, {
        sha256: hash.sha256,
        now: at,
        stalledAfterS: deps.stalledAfterS ?? 0,
        ...(daemon === undefined ? {} : { daemon }),
        quietFrom,
        processesVisible: deps.agents.processesVisible(),
      });
      const off = found.off?.detail ?? blind;
      return {
        state: {
          read: off === undefined ? ("full" as const) : ("partial" as const),
          // The time of these two is the look that saw them first, not this one.
          facts: found.facts.map((fact) =>
            fact.kind === "worker_stalled" || fact.kind === "worker_not_moving"
              ? { ...fact, at: iso(seenAt(fact.id)) }
              : fact,
          ),
        },
        ...(off === undefined ? {} : { off }),
      };
    } catch (error) {
      return { state: { read: "none" as const, facts: [] }, off: errorOf(error).message };
    }
  };

  // ── the tracker ───────────────────────────────────────────────────────────

  const readTracker = async (at: number, force: boolean) => {
    if (tasks === undefined) return;
    try {
      const got = new Map<string, Promise<Task | undefined>>();
      const get = (key: string) => {
        let task = got.get(key);
        if (task === undefined) {
          task = tasks.get(key).then((found) => {
            titles.set(key, found?.title);
            return found;
          });
          got.set(key, task);
        }
        return task;
      };
      const said = new Map(
        tracker.state.facts
          .filter((fact) => fact.kind === "task_approval")
          .map((fact) => [String(fact.key), fact]),
      );
      const approvals = await approvalFacts(
        { list: (filter) => tasks.list(filter), get },
        { sha256: hash.sha256, previous: (key) => said.get(key), seenAt },
      );
      const found: MonitorFact[] = [...approvals.facts];

      /** The newest run of each task, by the time in the run ids, over every checkout of the store. */
      const newest = new Map<string, number>();
      const note = (key: string | undefined, runId: string) => {
        if (key === undefined) return;
        newest.set(key, Math.max(newest.get(key) ?? 0, runIdTime(runId) ?? 0));
      };
      for (const run of ended.values()) note(run.taskKey, run.runId);
      for (const [runId, key] of foreign) note(key, runId);
      for (const entry of live.values()) {
        if (entry.kind === "open") note(entry.run.taskKey, entry.run.runId);
      }

      const yielded = new Set<string>();
      const taskOf = async (key: string): Promise<Task | undefined> => {
        const kept = taskCache.get(key);
        // A task that gives a fact is read again at every read of the tracker; one that is closed, or
        // not there, once a minute and when the folder of the tasks says so.
        if (
          kept !== undefined &&
          !kept.fact &&
          !force &&
          !got.has(key) &&
          at - kept.at < MONITOR_LIMITS.trackerGapMs
        ) {
          return kept.task;
        }
        const task = await get(key);
        taskCache.set(key, { task, at, fact: false });
        return task;
      };
      for (const run of ended.values()) {
        const key = run.taskKey;
        if (key === undefined) continue;
        const failed = run.status === "failed";
        const manual = link?.manual ?? [];
        if (
          !failed &&
          !(run.status === "completed" && (link?.asks === true || manual.length > 0))
        ) {
          continue;
        }
        const time = runIdTime(run.runId) ?? 0;
        if (failed && (newest.get(key) ?? 0) > time) continue;
        const task = await taskOf(key);
        if (task === undefined || task.state === "done") continue;
        if (
          !failed &&
          link?.asks !== true &&
          !(task.source !== undefined && manual.includes(task.source))
        ) {
          continue;
        }
        if (failed) {
          // The task's own list knows a run this store does not have (another machine, a removed folder).
          if (task.runs.some((runId) => (runIdTime(runId) ?? 0) > time)) continue;
          found.push(runFailedFact(run, task, facts));
        } else {
          found.push(taskOpenFact(run, task, facts));
        }
        yielded.add(key);
      }
      for (const key of yielded) {
        const kept = taskCache.get(key);
        if (kept !== undefined) kept.fact = true;
      }
      // A task whose record could not be read is not vouched for: the ids of the cursor stay.
      const unread =
        approvals.unread.length === 0
          ? undefined
          : `the task ${approvals.unread.slice(0, 3).join(", ")}${approvals.unread.length > 3 ? ` and ${approvals.unread.length - 3} more` : ""} waits for approval and cannot be read`;
      const off = [...(approvals.truncated ? [MANY_TASKS] : []), ...(unread ? [unread] : [])];
      tracker = {
        state: { read: off.length === 0 ? "full" : "partial", facts: found },
        ...(off.length === 0 ? {} : { off: off.join("; ") }),
        readAt: at,
      };
    } catch (error) {
      // What the tracker said before is kept for when it answers again; this look does not vouch for it.
      tracker = {
        ...tracker,
        state: { read: "none", facts: tracker.state.facts },
        off: errorOf(error).message,
      };
    }
  };

  // ── a look ────────────────────────────────────────────────────────────────

  const doLook = async (
    part: { runs?: readonly string[] } | "tasks" | undefined,
    quietFrom: number,
    askTracker: boolean,
  ): Promise<EventLook> => {
    // Taken before the list of runs is read: a run made during the look is of the next window.
    const at = now();
    lookAt = at;
    const full = part === undefined || !looked;
    if (full) touched = new Set();
    const off: MonitorOff[] = [];
    const down = (error: unknown): EventLook => ({
      project: deps.project,
      at,
      parts: {
        runs: { read: "none", facts: [] },
        tracker: { read: "none", facts: [] },
        agents: { read: "none", facts: [] },
      },
      runs: { read: false, list: [], unreadable: [] },
      off: [
        { part: "runs", detail: errorOf(error).message },
        ...(fsOff === undefined ? [] : [{ part: "fs" as const, detail: fsOff }]),
      ],
      full,
      unconfirmed: [],
    });

    if (link === undefined) {
      const found = await host.taskLink?.().catch(() => undefined);
      link = {
        linked: found !== undefined,
        asks: found?.mode === "ask",
        // the sources whose tasks the engine leaves open for the person, whatever the mode
        manual: found === undefined || found.mode === "disabled" ? [] : (found.manualSources ?? []),
      };
    }
    const named = new Set(typeof part === "object" ? (part.runs ?? []) : []);
    const first = !looked;
    let sawEnd: boolean;
    try {
      sawEnd = await readRuns((runId) => {
        if (ended.has(runId) || foreign.has(runId)) return true;
        if (passed.has(runId)) return !(known?.n.has(shortOf(runId)) ?? false);
        if (live.has(runId)) return !full && !named.has(runId);
        if (first && outOfSight(runId)) {
          passed.add(runId);
          return true;
        }
        return false;
      }, full);
    } catch (error) {
      return down(error);
    }
    looked = true;

    if (full) {
      try {
        proposals = { facts: await proposalFacts(facts) };
      } catch (error) {
        proposals = { facts: proposals.facts, off: errorOf(error).message };
      }
      agents = await readAgents(at, quietFrom);
    }

    // The second read: a state changed outside kodel may be a write in flight, and an agent with no
    // status record may be one whose holder is about to write it.
    const suspects = modifiedSuspects();
    const lost = full ? agents.state.facts.filter((f) => isLost(f) && !confirmed.has(f.id)) : [];
    if (suspects.size > 0 || lost.length > 0) {
      const before = new Set<string>();
      for (const runId of suspects) {
        const entry = live.get(runId);
        const own =
          entry === undefined ? [] : entry.kind === "broken" ? [entry.fact] : entry.exam.facts;
        for (const fact of own) if (isModified(fact)) before.add(fact.id);
      }
      await sleep(MONITOR_LIMITS.confirmMs);
      if (suspects.size > 0) {
        try {
          if (await readRuns((runId) => !suspects.has(runId), false)) sawEnd = true;
        } catch (error) {
          return down(error);
        }
        for (const runId of suspects) {
          const entry = live.get(runId);
          const own =
            entry === undefined ? [] : entry.kind === "broken" ? [entry.fact] : entry.exam.facts;
          for (const fact of own)
            if (isModified(fact) && before.has(fact.id)) confirmed.add(fact.id);
        }
      }
      if (lost.length > 0) {
        const again = await readAgents(at, quietFrom);
        const still = new Set(again.state.facts.filter(isLost).map((fact) => fact.id));
        for (const fact of lost) if (still.has(fact.id)) confirmed.add(fact.id);
        agents = {
          ...again,
          state: {
            ...again.state,
            facts: again.state.facts.filter((fact) => !isLost(fact) || confirmed.has(fact.id)),
          },
        };
      }
    }

    const trackerDue =
      part === "tasks" ||
      askTracker ||
      sawEnd ||
      (full &&
        (localTracker ||
          tracker.readAt === undefined ||
          at - tracker.readAt >= MONITOR_LIMITS.trackerGapMs));
    if (trackerDue) await readTracker(at, part === "tasks" || askTracker);

    const runFacts: MonitorFact[] = [];
    const unconfirmed: UnconfirmedFact[] = [];
    const list: MonitorRun[] = [];
    const unreadable: string[] = [];
    const add = (fact: MonitorFact) => {
      if (isModified(fact) && !confirmed.has(fact.id)) {
        unconfirmed.push({ fact, why: "the state may be a write in flight: it is read again" });
      } else {
        runFacts.push(fact);
      }
    };
    for (const [runId, entry] of live) {
      if (entry.kind === "broken") {
        unreadable.push(runId);
        add(entry.fact);
        continue;
      }
      list.push(entry.run);
      for (const fact of entry.exam.facts) add(fact);
      const [edit] = entry.exam.edited;
      if (edit === undefined) edits.delete(runId);
      else {
        // An edit in progress saves the file again and again, and each save is another change: it is
        // a fact once two whole looks in a row saw the same one.
        const seen = edits.get(runId);
        const looks = seen?.id === edit.id ? seen.looks + (full ? 1 : 0) : full ? 1 : 0;
        edits.set(runId, { id: edit.id, looks });
        if (looks >= 2) runFacts.push(edit);
        else unconfirmed.push({ fact: edit, why: "the pipeline file may still be edited" });
      }
      for (const unlogged of entry.exam.unlogged) {
        if (
          unlogged.stateAt === undefined ||
          at - unlogged.stateAt >= MONITOR_LIMITS.pauseFallbackMs
        ) {
          runFacts.push(unlogged.fact);
        } else {
          unconfirmed.push({
            fact: unlogged.fact,
            why: "the pause is not in the journal yet",
          });
        }
      }
    }
    for (const run of ended.values()) {
      const title = run.taskKey === undefined ? undefined : titles.get(run.taskKey);
      list.push({
        runId: run.runId,
        status: run.status,
        pipeline: run.pipeline,
        ...(run.slug === undefined ? {} : { slug: run.slug }),
        ...(run.taskKey === undefined ? {} : { taskKey: run.taskKey }),
        ...(title === undefined ? {} : { title }),
        startedAt: run.startedAt,
        ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
      });
    }
    runFacts.push(...proposals.facts);

    if (proposals.off !== undefined) off.push({ part: "runs", detail: proposals.off });
    if (tracker.off !== undefined) off.push({ part: "tracker", detail: tracker.off });
    if (agents.off !== undefined) off.push({ part: "agents", detail: agents.off });
    if (deps.stalledOff !== undefined && deps.agents !== undefined) {
      off.push({ part: "config", detail: deps.stalledOff });
    }
    if (fsOff !== undefined) off.push({ part: "fs", detail: fsOff });

    if (full) {
      // The tracker is not asked at every whole look: what it said last still holds its first time.
      for (const fact of tracker.state.facts) touched.add(fact.id);
      for (const id of firstSeen.keys()) if (!touched.has(id)) firstSeen.delete(id);
      for (const watcher of watchers) watcher.tick();
    }
    const open = list.filter((run) => run.status === "running" || run.status === "paused");
    for (const watcher of watchers) watcher.openRuns(open.map((run) => run.runId));
    const openIds = new Set(open.map((run) => run.runId));

    return {
      project: deps.project,
      at,
      parts: {
        // A list of proposals that cannot be read leaves the ids of the cursor in place.
        runs: { read: proposals.off === undefined ? "full" : "partial", facts: runFacts },
        tracker: tracker.state.read === "none" ? { read: "none", facts: [] } : tracker.state,
        agents: {
          read: agents.state.read,
          // Between two whole looks a run may have ended: what was said of its agent is not said again.
          facts: agents.state.facts.filter(
            (fact) => typeof fact.run_id === "string" && openIds.has(fact.run_id),
          ),
        },
      },
      runs: { read: true, list, unreadable },
      off,
      full,
      unconfirmed,
    };
  };

  let chain: Promise<unknown> = Promise.resolve();
  return {
    project: deps.project,
    look(part, options = {}) {
      // One look at a time: two would read the same runs twice and count one edit as two.
      const next = chain.then(() =>
        doLook(part, options.quietFrom ?? 0, options.tracker === "ask"),
      );
      chain = next.catch(() => undefined);
      return next;
    },
    open(cursor) {
      const decoded = decodeMonitorCursor(cursor, { ...monitorDeps, project: deps.project });
      if (decoded.ok) {
        known = {
          n: new Set([...(known?.n ?? []), ...decoded.base.n]),
          h: Math.min(known?.h ?? decoded.base.h, decoded.base.h),
        };
      }
      return decoded;
    },
    hints(onHint) {
      if (deps.watch === undefined) return () => undefined;
      const watcher = openEventHints({
        ...deps.watch,
        now,
        onHint,
        onOff: (detail) => {
          fsOff = detail;
        },
      });
      watchers.add(watcher);
      return () => {
        watcher.close();
        watchers.delete(watcher);
        if (watchers.size === 0) fsOff = undefined;
      };
    },
  };
}

// ── following ───────────────────────────────────────────────────────────────

export interface EventBatch {
  /** What is new, oldest first. */
  events: MonitorFact[];
  /** The cursor that has these events and everything before them. */
  cursor: string;
  base: CursorBase;
  /**
   * The base the events were new against. With `snapshot` it is what `advanceMonitorCursor` needs to
   * write the cursor of a batch only a part of which reached the consumer (a stream's batch is one
   * look's; that of `once` spans several, and `before` is the base of its first).
   */
  before: CursorBase;
  /** The `not_watching` lines owed since the last batch: written with this one. */
  said: MonitorOff[];
  snapshot: EventLook;
}

export interface FollowOptions {
  /** Where the consumer stands (`source.open`, or `startMonitorBase` of a first look). */
  base: CursorBase;
  /** `not_watching` lines owed from before the watch began (`startMonitorBase(...).said`). */
  owed?: readonly MonitorOff[];
  signal: AbortSignal;
  now: () => number;
  /** A pause that ends early when the signal aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Called with every batch that has events, and awaited: what comes meanwhile is the next batch. */
  onBatch: (batch: EventBatch) => void | Promise<void>;
  /**
   * End after the first batch: the first event opens a quiet window (`quietMs`, at most
   * `quietCapMs`) and everything that comes within it is one batch.
   */
  once?: boolean;
  /** Give up after this long with no event, counted by the ticks lived through; 0 or absent: never. */
  timeoutMs?: number;
  /**
   * After each look, before its events are told. It may add to `look.off` what the consumer itself
   * cannot see; a text it returns ends the watch once this look's events are delivered.
   */
  onLook?: (look: EventLook) => string | undefined | Promise<string | undefined>;
}

export interface FollowEnd {
  /**
   * `aborted`: the signal. `once`: the batch was delivered. `timeout`: nothing came. `down`: the runs
   * could not be read for `sourceDownMs`. `stopped`: `onLook` said so.
   */
  why: "aborted" | "once" | "timeout" | "down" | "stopped";
  detail?: string;
  base: CursorBase;
  /** The cursor to go on from. */
  cursor: string;
  /** `not_watching` lines the cursor counts as said and no batch carried: the consumer writes them. */
  said: MonitorOff[];
}

/** A pause on the real timer that ends early when the signal aborts. */
export const interruptibleSleep = (ms: number, signal: AbortSignal): Promise<void> =>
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

/**
 * Watch a source until told to stop. A whole look every `safetyMs`; a file-system hint brings a look
 * at what it names `hintDebounceMs` after the first of a burst, and never two looks within
 * `minLookGapMs`. Facts that depend on time (stalled, not resumed) come with the whole looks.
 */
export async function followEvents(
  source: EventSource,
  options: FollowOptions,
): Promise<FollowEnd> {
  const L = MONITOR_LIMITS;
  const { signal, now } = options;
  const once = options.once === true;
  const timeoutMs = options.timeoutMs ?? 0;
  let base = options.base;
  let cursor = encodeCursorBase(base, monitorDeps);
  let owed: MonitorOff[] = [...(options.owed ?? [])];
  let held: MonitorFact[] = [];
  let heldBefore = base;
  let lastLook: EventLook | undefined;
  let firstEventAt = 0;
  let lastEventAt = 0;
  let lastFullAt: number | undefined;
  let lastLookAt = Number.NEGATIVE_INFINITY;
  let quietFrom = 0;
  let lived = 0;
  let downSince: number | undefined;
  let downWhy: string | undefined;
  let hint: { runs: Set<string>; tasks: boolean; full: boolean; at: number } | undefined;
  let wake: AbortController | undefined;
  // Read through a function: the hint is set from a callback, which the compiler does not follow.
  const pendingHint = () => hint;

  const stopHints = source.hints((given) => {
    const fresh = hint === undefined;
    hint ??= { runs: new Set(), tasks: false, full: false, at: now() };
    if (given === "tasks") hint.tasks = true;
    else if (given === "full") hint.full = true;
    else for (const runId of given.runs) hint.runs.add(runId);
    // The first hint of a burst ends the wait, which then waits out the burst.
    if (fresh) wake?.abort();
  });
  // A tick longer than a minute is a machine that slept: it counts as one tick, so a night asleep
  // does not use up the timeout.
  const livedSince = (from: number) => {
    const took = now() - from;
    lived += took > L.sleepGapMs ? L.safetyMs : Math.max(0, took);
  };
  const deliver = async (events: MonitorFact[], before: CursorBase) => {
    if (events.length === 0 || lastLook === undefined) return;
    const said = owed;
    owed = [];
    await options.onBatch({ events, cursor, base, before, said, snapshot: lastLook });
  };
  const flush = async () => {
    const events = held;
    held = [];
    await deliver(events, heldBefore);
  };
  const end = (why: FollowEnd["why"], detail?: string): FollowEnd => ({
    why,
    ...(detail === undefined ? {} : { detail }),
    base,
    cursor,
    said: owed,
  });

  try {
    for (;;) {
      const startedAt = now();
      const taken = hint;
      hint = undefined;
      const whole =
        lastFullAt === undefined ||
        startedAt - lastFullAt >= L.safetyMs ||
        taken === undefined ||
        taken.full ||
        (taken.tasks && taken.runs.size > 0) ||
        held.length > 0;
      if (whole && lastFullAt !== undefined && startedAt - lastFullAt > L.sleepGapMs) {
        // Nothing is known of the gap: a quiet agent is counted as quiet from here.
        quietFrom = startedAt;
      }
      const look = await source.look(
        whole ? undefined : taken?.tasks === true ? "tasks" : { runs: [...(taken?.runs ?? [])] },
        { quietFrom },
      );
      lastLook = look;
      lastLookAt = startedAt;
      if (look.full) lastFullAt = startedAt;
      livedSince(startedAt);
      const stop = await options.onLook?.(look);
      if (look.runs.read) {
        downSince = undefined;
      } else {
        downSince ??= startedAt;
        downWhy = look.off.find((line) => line.part === "runs")?.detail;
      }
      const before = base;
      const events = monitorEvents(base, look, monitorDeps);
      const advanced = advanceMonitorCursor(base, look, monitorDeps);
      base = advanced.base;
      cursor = advanced.cursor;
      owed.push(...advanced.said);
      if (events.length > 0) {
        if (once) {
          if (held.length === 0) {
            firstEventAt = now();
            heldBefore = before;
          }
          lastEventAt = now();
          held.push(...events);
        } else {
          await deliver(events, before);
        }
      }
      if (downSince !== undefined && now() - downSince >= L.sourceDownMs) {
        await flush();
        return end("down", downWhy ?? "the runs cannot be read");
      }
      if (stop !== undefined) {
        await flush();
        return end("stopped", stop);
      }

      for (;;) {
        if (signal.aborted) {
          await flush();
          return end("aborted");
        }
        const at = now();
        // The window closes when a look taken after its end found nothing more, or at its cap.
        const closeAt = Math.min(lastEventAt + L.quietMs, firstEventAt + L.quietCapMs);
        if (held.length > 0) {
          if (lastLookAt >= closeAt) {
            await flush();
            return end("once");
          }
        } else if (timeoutMs > 0 && lived >= timeoutMs) {
          return end("timeout");
        }
        let due = (lastFullAt ?? at) + L.safetyMs;
        const hinted = pendingHint();
        if (hinted !== undefined) {
          due = Math.min(due, Math.max(hinted.at + L.hintDebounceMs, lastLookAt + L.minLookGapMs));
        }
        if (held.length > 0) {
          due = Math.min(due, closeAt);
        } else if (timeoutMs > 0) {
          due = Math.min(due, at + (timeoutMs - lived));
        }
        if (due <= at) break;
        wake = new AbortController();
        const waking = wake;
        const onAbort = () => waking.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          await options.sleep(due - at, waking.signal);
        } finally {
          signal.removeEventListener("abort", onAbort);
          wake = undefined;
        }
        livedSince(at);
      }
    }
  } finally {
    stopHints();
  }
}
