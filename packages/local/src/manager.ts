/**
 * The manager's reads over the local history (decision 5M9D, TASK-VAKC): the inbox, a run's report, the
 * files a run changed, and the watch. Everything here reads: a run is looked at with `inspect()`, never
 * with the tick that restarts work, and nothing is journaled. The one effect outside the run's files is
 * the snapshotter's (`gateChanges`): it writes unreferenced objects into the repository's git object
 * store, as the gate answer and `kodel gate` do (`docs/mcp-roles.md`).
 *
 * The inbox and the watch are consumers of the event source (`event-source.ts`): one reckoning of the
 * facts, so an inbox entry, an event of the watch and a line of `kodel monitor` carry one id.
 */
import {
  advanceMonitorCursor,
  attachmentAnswer,
  type CursorBase,
  type GateChangesData,
  type InboxData,
  type InboxItem,
  KodelError,
  MAX_ATTACHMENTS_SHOWN,
  type ManagerHost,
  MONITOR_LIMITS,
  type MonitorFact,
  type MonitorOff,
  type RunTaskLink,
  startMonitorBase,
  type WatchData,
} from "@kodel-ai/pipeline-core";
import {
  createEventSource,
  type EventBatch,
  type EventLook,
  type EventSource,
  followEvents,
  interruptibleSleep,
  monitorDeps,
} from "./event-source";
import { capChanges } from "./host";
import type { LocalPipelineHost, RunSummary } from "./pipeline-host";
import type { ServeTasksPort } from "./serve/daemon";

