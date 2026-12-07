/**
 * A run whose background agent ended outside a wait (task ZDXQ): the run stands `running` and nothing drives it.
 * The rule is the daemon's own (`workerGoneReason`), asked of the records as `kodel status` reads them
 * (`workerStatusOf` over the session adapter's list), so the page knows it whether serve is on or not. The line is the
 * last error the agent's log has (`[error] …`, as `kodel agent logs` prints it), redacted and cut short.
 */
import type { AgentExited } from "@kodel-ai/node-client";
import type { JournalRecord, SessionAdapter, SessionListEntry } from "@kodel-ai/pipeline-core";
import {
  type DecisionInfo,
  decisionOf,
  idleSinceOf,
  lastAgentCallOf,
  workerGoneReason,
} from "@kodel-ai/pipeline-core/serve";
import { plain } from "./plain";
import { type WorkerStatus, workerRunOf } from "./worker-launcher";
import { workerStatusOf } from "./worker-launcher-session";

/** What the list of runs reads of the agents: the latest record of each run, and the last error of a record's log. */
export interface RunAgents {
  statuses(runIds: readonly string[]): Promise<Map<string, WorkerStatus>>;
  /** When a live sdk session's last turn ended, if none started since (`idleSinceOf`); nothing while one goes. */
  idleSince?(id: string): Promise<number | undefined>;
  /** The last error line of a record's log, redacted and short; nothing when it has none. */
  lastError(id: string): Promise<string | undefined>;
}

/** How long the line of an ended agent may be on a card. */
export const EXITED_LINE_CHARS = 200;
/** How much of the end of an ended agent's log is read for its last error. */
const TAIL_BYTES = 16_384;
const ERROR_PREFIX = "[error] ";

/**
 * Whether the latest agent of a run that is going ended outside a wait, by the daemon's rule: a print worker that
 * exited at a wait, a worker the person stopped, one whose process still runs, one that waits with the person: none
 * of them. Nor one whose run another agent took on since it ended (an engine call after its end), as the inbox reads
 * it (`monitor-agents.ts`).
 */
export function agentExitedOf(
  runId: string,
  journal: readonly JournalRecord[],
  worker: WorkerStatus | undefined,
  marks: DecisionInfo = decisionOf(journal),
): Omit<AgentExited, "line"> | undefined {
  if (worker === undefined) return undefined;
  const lastAgentAt = lastAgentCallOf(journal);
  if (worker.since !== undefined && lastAgentAt !== undefined && lastAgentAt > worker.since) {
    return undefined;
  }
  const reason = workerGoneReason({
    runId,
    status: "running",
    canNote: false,
    waitsForPerson: false,
    marks,
    // A worker that stays alive at a wait reads `terminal` for the rule, as the TUI gives it (`worker-resume.ts`).
    worker: { ...worker, terminal: worker.staysAtWait === true || worker.terminal === true },
    noted: [],
  });
  if (reason === undefined) return undefined;
  return {
    agent: worker.name,
    label: worker.label,
    ...(worker.exitCode === undefined ? {} : { code: worker.exitCode }),
    ...(worker.since === undefined ? {} : { at: worker.since }),
  };
}

/** The last `[error]` line of a log as `kodel agent logs` prints it, without its prefix, on one line and short. */
export function lastErrorLine(text: string): string | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = plain(lines[i] ?? "").trim();
    if (!line.startsWith(ERROR_PREFIX)) continue;
    const flat = line.slice(ERROR_PREFIX.length).replace(/\s+/g, " ").trim();
    if (flat === "") continue;
    const chars = [...flat];
    return chars.length > EXITED_LINE_CHARS
      ? `${chars.slice(0, EXITED_LINE_CHARS - 1).join("")}…`
      : flat;
  }
  return undefined;
}

/**
 * The agents of a project's runs over its session adapter, in process: one listing for the whole list of runs, and
 * the log of an ended record read once (an ended record does not change).
 */
export function runAgentsOver(
  adapter: Pick<SessionAdapter, "list" | "tail" | "feed">,
  redact: (text: string) => string,
): RunAgents {
  const lines = new Map<string, string | null>();
  const feed = adapter.feed?.bind(adapter);
  return {
    ...(feed === undefined
      ? {}
      : {
          idleSince: async (id: string) => idleSinceOf(await feed(id, 0).catch(() => [])),
        }),
    async statuses(runIds) {
      const wanted = new Set(runIds);
      const byRun = new Map<string, SessionListEntry[]>();
      for (const entry of await adapter.list()) {
        const run = entry.name === undefined ? undefined : workerRunOf(entry.name)?.runId;
        if (run === undefined || !wanted.has(run)) continue;
        byRun.set(run, [...(byRun.get(run) ?? []), entry]);
      }
      const out = new Map<string, WorkerStatus>();
      for (const [run, entries] of byRun) {
        const status = workerStatusOf(entries);
        if (status !== undefined) out.set(run, status);
      }
      return out;
    },
    async lastError(id) {
      const kept = lines.get(id);
      if (kept !== undefined) return kept ?? undefined;
      let found: string | undefined;
      try {
        found = lastErrorLine(redact((await adapter.tail(id, TAIL_BYTES, "both")).text));
      } catch {
        // A log that cannot be read says nothing; it is asked again at the next read.
        return undefined;
      }
      if (lines.size > 200) lines.clear();
      lines.set(id, found ?? null);
      return found;
    },
  };
}
