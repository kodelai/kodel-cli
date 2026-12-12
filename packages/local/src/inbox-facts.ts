/**
 * What waits for the person, as facts with ids (TASK-VAKC): one reckoning for the inbox and for the
 * event source, so both say the same of one disk. Everything here reads: a run is looked at with
 * `inspect()`, and nothing is journaled.
 */
import {
  type AgentGoneNote,
  type AlsoWaiting,
  factId,
  type JournalRecord,
  KodelError,
  type MonitorFact,
  type MonitorHash,
  monitorKey,
  type NextStep,
  type PipelineChange,
  type RunState,
  runIdTime,
  TASK_LIMITS,
  type Task,
} from "@kodel-ai/pipeline-core";
import type { LocalPipelineHost, RunSummary } from "./pipeline-host";
import { repoAddCommand } from "./project-repositories";
import type { ServeTasksPort } from "./serve/daemon";

export type FactsHost = Pick<
  LocalPipelineHost,
  "open" | "pipelineProposals" | "pipelineProposal"
> & {
  /** The repositories a workspace holds now; a host without it lists a request of a repository until the run ends. */
  workspaceRepos?(id: string): string[] | undefined;
  /** The state file as it lies; a host without it gives facts whose key has no hash of the file. */
  stateFile?(runId: string): Promise<{ hash: string; mtimeMs: number } | undefined>;
};

export interface FactsDeps extends MonitorHash {
  host: FactsHost;
  /**
   * The title of a run's task. With it the facts of a run name the task (`task_key`, `title`); a
   * caller that leaves it out gets them without.
   */
  taskTitle?: (key: string) => Promise<string | undefined>;
  /** When this reader first saw the fact, for a fact whose time is not on the disk (milliseconds). */
  seenAt: (id: string) => number;
}

/** A run that ended, as much of it as the facts of its task need. */
export interface EndedRun {
  runId: string;
  status: RunState["status"];
  pipeline: string;
  slug?: string;
  taskKey?: string;
  startedAt: number;
  endedAt?: number;
}

/** A pause the state has and the journal does not name yet: no fact until the line comes, or the state is old. */
export interface UnloggedPause {
  /** The fact with the fallback key (no journal line). */
  fact: MonitorFact;
  /** When the state file was last written (milliseconds); absent when that cannot be told. */
  stateAt?: number;
}

export interface RunExam {
  /** The facts of the run that hold now, in the order the inbox lists them. */
  facts: MonitorFact[];
  /** A change of the run's pipeline made in the file by hand: a fact for the inbox at once, for a watch once it rests. */
  edited: MonitorFact[];
  unlogged: UnloggedPause[];
  /** What the agent facts need of the run's journal and state. */
  agent: {
    step?: { node_slug: string; attempt?: number };
    gone?: AgentGoneNote;
    movedSeq?: number;
  };
}

const MOVED_EVENTS = ["step_served", "step_claimed", "agent_completed"];

const iso = (ms: number): string => new Date(ms).toISOString();

export const errorOf = (error: unknown) => ({
  code: error instanceof KodelError ? error.code : "ERROR",
  message: error instanceof Error ? error.message : String(error),
});

/** Which way a run cannot be read, by rule 3: a newer format, a state that does not fit, a changed one. */
export function problemOf(code: string, message: string): string {
  if (code === "STATE_MODIFIED_EXTERNALLY") return "modified";
  if (code === "UNSUPPORTED_FORMAT" && message.includes("newer kodel")) return "newer_format";
  return "cannot_read";
}

/** A run that cannot be read. Its key carries the hash of the state file, so one that broke again is new. */
export async function unreadableFact(
  summary: RunSummary,
  code: string,
  message: string,
  deps: FactsDeps,
): Promise<MonitorFact> {
  const runId = summary.meta.runId;
  const problem = problemOf(code, message);
  const file = await deps.host.stateFile?.(runId).catch(() => undefined);
  const id = factId("unreadable", monitorKey.unreadable(runId, problem, file?.hash), deps);
  return {
    kind: "unreadable",
    id,
    run_id: runId,
    pipeline: summary.meta.pipeline,
    problem,
    message,
    ...(problem === "modified" ? { command: `kodel ack ${runId}` } : {}),
    at: iso(deps.seenAt(id)),
    rank: runIdTime(runId) ?? 0,
    part: "runs",
  };
}

