/**
 * The manager's reads over the local history (decision 5M9D): the inbox, a run's report, the files a
 * run changed, and the watch. Everything here reads: a run is looked at with `inspect()`, never with
 * the tick that restarts work, and nothing is journaled. The one effect outside the run's files is the
 * snapshotter's (`gateChanges`): it writes unreferenced objects into the repository's git object store,
 * as the gate answer and `kodel gate` do (`docs/mcp-roles.md`).
 */
import { randomBytes } from "node:crypto";
import {
  attachmentAnswer,
  type GateChangesData,
  type InboxData,
  type InboxItem,
  KodelError,
  MANAGER_LIMITS,
  MAX_ATTACHMENTS_SHOWN,
  type ManagerHost,
  type MonitorFact,
  type RunState,
  type RunTaskLink,
  type WatchData,
  type WatchEvent,
} from "@kodel-ai/pipeline-core";
import { capChanges } from "./host";
import {
  approvalFacts,
  errorOf,
  type FactsDeps,
  openRunFacts,
  proposalFacts,
  type RunExam,
  taskOpenFact,
  unreadableFact,
} from "./inbox-facts";
import { sha256 } from "./integrity";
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
  > & { taskLink?(): Promise<RunTaskLink | undefined> };
  /** The tracker, when tasks are on: the tasks that wait for approval and the ones a finished run left open. */
  tasks?: Pick<ServeTasksPort, "list" | "get">;
  /** The host's clock and its timer: the watch runs on them, so a test drives it without waiting. */
  clock?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** More for the inbox from a caller that knows it (the CLI: what the platform cannot run). */
  extraInbox?: () => Promise<InboxData>;
}

const realSleep = (ms: number, signal: AbortSignal) =>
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

const isOpen = (state: RunState) => state.status === "running" || state.status === "paused";

interface RunLook {
  key: string;
  pipeline: string;
  status: string;
  ended: boolean;
  steps: { node_slug: string; attempt: number; phase: string }[];
  paused_at: string[];
}

interface Snapshot {
  runs: Map<string, RunLook>;
  proposals: string;
}

function lookOf(summary: RunSummary): RunLook {
  const { state, unreadable, meta } = summary;
  if (state === undefined) {
    return {
      key: `unreadable|${unreadable?.code ?? "?"}`,
      pipeline: meta.pipeline,
      status: "unreadable",
      ended: false,
      steps: [],
      paused_at: [],
    };
  }
  const steps = state.active
    .map((v) => ({ node_slug: v.node, attempt: v.attempt, phase: v.phase }))
    .sort((a, b) => (a.node_slug < b.node_slug ? -1 : a.node_slug > b.node_slug ? 1 : 0));
  const pausedAt = state.pauses.map((p) => p.node).sort();
  return {
    key: [
      state.status,
      steps.map((s) => `${s.node_slug}:${s.attempt}:${s.phase}`).join(","),
      state.pauses
        .map((p) => `${p.node}:${p.reason}`)
        .sort()
        .join(","),
    ].join("|"),
    pipeline: meta.pipeline,
    status: String(state.status),
    ended: !isOpen(state),
    steps,
    paused_at: pausedAt,
  };
}

function eventsBetween(base: Snapshot, now: Snapshot): WatchEvent[] {
  const events: WatchEvent[] = [];
  for (const [runId, look] of now.runs) {
    const before = base.runs.get(runId);
    if (before?.key === look.key) continue;
    const common = { run_id: runId, pipeline: look.pipeline, status: look.status };
    if (look.status === "unreadable") events.push({ kind: "run_unreadable", ...common });
    else if (look.ended) events.push({ kind: "run_ended", ...common });
    else {
      events.push({
        kind: before === undefined ? "run_started" : "run_moved",
        ...common,
        waits_for_person:
          look.paused_at.length > 0 || look.steps.some((step) => step.phase === "human"),
        steps: look.steps,
        ...(look.paused_at.length === 0 ? {} : { paused_at: look.paused_at }),
      });
    }
  }
  if (base.proposals !== now.proposals) {
    events.push({
      kind: "proposals_changed",
      names: now.proposals === "" ? [] : now.proposals.split("\n"),
    });
  }
  return events;
}

