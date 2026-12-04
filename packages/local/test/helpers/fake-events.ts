/**
 * A host made of plain objects for the tests of the event source (TASK-VAKC): its runs are listed,
 * read and counted without a disk, so a test says what a look may read and what it may not.
 */
import {
  advanceMonitorCursor,
  type CursorBase,
  emptyMonitorBase,
  type JournalRecord,
  type MonitorFact,
  type MonitorOff,
  monitorEvents,
  type RunState,
  type RunTaskLink,
  type SessionListEntry,
  startMonitorBase,
} from "@kodel-ai/pipeline-core";
import type { ServeWorkerView } from "@kodel-ai/pipeline-core/serve";
import { type EventLook, type EventSource, monitorDeps, type SourceHost } from "../../src";

export const T0 = Date.UTC(2026, 10, 29, 10, 0, 0);
export const MIN = 60_000;
export const runAt = (ms: number, tail = "aaaa") => `r_${ms.toString(36).padStart(9, "0")}_${tail}`;

export interface FakeRun {
  id: string;
  status: RunState["status"];
  pipeline?: string;
  taskKey?: string;
  /** The run waits at a gate. */
  gate?: { node: string; attempt: number };
  /** The run is another checkout's. */
  foreign?: boolean;
  /** The state cannot be read. */
  broken?: { code: string; message: string };
  journal?: JournalRecord[];
  finishedAt?: number;
}

export interface FakeHost {
  host: SourceHost;
  runs: FakeRun[];
  /** The ids of the runs whose state was read, in order. */
  reads: string[];
  /** How many times the list of runs was asked for. */
  lists: number;
  /** Set to make the list of runs fail. */
  down?: string;
  opened: string[];
}

export function fakeHost(runs: FakeRun[], link?: RunTaskLink): FakeHost {
  const fake: FakeHost = {
    runs,
    reads: [],
    lists: 0,
    opened: [],
    host: {
      async runSummaries(options = {}) {
        fake.lists += 1;
        if (fake.down !== undefined) throw new Error(fake.down);
        return fake.runs.map((run) => {
          const meta = {
            v: 2 as const,
            runId: run.id,
            pipeline: run.pipeline ?? "dev",
            task: "a task",
            slug: `slug-${run.id.slice(-4)}`,
            specHash: "h",
            createdAt: 0,
            ...(run.foreign === true ? { root: "/another/checkout" } : {}),
          };
          if (options.skip?.(run.id) === true) {
            return { meta, state: undefined, skipped: true as const };
          }
          fake.reads.push(run.id);
          if (run.broken !== undefined) return { meta, state: undefined, unreadable: run.broken };
          const open = run.status === "running" || run.status === "paused";
          const state = {
            v: 3,
            runId: run.id,
            epoch: 1,
            task: "a task",
            status: run.status,
            startedAt: 1_000,
            ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
            ...(run.taskKey === undefined ? {} : { taskKey: run.taskKey }),
            active: !open
              ? []
              : [
                  {
                    node: run.gate?.node ?? "work",
                    attempt: run.gate?.attempt ?? 1,
                    phase: run.gate === undefined ? "agent" : "human",
                    startedAt: 2_000,
                  },
                ],
            pauses: [],
            seq: run.journal?.length ?? 0,
          } as unknown as RunState;
          return { meta, state };
        });
      },
      foreignRootOf: (meta) => meta.root,
      async open(runId) {
        fake.opened.push(runId);
        const run = fake.runs.find((r) => r.id === runId);
        if (run === undefined) return undefined;
        return {
          integrityStatus: async () => "ok",
          journal: async () => run.journal ?? [],
          inspect: async () =>
            run.gate === undefined
              ? { node: {} }
              : {
                  waiting: {
                    reason: "gate",
                    node_slug: run.gate.node,
                    prompt: "ok?",
                    how_to_decide: { cli: `kodel gate approve|reject ${runId}` },
                  },
                },
        } as never;
      },
      pipelineProposals: async () => [],
      pipelineProposal: async () => undefined,
      stateFile: async () => undefined,
      taskLink: async () => link,
    },
  };
  return fake;
}

export interface Step {
  events: MonitorFact[];
  said: MonitorOff[];
  cursor: string;
  look: EventLook;
}

/**
 * A consumer of a source: it keeps its base and says what each look brings. `from`: `"now"` knows the
 * first look (as a watch without a cursor), `"nothing"` is told everything, a base goes on from it.
 */
export function consumer(source: EventSource, from: "now" | "nothing" | CursorBase = "nothing") {
  let base: CursorBase | undefined = typeof from === "string" ? undefined : from;
  return {
    base: () => base as CursorBase,
    async look(...args: Parameters<EventSource["look"]>): Promise<Step> {
      const look = await source.look(...args);
      if (base === undefined && from === "now") {
        const started = startMonitorBase(look, monitorDeps);
        base = started.base;
        return { events: [], said: started.said, cursor: started.cursor, look };
      }
      base ??= emptyMonitorBase(source.project, look.at, monitorDeps);
      const events = monitorEvents(base, look, monitorDeps);
      const advanced = advanceMonitorCursor(base, look, monitorDeps);
      base = advanced.base;
      return { events, said: advanced.said, cursor: advanced.cursor, look };
    },
  };
}

export const kinds = (events: readonly MonitorFact[]) => events.map((event) => event.kind);

/** The records of one run as one worker: the newest record, as `workerStatusOf` reads it. */
export function statusOf(entries: readonly SessionListEntry[]): ServeWorkerView | undefined {
  const entry = [...entries].sort((a, b) => (a.id < b.id ? 1 : -1))[0];
  if (entry === undefined) return undefined;
  return {
    id: entry.id,
    name: entry.name ?? "",
    state: entry.problem === undefined ? entry.status.state : "unknown",
    label: entry.status.state,
    started: Number.parseInt(entry.id.slice(2, 11), 36),
    ...(entry.status.since === undefined ? {} : { since: entry.status.since }),
    ...(entry.status.lastOutputAt === undefined ? {} : { lastOutputAt: entry.status.lastOutputAt }),
    resumed: [],
    resumes: 0,
  };
}

export const runOfName = (name: string): string | undefined =>
  /^kw-(r_[0-9a-z]+_[0-9a-z]+)$/.exec(name)?.[1];

/** A clock a test moves. */
export function fakeClock(start = T0) {
  let at = start;
  return {
    now: () => at,
    move(ms: number) {
      at += ms;
    },
  };
}