/** The journal line `run_paused` of a pause the state has: the last one of its step that no resume followed. */
function pauseLine(
  journal: readonly JournalRecord[],
  node: string,
  reason: string | undefined,
): JournalRecord | undefined {
  for (let i = journal.length - 1; i >= 0; i--) {
    const record = journal[i] as JournalRecord;
    if (record.node !== node) continue;
    if (record.event === "run_resumed") return undefined;
    if (record.event === "run_paused" && (reason === undefined || record.reason === reason)) {
      return record;
    }
  }
  return undefined;
}

function agentOf(state: RunState, journal: readonly JournalRecord[]): RunExam["agent"] {
  const [visit, ...others] = state.active;
  const note = journal.findLast((r) => r.event === "worker_note" && r.what === "gone");
  const moved = journal.findLast((r) => MOVED_EVENTS.includes(r.event));
  return {
    ...(visit === undefined || others.length > 0
      ? {}
      : { step: { node_slug: visit.node, attempt: visit.attempt } }),
    ...(note === undefined
      ? {}
      : {
          gone: {
            seq: note.seq,
            worker: String(note.worker ?? ""),
            ...(typeof note.session_id === "string" ? { id: note.session_id } : {}),
            reason: typeof note.reason === "string" ? note.reason : "unknown",
            ...(typeof note.at === "number" ? { at: note.at } : {}),
            ts: note.ts,
          },
        }),
    ...(moved === undefined ? {} : { movedSeq: moved.seq }),
  };
}

/**
 * An open run: its gate, its pauses, the change of its pipeline that waits, and what the agent facts
 * need of it. A run that cannot be continued, or whose state was changed outside kodel, is one
 * `unreadable` fact.
 */