/** The manager's reads over a local host. One per server: the cursors of the watch live in it. */
export function createManagerReads(options: ManagerReadsOptions): ManagerHost {
  const { host, tasks } = options;
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  // A cursor names a snapshot of this very object: one from another server, or from before a restart, is not here.
  const nonce = randomBytes(6).toString("hex");
  let counter = 0;
  const snapshots = new Map<string, Snapshot>();
  /** What an ended run looked like when it was last read: it is not read again. */
  const ended = new Map<string, RunLook>();

  const ours = async (skip?: (runId: string) => boolean): Promise<RunSummary[]> =>
    (await host.runSummaries(skip === undefined ? {} : { skip })).filter(
      (summary) => host.foreignRootOf(summary.meta) === undefined,
    );

  const look = async (): Promise<Snapshot> => {
    const runs = new Map<string, RunLook>();
    for (const summary of await ours((runId) => ended.has(runId))) {
      const runId = summary.meta.runId;
      const kept = ended.get(runId);
      if (summary.skipped === true && kept !== undefined) {
        runs.set(runId, kept);
        continue;
      }
      const seen = lookOf(summary);
      if (seen.ended) ended.set(runId, seen);
      runs.set(runId, seen);
    }
    const proposals = await host.pipelineProposals().catch(() => []);
    return {
      runs,
      proposals: proposals
        .map((p) => `${p.name}@${p.proposed_at}`)
        .sort()
        .join("\n"),
    };
  };

  const keep = (snapshot: Snapshot): string => {
    counter += 1;
    const id = `w${nonce}-${counter.toString(36)}`;
    snapshots.set(id, snapshot);
    while (snapshots.size > MANAGER_LIMITS.snapshots) {
      const oldest = snapshots.keys().next().value;
      if (oldest === undefined) break;
      snapshots.delete(oldest);
    }
    return id;
  };

  // The facts are the event source's (TASK-VAKC); until the inbox shows ids it lists them as it did.
  const facts: FactsDeps = { host, sha256, seenAt: () => clock() };
  const itemOf = ({
    id: _id,
    at: _at,
    part: _part,
    rank: _rank,
    ...item
  }: MonitorFact): InboxItem => item;

  /** A background worker the daemon saw gone, when no agent has worked the run since. */
  const workerGone = (summary: RunSummary, exam: RunExam): InboxItem[] => {
    const { gone, movedSeq } = exam.agent;
    if (gone === undefined || (movedSeq !== undefined && movedSeq > gone.seq)) return [];
    return [
      {
        kind: "worker_gone",
        run_id: summary.meta.runId,
        pipeline: summary.meta.pipeline,
        worker: gone.worker,
        reason: gone.reason,
        command: "kodel agent ls",
        note: "the run is open and has no agent: any agent of the project continues it, or kodel serve resumes it after a decision",
      },
    ];
  };

  const openRunItems = async (summary: RunSummary, state: RunState): Promise<InboxItem[]> => {
    const exam = await openRunFacts(summary, state, facts);
    const waits = [...exam.facts, ...exam.unlogged.map((pause) => pause.fact), ...exam.edited];
    // A change of the pipeline is listed after everything else of its run.
    const changes = waits.filter((fact) => fact.kind === "pipeline_change");
    const others = waits.filter((fact) => fact.kind !== "pipeline_change");
    return [...others, ...changes].map(itemOf).concat(workerGone(summary, exam));
  };

  /** A run that completed for a task the engine does not close (`tasks.on_run.mode: ask`) and that is still open. */
  const taskOpen = async (summary: RunSummary, state: RunState): Promise<InboxItem[]> => {
    if (tasks === undefined || state.status !== "completed" || state.taskKey === undefined) {
      return [];
    }
    const task = await tasks.get(state.taskKey).catch(() => undefined);
    if (task === undefined || task.state === "done") return [];
    const run = {
      runId: summary.meta.runId,
      status: state.status,
      pipeline: summary.meta.pipeline,
      startedAt: state.startedAt,
    };
    return [itemOf(taskOpenFact(run, task, facts))];
  };

  return {
    historyRedact: (text) => host.historyRedact(text),

    async inbox(): Promise<InboxData> {
      const items: InboxItem[] = [];
      const off: Record<string, string> = {};
      const asks = (await host.taskLink?.().catch(() => undefined))?.mode === "ask";
      for (const summary of await ours()) {
        const { state, unreadable } = summary;
        if (state === undefined) {
          items.push(
            itemOf(
              await unreadableFact(
                summary,
                unreadable?.code ?? "ERROR",
                unreadable?.message ?? "the run cannot be read",
                facts,
              ),
            ),
          );
          continue;
        }
        try {
          if (isOpen(state)) items.push(...(await openRunItems(summary, state)));
          else if (asks) items.push(...(await taskOpen(summary, state)));
        } catch (error) {
          const { code, message } = errorOf(error);
          items.push(itemOf(await unreadableFact(summary, code, message, facts)));
        }
      }
      try {
        items.push(...(await proposalFacts(facts)).map(itemOf));
      } catch (error) {
        off.proposals = errorOf(error).message;
      }
      try {
        if (tasks !== undefined)
          items.push(...(await approvalFacts(tasks, facts)).facts.map(itemOf));
      } catch (error) {
        off.tasks = errorOf(error).message;
      }
      if (tasks === undefined)
        off.tasks = "tasks are off in this project, or the tracker cannot be opened";
      const extra = await options.extraInbox?.().catch(() => undefined);
      if (extra !== undefined) {
        items.push(...extra.items);
        Object.assign(off, extra.off ?? {});
      }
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
      let base: Snapshot;
      let current: Snapshot;
      if (cursor === undefined) {
        base = await look();
        current = base;
      } else {
        const known = snapshots.get(cursor);
        if (known === undefined) {
          throw new KodelError(
            "INVALID_CURSOR",
            "the cursor is not one of this server's (it was started again, or the cursor is too old); call manager_watch again without it",
          );
        }
        base = known;
        current = await look();
      }
      const deadline = clock() + Math.max(0, waitMs);
      for (;;) {
        const events = eventsBetween(base, current);
        if (events.length > 0) return { cursor: keep(current), events, timed_out: false };
        if (signal.aborted) {
          return { cursor: keep(current), events: [], timed_out: false, cancelled: true };
        }
        const left = deadline - clock();
        if (left <= 0) return { cursor: keep(current), events: [], timed_out: true };
        await sleep(Math.min(MANAGER_LIMITS.watchIntervalMs, left), signal);
        if (signal.aborted) {
          return { cursor: keep(current), events: [], timed_out: false, cancelled: true };
        }
        current = await look();
      }
    },
  };
}