export interface ManagerReadsOptions {
  host: Pick<
    LocalPipelineHost,
    | "runSummaries"
    | "foreignRootOf"
    | "open"
    | "historyRun"
    | "historyRedact"
    | "pipelineProposals"
    | "pipelineProposal"
  > & {
    taskLink?(): Promise<RunTaskLink | undefined>;
    stateFile?(runId: string): Promise<{ hash: string; mtimeMs: number } | undefined>;
  };
  /** The tracker, when tasks are on: the tasks that wait for approval and the ones a finished run left open. */
  tasks?: Pick<ServeTasksPort, "list" | "get">;
  /**
   * Opens the event source of the inbox and the watch, at the first call that needs one; it is kept
   * for the life of the server, and between two calls it reads nothing and holds no timer. Without it
   * one is made over `host` and `tasks` that reads no session record: of the agents it knows only what
   * the journals say (a daemon's note that a worker is gone).
   */
  source?: () => Promise<EventSource>;
  /** What names the project for the cursors of the source made here (its `project_id`, else its root). */
  project?: string;
  /** The host's clock and its timer: the watch runs on them, so a test drives it without waiting. */
  clock?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** How often an inbox call looks again for the journal line of a pause, within `journalGraceMs`. */
const PAUSE_POLL_MS = 500;

const NEVER = new AbortController().signal;

/** An inbox entry is the fact without what never leaves the process, and without its time. */
const itemOf = ({ at: _at, part: _part, rank: _rank, ...item }: MonitorFact): InboxItem => item;

/**
 * The order of the inbox: run by run, a change of the pipeline after everything else of its run and
 * what is wrong with its agent last; then what belongs to no run.
 */
function inOrder(facts: readonly MonitorFact[]): MonitorFact[] {
  const byRun = new Map<string, MonitorFact[]>();
  const loose: MonitorFact[] = [];
  for (const fact of facts) {
    if (typeof fact.run_id !== "string") loose.push(fact);
    else byRun.set(fact.run_id, [...(byRun.get(fact.run_id) ?? []), fact]);
  }
  const weight = (fact: MonitorFact) =>
    fact.part === "agents" ? 2 : fact.kind === "pipeline_change" ? 1 : 0;
  const out: MonitorFact[] = [];
  for (const group of byRun.values()) {
    out.push(
      ...group
        .map((fact, index) => ({ fact, index }))
        .sort((a, b) => weight(a.fact) - weight(b.fact) || a.index - b.index)
        .map((entry) => entry.fact),
    );
  }
  return [...out, ...loose];
}

/** The manager's reads over a local host. One per server: it keeps the event source of its inbox and its watch. */
export function createManagerReads(options: ManagerReadsOptions): ManagerHost {
  const { host, tasks } = options;
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? interruptibleSleep;

  const ours = async (): Promise<RunSummary[]> =>
    (await host.runSummaries({})).filter(
      (summary) => host.foreignRootOf(summary.meta) === undefined,
    );

  const ownSource = async (): Promise<EventSource> =>
    createEventSource({
      project: options.project ?? "",
      host,
      ...(tasks === undefined ? {} : { tasks }),
      agents: { statuses: async () => ({ workers: new Map() }), processesVisible: () => true },
      now: clock,
      sleep: (ms) => sleep(ms, NEVER),
    });
  let opening: Promise<EventSource> | undefined;
  const source = (): Promise<EventSource> => {
    if (opening === undefined) {
      const made = (options.source ?? ownSource)();
      opening = made;
      // A source that could not be opened is opened again by the next call, which says why too.
      made.catch(() => {
        if (opening === made) opening = undefined;
      });
    }
    return opening;
  };

  /** The runs cannot be listed: the look kept only the words, the host says it again with its code. */
  const refuse = async (look: EventLook): Promise<never> => {
    try {
      await host.runSummaries({ skip: () => true });
    } catch (error) {
      if (error instanceof KodelError) throw error;
    }
    const why = look.off.find((line) => line.part === "runs")?.detail;
    throw new KodelError(
      "HISTORY_UNAVAILABLE",
      `the runs cannot be read: ${why ?? "the list of runs failed"}`,
    );
  };

  return {
    historyRedact: (text) => host.historyRedact(text),

    async inbox(): Promise<InboxData> {
      const events = await source();
      const startedAt = clock();
      let look = await events.look(undefined, { tracker: "ask" });
      if (!look.runs.read) return refuse(look);
      // A pause whose journal line is still on its way is waited for a little: its id is the line's.
      const unlogged = () => look.unconfirmed.filter((u) => u.fact.kind === "paused");
      for (let tries = 0; unlogged().length > 0; tries++) {
        const left = startedAt + MONITOR_LIMITS.journalGraceMs - clock();
        if (left <= 0 || tries * PAUSE_POLL_MS >= MONITOR_LIMITS.journalGraceMs) break;
        await sleep(Math.min(PAUSE_POLL_MS, left), NEVER);
        const again = await events.look({ runs: unlogged().map((u) => String(u.fact.run_id)) });
        if (!again.runs.read) break;
        look = again;
      }

      const off: Record<string, string> = {};
      const say = (key: string, text: string) => {
        off[key] = off[key] === undefined ? text : `${off[key]}; ${text}`;
      };
      for (const line of look.off) {
        if (line.part === "runs" || line.part === "agents") say(line.part, line.detail);
        else if (line.part === "tracker") say("tasks", line.detail);
        // What the config would have said is about the agents (the limit of a quiet one).
        else if (line.part === "config") say("agents", line.detail);
      }
      const edits: MonitorFact[] = [];
      for (const { fact, why } of look.unconfirmed) {
        // A pipeline file edited by hand is listed at once: a watch waits until the file rests.
        if (fact.kind === "pipeline_change") edits.push(fact);
        else say("runs", `${String(fact.run_id ?? "a run")}: ${why}, so it is not listed`);
      }
      if (tasks === undefined && off.tasks === undefined) {
        off.tasks = "tasks are off in this project, or the tracker cannot be opened";
      }
      const items = [
        ...inOrder([...look.parts.runs.facts, ...edits, ...look.parts.agents.facts]),
        ...look.parts.tracker.facts,
      ].map(itemOf);
      return { items, ...(Object.keys(off).length === 0 ? {} : { off }) };
    },

    async runReport(runId) {
      const found = await host.historyRun(runId, { patch: false });
      return found === undefined ? undefined : { pipeline: found.pipeline, report: found.report };
    },

    async gateChanges(runId): Promise<GateChangesData | undefined> {
      const summary = (await ours()).find((s) => s.meta.runId === runId);
      if (summary === undefined) return undefined;
      const run = await host.open(runId);
      if (run === undefined) return undefined;
      const state = await run.state();
      const gates = state.active
        .filter((v) => v.phase === "human")
        .map((v) => ({ node_slug: v.node, attempt: v.attempt }));
      const found = await run.changesSinceStart();
      // The attachments are their own group, whatever could be told about the files (as at a gate).
      const attached = await run.gateAttachments(gates[0]?.node_slug ?? "");
      const fresh = new Set(gates.length === 0 ? [] : attached.newSince);
      const kept =
        attached.list.length === 0
          ? {}
          : {
              attachments: attached.list.slice(0, MAX_ATTACHMENTS_SHOWN).map((info) => ({
                ...attachmentAnswer(info),
                ...(fresh.has(info.name) ? { new: true } : {}),
              })),
              ...(attached.list.length > MAX_ATTACHMENTS_SHOWN
                ? { attachments_omitted: attached.list.length - MAX_ATTACHMENTS_SHOWN }
                : {}),
              ...(attached.fingerprint === undefined
                ? {}
                : { attachments_fingerprint: attached.fingerprint }),
            };
      if (found.kind !== "changes") {
        return {
          run_id: runId,
          kind: found.kind,
          gates,
          ...kept,
          ...(found.kind === "unavailable" ? { reason: found.reason } : {}),
        };
      }
      const { shown, omitted } = capChanges(found.files);
      return {
        run_id: runId,
        kind: "changes",
        files: shown,
        ...(omitted > 0 ? { omitted } : {}),
        ...(found.note === undefined ? {} : { note: found.note }),
        gates,
        ...kept,
      };
    },

    async watch(cursor, waitMs, signal): Promise<WatchData> {
      const events = await source();
      let base: CursorBase;
      let owed: MonitorOff[] = [];
      if (cursor === undefined) {
        // "From now": the first look is known, so nothing it shows is an event.
        const look = await events.look();
        if (!look.runs.read) return refuse(look);
        const started = startMonitorBase(look, monitorDeps);
        if (waitMs <= 0) {
          return { cursor: started.cursor, events: [], notWatching: started.said, timed_out: true };
        }
        base = started.base;
        owed = started.said;
      } else {
        const opened = events.open(cursor);
        if (!opened.ok) {
          throw new KodelError(
            "INVALID_CURSOR",
            `this cursor cannot be used here: ${opened.why}; call manager_watch again without it, and read manager_inbox for what waits`,
          );
        }
        base = opened.base;
      }
      // The timer and the file-system watchers are this call's own: they end with it, whatever
      // another call of the same server is doing.
      const mine = new AbortController();
      const onAbort = () => mine.abort();
      if (signal.aborted) mine.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
      const got: { batch?: EventBatch; down?: EventLook } = {};
      try {
        const end = await followEvents(events, {
          base,
          owed,
          signal: mine.signal,
          now: clock,
          sleep,
          timeoutMs: Math.max(0, waitMs),
          onLook: (look) => {
            if (!look.runs.read) {
              got.down = look;
              return "down";
            }
            return waitMs <= 0 ? "at once" : undefined;
          },
          onBatch: (batch) => {
            got.batch = batch;
            mine.abort();
          },
        });
        if (got.down !== undefined) return await refuse(got.down);
        const { batch } = got;
        if (batch !== undefined) {
          return {
            cursor: batch.cursor,
            events: batch.events,
            cursorFor: (delivered) =>
              advanceMonitorCursor(batch.before, batch.snapshot, monitorDeps, { delivered }).cursor,
            notWatching: batch.said,
            timed_out: false,
          };
        }
        const cancelled = signal.aborted;
        return {
          cursor: end.cursor,
          events: [],
          notWatching: end.said,
          timed_out: !cancelled,
          ...(cancelled ? { cancelled: true } : {}),
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