export async function openRunFacts(
  summary: RunSummary,
  state: RunState,
  deps: FactsDeps,
): Promise<RunExam> {
  const runId = summary.meta.runId;
  const { host } = deps;
  const run = await host.open(runId);
  if (run === undefined) {
    const fact = await unreadableFact(
      summary,
      "UNSUPPORTED_FORMAT",
      `run ${runId} cannot be continued by this kodel: its pipeline was not kept with it`,
      deps,
    );
    return { facts: [fact], edited: [], unlogged: [], agent: {} };
  }
  if ((await run.integrityStatus()) === "modified") {
    const fact = await unreadableFact(
      summary,
      "STATE_MODIFIED_EXTERNALLY",
      `the state of run ${runId} was changed outside kodel`,
      deps,
    );
    return { facts: [fact], edited: [], unlogged: [], agent: {} };
  }
  const step: NextStep = await run.inspect();
  const journal = await run.journal().catch((): JournalRecord[] => []);
  const title =
    state.taskKey === undefined || deps.taskTitle === undefined
      ? undefined
      : await deps.taskTitle(state.taskKey).catch(() => undefined);
  const base = {
    run_id: runId,
    pipeline: summary.meta.pipeline,
    slug: summary.meta.slug,
    ...(state.taskKey === undefined || deps.taskTitle === undefined
      ? {}
      : { task_key: state.taskKey }),
    ...(title === undefined ? {} : { title }),
  };
  const facts: MonitorFact[] = [];
  const edited: MonitorFact[] = [];
  const unlogged: UnloggedPause[] = [];
  const started = runIdTime(runId) ?? state.startedAt;

  const gate = (node: string, prompt: string | undefined, command: string) => {
    const visit = state.active.find((v) => v.node === node);
    facts.push({
      kind: "gate",
      id: factId("gate", monitorKey.gate(runId, node, visit?.attempt ?? 0), deps),
      ...base,
      node_slug: node,
      attempt: visit?.attempt,
      ...(prompt === undefined ? {} : { prompt }),
      command,
      at: iso(visit?.startedAt ?? started),
      part: "runs",
    });
  };
  const question = (node: string, prompt: string | undefined, command: string) => {
    const visit = state.active.find((v) => v.node === node);
    const id = visit?.question?.id ?? "";
    const opened = journal.find((r) => r.event === "question_opened" && r.question === id);
    facts.push({
      kind: "question",
      id: factId("question", monitorKey.question(runId, node, visit?.attempt ?? 0, id), deps),
      ...base,
      node_slug: node,
      attempt: visit?.attempt,
      ...(prompt === undefined ? {} : { prompt }),
      command,
      at: iso(opened?.ts ?? visit?.startedAt ?? started),
      part: "runs",
    });
  };
  const file = { read: false, info: undefined as { mtimeMs: number } | undefined };
  const paused = async (node: string, prompt: string | undefined, command: string) => {
    const reason = state.pauses.find((p) => p.node === node)?.reason;
    const line = pauseLine(journal, node, reason);
    const item = {
      kind: "paused",
      ...base,
      node_slug: node,
      ...(prompt === undefined ? {} : { prompt }),
      command,
      part: "runs" as const,
    };
    if (line !== undefined) {
      facts.push({
        ...item,
        id: factId("paused", monitorKey.paused(runId, node, reason ?? "", line.seq), deps),
        at: iso(line.ts),
      });
      return;
    }
    if (!file.read) {
      file.read = true;
      file.info = await host.stateFile?.(runId).catch(() => undefined);
    }
    const stateAt = file.info?.mtimeMs;
    unlogged.push({
      fact: {
        ...item,
        id: factId("paused", monitorKey.paused(runId, node, reason ?? ""), deps),
        at: iso(Math.floor(stateAt ?? started)),
      },
      ...(stateAt === undefined ? {} : { stateAt }),
    });
  };
  const also = async (list: AlsoWaiting[] | undefined) => {
    for (const other of list ?? []) {
      if (other.reason === "gate") gate(other.node_slug, other.prompt, other.how_to_decide.cli);
      else if (other.reason === "question")
        question(other.node_slug, other.prompt, other.how_to_decide.cli);
      else await paused(other.node_slug, other.prompt, other.how_to_decide.cli);
    }
  };

  let change: PipelineChange | undefined;
  if ("waiting" in step) {
    const { waiting } = step;
    change = waiting.pipeline_change;
    if (waiting.reason !== "pipeline_changed") {
      if (waiting.reason === "gate") {
        gate(waiting.node_slug, waiting.prompt, waiting.how_to_decide.cli);
      } else if (waiting.reason === "question") {
        question(waiting.node_slug, waiting.prompt, waiting.how_to_decide.cli);
      } else {
        await paused(waiting.node_slug, waiting.prompt, waiting.how_to_decide.cli);
      }
    } else if (waiting.behind === "gate") {
      // Behind a change the gate still waits: both are the person's.
      gate(waiting.node_slug, undefined, `kodel gate approve ${runId}`);
    } else if (waiting.behind === "paused") {
      await paused(waiting.node_slug, undefined, `kodel resume ${runId}`);
    }
    await also(waiting.also_waiting);
  } else if ("node" in step) {
    change = step.node.pipeline_change;
    await also(step.node.also_waiting);
  } else if ("running" in step) {
    change = step.running.pipeline_change;
    await also(step.running.also_waiting);
  } else if ("stopped" in step && step.stopped.standing && step.stopped.node_slug !== undefined) {
    // Stopped after its step, as the person asked: it waits for their resume like a pause.
    await paused(
      step.stopped.node_slug,
      "The run stopped after its step, as it was asked to.",
      step.stopped.how_to_resume.cli,
    );
  }
  if (change !== undefined) {
    // The proposal that waits is the last one the journal has; a change made in the file has no line.
    const line =
      change.source === "proposal"
        ? journal.findLast((r) => r.event === "pipeline_change_proposed" && r.withdrawn !== true)
        : undefined;
    const proposed = typeof line?.summary === "string" ? line.summary : undefined;
    const id = factId(
      "pipeline_change",
      monitorKey.pipeline_change(runId, change.hash, line?.seq),
      deps,
    );
    const fact: MonitorFact = {
      kind: "pipeline_change",
      id,
      run_id: runId,
      pipeline: summary.meta.pipeline,
      ...(base.task_key === undefined ? {} : { task_key: base.task_key }),
      ...(title === undefined ? {} : { title }),
      ...(change.hash === undefined ? {} : { hash: change.hash }),
      source: change.source,
      ...(proposed === undefined ? {} : { summary: proposed }),
      changes: change.changes,
      redo: change.redo,
      ...(change.refused === undefined ? {} : { refused: change.refused }),
      command: change.apply,
      show: `kodel pipeline changes show ${runId}`,
      at: iso(line?.ts ?? deps.seenAt(id)),
      ...(line === undefined ? { rank: started } : {}),
      part: "runs",
    };
    if (change.source === "file") edited.push(fact);
    else facts.push(fact);
  }
  facts.push(...repoRequestFacts(runId, base, journal, host, deps));
  return { facts, edited, unlogged, agent: agentOf(state, journal) };
}

/**
 * The repositories the run's agent asked the person for (`add: ask`, TASK-WS): each until it is in the workspace. The
 * first request of a name is the one listed; the agent asks once.
 */
export function repoRequestFacts(
  runId: string,
  base: Record<string, unknown>,
  journal: readonly JournalRecord[],
  host: Pick<FactsHost, "workspaceRepos">,
  deps: MonitorHash & Pick<FactsDeps, "seenAt">,
): MonitorFact[] {
  const facts: MonitorFact[] = [];
  const seen = new Set<string>();
  const held = new Map<string, string[] | undefined>();
  for (const record of journal) {
    if (record.event !== "repo_requested") continue;
    const { name, workspace } = record;
    if (typeof name !== "string" || typeof workspace !== "string" || seen.has(name)) continue;
    seen.add(name);
    if (!held.has(workspace)) held.set(workspace, host.workspaceRepos?.(workspace));
    if (held.get(workspace)?.includes(name) === true) continue;
    if (journal.some((r) => r.event === "repo_added" && r.name === name && r.seq > record.seq)) {
      continue;
    }
    const branch = typeof record.base_branch === "string" ? record.base_branch : undefined;
    facts.push({
      kind: "repo_request",
      id: factId("repo_request", monitorKey.repo_request(runId, name, record.seq), deps),
      ...base,
      name,
      workspace,
      ...(branch === undefined ? {} : { base_branch: branch }),
      command: repoAddCommand(workspace, name, branch),
      at: iso(record.ts),
      part: "runs",
    });
  }
  return facts;
}

/** A run that completed for a task the engine does not close (`tasks.on_run.mode: ask`, or a source whose `transition` is not `agent`) and that is still open. */
export function taskOpenFact(run: EndedRun, task: Task, deps: FactsDeps): MonitorFact {
  return {
    kind: "task_open",
    id: factId("task_open", monitorKey.task_open(run.runId, task.key), deps),
    run_id: run.runId,
    pipeline: run.pipeline,
    ...(deps.taskTitle === undefined ? {} : { task_key: task.key }),
    key: task.key,
    title: task.title,
    status: task.status,
    command: `kodel task set ${task.key} --status <the done status of the tracker>`,
    at: iso(run.endedAt ?? run.startedAt),
    part: "tracker",
  };
}

/** A run that failed for a task that is still open and has no newer run: it stays until the task is started again or closed. */
export function runFailedFact(run: EndedRun, task: Task, deps: FactsDeps): MonitorFact {
  return {
    kind: "run_failed",
    id: factId("run_failed", monitorKey.run_failed(run.runId), deps),
    run_id: run.runId,
    pipeline: run.pipeline,
    ...(run.slug === undefined ? {} : { slug: run.slug }),
    task_key: task.key,
    key: task.key,
    title: task.title,
    status: task.status,
    command: `kodel report ${run.runId}`,
    note: `start the task again, or close it: kodel task set ${task.key} --status <the done status of the tracker>`,
    at: iso(run.endedAt ?? run.startedAt),
    part: "tracker",
  };
}

const APPROVAL_PAGES = 5;

/** What `approvalFacts` needs besides the hash: what the reader said of a task before, and when it first saw a fact. */
export interface ApprovalDeps extends MonitorHash {
  /** The fact of a task as the last read that succeeded gave it: kept while the record cannot be read. */
  previous?: (key: string) => MonitorFact | undefined;
  /** As `FactsDeps.seenAt`, for a record that carries no time of its own. */
  seenAt?: (id: string) => number;
}

const timeOf = (text: string | undefined): number | undefined => {
  const time = Date.parse(text ?? "");
  return Number.isFinite(time) ? time : undefined;
};

/**
 * The tasks an agent made or changed that wait for a person's approval. The whole record is read for
 * the time of the agent's edit: a task changed again waits anew. A record that cannot be read gives no
 * new id: what was said of the task before is kept, and `unread` names it, so the caller does not vouch
 * for the part. A record that is not there, or has no time, has the key of time 0 at every read, and
 * the time of the look that saw it first. Bounded: a tracker with
 * thousands of tasks is not read to its end, and `truncated` says that not all were seen.
 */
export async function approvalFacts(
  tasks: Pick<ServeTasksPort, "list" | "get">,
  deps: ApprovalDeps,
): Promise<{ facts: MonitorFact[]; truncated: boolean; unread: string[] }> {
  const facts: MonitorFact[] = [];
  const unread: string[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; ; page++) {
    if (page === APPROVAL_PAGES) {
      truncated = true;
      break;
    }
    const answer = await tasks.list({
      state: ["todo", "progress"],
      limit: TASK_LIMITS.listMax,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const summary of answer.tasks) {
      if (summary.needs_approval !== true) continue;
      let task: Task | undefined;
      try {
        task = await tasks.get(summary.key);
      } catch {
        // The time of the edit is in the record alone: an id made without it would be a second id of this wait.
        unread.push(summary.key);
        const kept = deps.previous?.(summary.key);
        if (kept !== undefined) facts.push(kept);
        continue;
      }
      const edited = timeOf(task?.agent_edited_at) ?? timeOf(task?.created_at);
      const id = factId("task_approval", monitorKey.task_approval(summary.key, edited ?? 0), deps);
      const stored = edited ?? timeOf(task?.updated_at);
      facts.push({
        kind: "task_approval",
        id,
        key: summary.key,
        title: summary.title,
        status: summary.status,
        command: `kodel task approve ${summary.key}`,
        at: iso(stored ?? deps.seenAt?.(id) ?? 0),
        // A time of this reader's own is no time two processes agree on.
        ...(stored === undefined ? { rank: 0 } : {}),
        part: "tracker",
      });
    }
    if (answer.next === undefined) break;
    cursor = answer.next;
  }
  return { facts, truncated, unread };
}

/** The pipelines proposed outside a run that wait for a person. Throws when the proposals cannot be listed. */
export async function proposalFacts(
  deps: Pick<FactsDeps, "host" | "sha256">,
): Promise<MonitorFact[]> {
  const facts: MonitorFact[] = [];
  for (const record of await deps.host.pipelineProposals()) {
    const view = await deps.host.pipelineProposal(record.name).catch(() => undefined);
    facts.push({
      kind: "proposal",
      id: factId("proposal", monitorKey.proposal(record.name, record.proposed_at), deps),
      name: record.name,
      proposal: record.kind,
      summary: record.summary,
      ...(view?.changes === undefined ? {} : { changes: view.changes }),
      ...(view?.refused === undefined ? {} : { refused: view.refused }),
      command: `kodel pipeline proposals apply ${record.name}`,
      show: `kodel pipeline proposals show ${record.name}`,
      at: iso(record.proposed_at),
      part: "runs",
    });
  }
  return facts;
}
