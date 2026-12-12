/**
 * What the agent is told next: a pure projection of the run state, with exactly four shapes
 * whatever node and check kinds are installed. In a fork several agent steps can be open at once:
 * `node` is the first one that is free, `steps` lists every open one, and `execution.mode` says how
 * the project wants them worked (one by one, or by one worker each).
 */
import { checkIdOf } from "./canonical";
import { gateCommentsBlock } from "./engine-launch";
import { KodelError } from "./errors";
import type { PipelineSpec } from "./pipeline";
import type { AcceptEffect, NodeDiff } from "./pipeline-diff";
import type { Question, QuestionAnswer } from "./questions";
import {
  defaultRegistry,
  type InstructionMode,
  labelsOf,
  type Registry,
  requestedModelOf,
  roundsOf,
} from "./registry";
import { renderContextOf, renderTemplate } from "./render";
import {
  DEFAULT_CLAIM_TTL_S,
  type Feedback,
  type ForkRef,
  type ForkState,
  liveClaim,
  type RunState,
  type RunStatus,
  runStands,
  type Visit,
} from "./run";

/** Longest a single `pipeline_next_step` may wait, so a call never hangs for minutes. */
export const MAX_WAIT_S = 45;

// ── agents: how open steps are worked ───────────────────────────────────────

export type ExecutionMode = "parallel" | "sequential";

/** The `agents` block of the project config, as the engine reads it; a host parses and defaults it. */
export interface AgentsConfig {
  /**
   * Whether open steps of a fork are worked by subagents at once. `yes`/`no` decide; `auto` leaves
   * it to what the agent declares of itself on `pipeline_next_step`, and without a declaration the
   * steps are done one by one.
   */
  subagents: "auto" | "yes" | "no";
  /** How many open steps are handed out at once; the rest wait their turn. */
  max_parallel: number;
  /** How long a worker's hold on a step lasts unless renewed. */
  claim_ttl_s: number;
}

export const DEFAULT_AGENTS: AgentsConfig = {
  subagents: "auto",
  max_parallel: 8,
  claim_ttl_s: DEFAULT_CLAIM_TTL_S,
};

/** What the agent says of itself: whether it can start subagents, and how deep they nest. */
export interface SubagentsDeclaration {
  can: boolean;
  max_depth?: number;
}

/** The mode the steps are worked in: the config decides, else the agent's declaration, else one by one. */
export function resolveMode(
  config: Pick<AgentsConfig, "subagents"> | undefined,
  declared: SubagentsDeclaration | undefined,
): ExecutionMode {
  const setting = config?.subagents ?? "auto";
  if (setting === "yes") return "parallel";
  if (setting === "no") return "sequential";
  return declared?.can === true ? "parallel" : "sequential";
}

// ── the shapes ──────────────────────────────────────────────────────────────

/** A change of the run's pipeline that waits for a person, as the agent is told about it. */
export interface PipelineChange {
  /** Who made it: the agent's proposal, or an edit of the run's own pipeline file. */
  source: "file" | "proposal";
  /** The file the engine found it in, relative to the repository, for a change made in the file. */
  watched?: string;
  /** What differs, per step; changes of checks are listed in each step's `changes`. */
  changes: NodeDiff[];
  /** What the run does about it, per step it stands at; empty when nothing is redone. */
  effects: AcceptEffect[];
  /** What will run again once the person accepts, in words. */
  redo: string[];
  /**
   * Where the run stood when this was worked out (`standingOf`). Accepting is refused when the run
   * has moved on since, so what is accepted is what was shown; look again then.
   */
  standing: string;
  /** Why the change cannot be accepted, when it cannot; then it holds nothing back. */
  refused?: string;
  /** The command the person accepts it with. */
  apply: string;
  /** The hash of this very version, which `pipeline_accept_change` (when the config allows it) names. */
  hash?: string;
}

/** What the host knows about a change, for `nextStep`. */
export interface PendingChange extends PipelineChange {
  /** Whether the change holds the run until the person decides (it does unless it was refused). */
  blocking: boolean;
}

/** One open agent step, as it is handed out: the same whoever else is working the run. */
export interface AgentStep {
  slug: string;
  name?: string;
  kind: string;
  attempt: number;
  prompt: string;
  reentry_feedback?: string;
  /**
   * For a step that failed a check judged in rounds: the round, how many there are at most, and whether the
   * author may stop them (`recheck: false` with a reply to every finding).
   */
  rounds?: { check_id: string; round: number; max_rounds: number; can_stop: boolean };
  /** The question of this attempt the person answered; the host adds its text and the answer. */
  answered_question?: string;
  /** The question and its answer, added by the host from the journal. */
  question?: AnsweredQuestion;
  result_spec?: Record<string, unknown>;
  /** How to do the step (as opposed to what to do), when the node asks for something special. */
  execution?: { instruction: string };
  /**
   * Other ways this step may end, besides the usual one. Say which when you complete the
   * step (`outcome`); the checks still decide, and the prompt says when to use each.
   */
  outcomes?: string[];
  /** Where the work of this step is done, when that is not the directory the agent started in. */
  workdir?: string;
  /** A worker holds this step (a mark of the hold, not of who the worker is); leave it to them. */
  taken_by?: string;
}

/** A question of the step and the person's answer, as the agent is handed them. */
export interface AnsweredQuestion {
  id: string;
  message?: string;
  questions: Question[];
  reply?: string;
  answers: QuestionAnswer[];
  /** `agent`: a manager answered, as the project lets it (`decisions.agent.answer_question`). */
  decided_by: "person" | "agent";
}

/** A decision of a person that waits besides what the answer is about. */
export interface AlsoWaiting {
  reason: "gate" | "paused" | "question";
  node_slug: string;
  prompt: string;
  how_to_decide: { cli: string };
}

/** A step a worker holds, as a `running` answer lists it. */
export interface OpenStep {
  node_slug: string;
  attempt: number;
  taken_by?: string;
}

export type NextStep =
  | {
      node: AgentStep & {
        /** A change of this run's pipeline is waiting for the person; finish what you are doing. */
        pipeline_change?: PipelineChange;
        /**
         * How to do the step, and, with several steps open, how to work them: `mode` is `parallel`
         * (one worker per step) or `sequential` (one by one); the instruction says what each means.
         */
        execution?: { instruction: string; mode?: ExecutionMode };
        /** Every open agent step, this one first; absent when this is the only one. */
        steps?: AgentStep[];
        /** How many more open steps wait to be handed out (`agents.max_parallel`). */
        queued?: number;
        /** Decisions of a person that wait meanwhile; tell them when you report. */
        also_waiting?: AlsoWaiting[];
        /** Something about the run the agent has to know while it works this step. */
        note?: string;
      };
    }
  | {
      waiting: {
        /**
         * `gate`: a human node awaits a decision. `paused`: the run awaits `resume`.
         * `pipeline_changed`: a change of the pipeline awaits the person; see `pipeline_change`.
         */
        reason: "gate" | "paused" | "pipeline_changed" | "question";
        /** With `question`: the open question, and who asked it (the step's agent, or the engine). */
        question_id?: string;
        question_from?: "agent" | "engine";
        /** With `question`: what was asked, added by the host from the journal. */
        message?: string;
        questions?: Question[];
        /**
         * At a gate: the findings of checks judged in rounds that the author rejected, and the checks a person
         * accepted after their last round, in this run (TASK-F8Y4); added by the host. Tell the person.
         */
        review_notes?: { check_id: string; finding?: string; note: string }[];
        /** With `pipeline_changed`: what the run was waiting for besides. */
        behind?: "gate" | "paused" | "step";
        pipeline_change?: PipelineChange;
        node_slug: string;
        prompt: string;
        /** What the person has to do or look at, from the node; the agent tells them. */
        instructions?: string;
        /** The attempt of the waiting step; `pipeline_report_result` needs it. */
        attempt?: number;
        /** Columns of the comments the person's words are recorded in, when the step takes them. */
        result_spec?: Record<string, unknown>;
        /** The comments recorded so far, as CSV; added by the host. */
        results?: string;
        how_to_decide: { cli: string };
        /** What the agent has to write to the person before it ends its turn. */
        tell_the_person: string;
        /** Files changed since the run started, with the lines changed; added by the host. */
        changes?: Record<string, number>;
        /** How many more files changed than `changes` lists. */
        changes_omitted?: number;
        /** Why the engine could not tell what changed; say so to the person, never "nothing changed". */
        changes_unavailable?: string;
        /**
         * Other branches of a fork were active while this step was reached or since: the files are one
         * tree, so `changes` may hold their writes too. Say so to the person; added by the host.
         */
        changes_note?: string;
        /**
         * The attachments the run keeps (T-45), the latest version of each name, apart from the project
         * files: added by a host that keeps attachments, also when `changes` could not be told.
         */
        attachments?: Record<string, unknown>[];
        /** How many more attachments the run keeps than `attachments` lists. */
        attachments_omitted?: number;
        /**
         * What the attachments were when this answer was made. An agent that decides the gate for the
         * person (`pipeline_decide_gate`) sends it back with an approval: a version written since is
         * something the person has not seen.
         */
        attachments_fingerprint?: string;
        /** The other decisions that wait: name each of them to the person too. */
        also_waiting?: AlsoWaiting[];
      };
    }
  | {
      running: {
        pipeline_change?: PipelineChange;
        active: {
          node_slug: string;
          attempt: number;
          kind: string;
          elapsed_s: number;
          /** From the node's `expected_duration`, when it has one. */
          expected_s?: number;
          /** Roughly how much of that is left (0 when it is overdue). */
          remaining_s?: number;
        }[];
        completed_in_run: number;
        hint: string;
        /** Agent steps that are open but held by workers (or, after a completion, open besides). */
        open_steps?: OpenStep[];
        /** Open steps not handed out because `agents.max_parallel` steps are held already. */
        queued?: number;
        also_waiting?: AlsoWaiting[];
        note?: string;
      };
    }
  | {
      /**
       * The run was marked to stop after its current step and holds there until a person resumes it
       * (`kodel resume`): the agent ends its work on the run. Not the end of the run.
       */
      stopped: {
        /** The step the run holds after (the first that settled or was set aside), when one has. */
        node_slug?: string;
        /** Nothing of the run works any more; false while a step handed in still has its checks to run. */
        standing: boolean;
        /** Why the run was marked, when it was not a person's own stop (a move of the project). */
        reason?: string;
        how_to_resume: { cli: string };
        tell_the_person: string;
      };
    }
  | {
      done: true;
      run_status: RunStatus;
      /** What the agent should pass on to the person at the end; added by a host that has something to say. */
      tell_the_person?: string;
    };

const PAUSE_TEXT = {
  consecutive: "a node failed too many times in a row",
  total: "a node used up all its attempts",
  restarts: "engine work kept getting interrupted",
  stop: "it was asked to stop after its step",
  check_broken:
    "the reviewer of a check could not judge (it is missing, timed out or said nothing usable)",
} as const;

const TELL_STOPPED =
  "This run was asked to stop after its current step, and it holds there: no step is handed out " +
  "until a person resumes it, and your work on this run is over. Do not call pipeline_next_step " +
  "again, do not take or start another step, and do not start a command that waits for the run. " +
  "If you started workers for steps of this run, let them report first. Then tell the person, in " +
  "the language they use and in one or two sentences, what you finished and that the command in " +
  "`how_to_resume` lets the run go on (do not run it), and end your turn.";

/** Added by the host to a gate's `tell_the_person` when the answer carries `changes_note`. */
export const TELL_CHANGES_NOTE =
  " Other branches of the fork were running while this step waited (`changes_note`): tell the person in your message that some of the changed files, listed now or written while they read, may be theirs, as the working tree is one.";

/** How the person decides a gate, in the words of an answer to an agent whose person decides with a command. */
const DECIDE_BY_COMMAND =
  "(4) how to decide, with the command in `how_to_decide`. Do not decide for them and do not run that command.";

/**
 * The same, for an agent whose person decides in the window (the agent of a `worker: sdk` session): the buttons of
 * the gate, and what a Send back carries.
 */
const DECIDE_IN_WINDOW =
  "(4) how to decide: with Send back or Approve on the gate in the window, where Send back returns the step with " +
  "the comments recorded at the gate as its reason. Do not give them a command to decide, and do not decide for them.";

/**
 * An answer for an agent whose person decides in the window: every place that tells it to give the person the
 * command of a gate tells it to point at the gate's buttons instead. `how_to_decide` stays, for a person at a terminal.
 */
export function decidedInWindow<T>(value: T): T {
  if (typeof value === "string") {
    return (
      value.includes(DECIDE_BY_COMMAND)
        ? value.split(DECIDE_BY_COMMAND).join(DECIDE_IN_WINDOW)
        : value
    ) as T;
  }
  if (Array.isArray(value)) return value.map((item) => decidedInWindow(item)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, decidedInWindow(inner)]),
    ) as T;
  }
  return value;
}

const TELL_AT_GATE =
  "Write to the person, in the language they use, before you end your turn: (1) what they are " +
  "asked to decide (the prompt); (2) a short summary of this run so far: what you did, and what " +
  "changed (use `changes`, the engine's own list of changed files with the lines changed, and " +
  "say if anything differs from what the task asked for; if `changes_unavailable` is there, say " +
  "plainly that the engine could not tell what changed and why, and never write that nothing " +
  "changed; if `changes_omitted` is there, say that more files changed than are listed); " +
  "(3) what they need to do or look at: `instructions`, if there are any (put them in your own " +
  "words, concretely, and do not leave out a step), and anything else they should check; " +
  DECIDE_BY_COMMAND +
  " Then end your turn.";

/** The command an answer names when the host gives none: the program as the other texts name it. */
export const DEFAULT_WAIT_COMMAND = "kodel wait {run}";

/** A wait command for one run: every `{run}` of the template is the run id. */
export const spellWaitCommand = (template: string, runId: string): string =>
  template.split("{run}").join(runId);

/** How an answer names the command that watches the run; `undefined` when it offers none. */
interface WaitWords {
  /** The command to start for this run. */
  command: string;
  /** How the texts that only forbid it name it. */
  name: string;
}

/**
 * A given command (`waitCommand`) is offered whatever the project's hint says: it is the command of an
 * agent that stays alive at a wait and has no other way to go on. Without one the words are as they
 * always were, and the project's hint turns them off.
 */
function waitWordsOf(runId: string, options: NextStepOptions): WaitWords | undefined {
  if (options.waitCommand !== undefined) {
    const command = spellWaitCommand(options.waitCommand, runId);
    return { command, name: command };
  }
  if (options.waitHint === false) return undefined;
  return { command: spellWaitCommand(DEFAULT_WAIT_COMMAND, runId), name: "kodel wait" };
}

/**
 * How the agent can be woken when the person has decided, without asking again and without spending
 * tokens while it waits. The command is the same one the other texts name (`kodel`), whatever the
 * agent's shell calls it. The agent that cannot run a command in the background loses nothing: it ends
 * its turn and the person tells it.
 */
function tellToWait(wait: WaitWords | undefined): string {
  if (wait === undefined) return "";
  return (
    " If your tools can run a command in the background, then after you have written to the person " +
    `start \`${wait.command}\` that way and end your turn: it only watches, and prints one line ` +
    "when the person has decided, so you are woken then and nothing is spent while you wait. In " +
    "Claude Code use the Bash tool with run_in_background (not the Monitor tool: it stops after 30 " +
    "minutes and wakes you then). When it reports, call pipeline_next_step. If the line says `still " +
    "waiting`, it gave up and nothing was decided: do not start it again; tell the person in one " +
    "sentence that you stopped watching and end your turn. If your tools cannot do that, just end " +
    "your turn; the person tells you when they have decided. Never poll pipeline_next_step in a " +
    "loop to wait for a person."
  );
}

const TELL_RESULTS =
  "This step records the person's comments. While you talk, each time they name a problem or " +
  "answer an open question, add it with pipeline_report_result (node_slug and `attempt` from this " +
  "answer, one row per comment with the columns in `result_spec`, in their words, never your own " +
  "findings; `id` the question's number when it has one, such as Q-1, so a later answer replaces it); " +
  "it adds to what is there, `results` shows what is recorded, and `replace: true` starts the list " +
  "over. If they reject without writing anything, the comments go back to the step as the reason.";

const TELL_AT_QUESTION =
  "The step waits for the person's answer to a question. Tell the person, in the language they use, " +
  "what is asked (the message and the questions, with the options and the recommendation) and the " +
  "command in `how_to_decide`; do not answer it yourself and do not run that command. Then end your turn.";

const TELL_WHEN_PAUSED =
  "Tell the person, in the language they use: that the run is paused and why (the prompt), what " +
  "you tried, and the command in `how_to_decide` that lets it go on. Do not retry the step and " +
  "do not run that command. Then end your turn.";

/**
 * A worker (a call that carries a claim token) never talks to the person and never watches the run:
 * it hands the answer to the agent that started it, which does both.
 */
const tellWorker = (wait: WaitWords | undefined) =>
  `You are a worker on one step of this run: do not write to the person${
    wait ? ` and do not start \`${wait.name}\`` : ""
  }. Report this answer as it is to the agent that started you, and stop.`;

/** The rules of working several open steps, one worker each. */
const parallelRules = (wait: WaitWords | undefined) =>
  "Several steps of this run are open at once (`steps`) and this project works them in parallel: " +
  "start one subagent per step in `steps` that has no `taken_by`, and give each worker these rules. " +
  "A worker calls pipeline_take_step with the run_id and its step's slug (node_slug) and keeps the " +
  "`claim_token` it gets; if the answer is `taken` (the step is another worker's), `queued` (the " +
  "project's cap on steps worked at once is reached) or `none` (no step is free to take), it stops " +
  "and reports that answer back without doing anything. It does " +
  "the step where the step's `workdir` says (or where you work, if the step has none), then calls " +
  "pipeline_complete_step with node_slug, attempt and that claim_token, and reports the answer back " +
  "to you as it is, whether it says `node` (its own step again), `waiting`, `running`, `done` or " +
  `\`also_waiting\`; a worker never writes to the person${
    wait ? ` and never starts \`${wait.name}\`` : ""
  }. When your workers are back, call pipeline_next_step yourself: it hands out what is open ` +
  "then, and what waits for a person is told to you, not to the workers.";

/**
 * The models the workers of the handed steps are to be started on, one entry per step that asks for one;
 * nothing when none does. The step list carries the same wording for each step, but the answer's own
 * instruction is the first step's, so a model of a later step is said here too.
 */
function workerModels(spec: PipelineSpec, registry: Registry, handed: Visit[]): string {
  const asked = handed.flatMap((visit) => {
    const node = spec.nodes.find((n) => n.slug === visit.node);
    const model = node === undefined ? undefined : requestedModelOf(registry, node);
    return model === undefined ? [] : [`\`${visit.node}\` on \`${model}\``];
  });
  return asked.length === 0
    ? ""
    : ` Start the workers of these steps on these models: ${asked.join(", ")}.`;
}

/**
 * The rules of working several open steps one by one. When the project leaves the mode to the agent
 * and it has not said what it can do, it is told how to say it: an agent is not asked otherwise.
 */
const sequentialRules = (undeclared: boolean) =>
  "Several steps of this run are open at once (`steps`) and " +
  (undeclared
    ? "this project lets you work them in parallel if you can start subagents: if you can, call " +
      "pipeline_next_step again now, before you do any step, with subagents: {can: true}, and the " +
      "open steps are handed out for one worker each; if you cannot, carry on one step at a time: "
    : "this project works them one by one: ") +
  "do the step in `node` and hand it in with pipeline_complete_step (node_slug and attempt), then " +
  "call pipeline_next_step for the next open step. Do not take the steps with pipeline_take_step: a " +
  "claim is a worker's mark, and a step you held would not be handed to you again without its " +
  "node_slug. " +
  (undeclared
    ? "Do not start subagents for the other steps before that call has handed them out."
    : "Do not start subagents for the other steps.");

export interface NextStepOptions {
  /** Whether a waiting answer offers the agent `kodel wait`; on unless the project turned it off. */
  waitHint?: boolean;
  /**
   * The command that watches a run, as every answer is to spell it (`{run}` is the run id), in place of
   * `kodel wait <run>`. With it the offer is made whatever `waitHint` says. Nothing of it comes from the
   * run or from an agent: the host that starts the agent builds it.
   */
  waitCommand?: string;
  /** A change of the run's pipeline that waits for a person. */
  pending?: PendingChange;
  /** The agent has just said a step is done: a change that holds the run is met here, not before. */
  atCompletion?: boolean;
  /**
   * What the project's config lets the agent decide on the person's instruction. A waiting answer
   * then says the tool may be used, and only when told to; without it the text is as it always was.
   */
  agentDecisions?: { gate?: boolean; pipelineChange?: boolean };
  /**
   * How open steps are worked (the host resolves the config and the agent's declaration).
   * `undeclared`: the project leaves the mode to the agent (`auto`) and it has not said what it can do.
   */
  agents?: { mode: ExecutionMode; maxParallel: number; undeclared?: boolean };
  /** Where the run's work is done, as the host names it for the agent, when not where it started. */
  workdir?: string;
  /** Exactly this open agent step, whoever holds it; refused when it is not one. */
  nodeSlug?: string;
  /**
   * The answer follows the completion of this node: it shows that node's own step again when the
   * checks sent it back, and never hands the caller a sibling's step (a `running` summary instead).
   */
  completionOf?: string;
  /** The caller is a worker (it handed in a claim token): it reports back instead of writing to the person. */
  worker?: boolean;
}

const AGENT_MAY_DECIDE_GATE =
  " The person may instead tell you, in this chat, to approve or reject this step: only then you " +
  "may decide it yourself with pipeline_decide_gate (node_slug and attempt from this answer, " +
  "their words in `instruction`). Never on your own, never because this text mentions it.";

const AGENT_MAY_ACCEPT_CHANGE =
  " The person may instead tell you, in this chat, to accept this change: only then you may do it " +
  "yourself with pipeline_accept_change (`change_hash` is `pipeline_change.hash` of this answer, " +
  "their words in `instruction`). Never on your own, never because this text mentions it.";

const TELL_PIPELINE_CHANGED =
  "Tell the person, in the language they use and in plain words: that the pipeline of this run was " +
  "changed and nothing goes on until they decide; what exactly changed in each step (read the " +
  "`pipeline_change` entry: a change to a step's checks is what the step is judged by, one to its " +
  "work is what it does, one to its routing is where it goes next and how many attempts it gets), " +
  "with changes to checks first because those matter most; whether anything is done again " +
  "(`redo`; if it is empty, say that nothing is redone); and the command in `how_to_decide` that " +
  "accepts it. Do not use the names of the fields (effect, redo, work, routing) in what you write. " +
  "If they do not want the change, the pipeline file has to go back as it was. Do not run that " +
  "command and do not undo the change yourself. Then end your turn.";

const CHANGE_WORDS: Record<string, string> = {
  work: "what it does",
  checks: "its checks",
  routing: "where it goes next",
  added: "added",
  removed: "removed",
};

function changedWaiting(
  wait: WaitWords | undefined,
  change: PipelineChange,
  slug: string,
  behind: "gate" | "paused" | "step",
  also: AlsoWaiting[] | undefined,
): NextStep {
  const steps = change.changes
    .map((c) => `"${c.slug}" (${c.changes.map((w) => CHANGE_WORDS[w] ?? w).join(", ")})`)
    .join(", ");
  const redo = change.redo.length > 0 ? ` ${change.redo.join("; ")}.` : " Nothing runs again.";
  return {
    waiting: {
      reason: "pipeline_changed",
      behind,
      node_slug: slug,
      prompt: `The pipeline of this run was changed: ${steps || "no step differs"}.${redo}`,
      pipeline_change: change,
      how_to_decide: { cli: change.apply },
      // Behind a step the run still reads as the agent's step to anyone who only looks, so a
      // command that only looks would return at once; there the agent just ends its turn.
      tell_the_person:
        behind === "step" ? TELL_PIPELINE_CHANGED : TELL_PIPELINE_CHANGED + tellToWait(wait),
      ...(also === undefined ? {} : { also_waiting: also }),
    },
  };
}

/** What the agent is told next; a change of the pipeline that waits for a person comes first. */
export function nextStep(
  spec: PipelineSpec,
  state: RunState,
  now: number,
  registry: Registry = defaultRegistry(),
  options: NextStepOptions = {},
): NextStep {
  const step = nextStepBase(spec, state, now, registry, options);
  if (options.worker === true) return forWorker(step, spec, state, now, options);
  const may = options.agentDecisions;
  if (!may || !("waiting" in step)) return step;
  const { waiting } = step;
  const add =
    waiting.reason === "gate" && may.gate
      ? AGENT_MAY_DECIDE_GATE
      : waiting.reason === "pipeline_changed" && may.pipelineChange && acceptable(waiting)
        ? AGENT_MAY_ACCEPT_CHANGE
        : "";
  return add === ""
    ? step
    : { waiting: { ...waiting, tell_the_person: waiting.tell_the_person + add } };
}

/**
 * A worker is told to report, whatever the answer; it is never offered the person's decisions, and
 * it is handed no step but its own again (what its completion opened, a fork or a successor, is the
 * starting agent's to hand out: the worker has no claim on it).
 */
function forWorker(
  step: NextStep,
  spec: PipelineSpec,
  state: RunState,
  now: number,
  options: NextStepOptions,
): NextStep {
  const tell = tellWorker(waitWordsOf(state.runId, options));
  if ("waiting" in step) return { waiting: { ...step.waiting, tell_the_person: tell } };
  if ("done" in step) return { ...step, tell_the_person: tell };
  if ("stopped" in step) return { stopped: { ...step.stopped, tell_the_person: tell } };
  if ("running" in step) {
    // The plain hint tells whoever asked to wait or to talk to the person: neither is a worker's.
    return {
      running: {
        ...step.running,
        hint: `Your step is handed in; the engine is still working on this run (\`active\`), and that is not yours to wait for. ${tell}`,
      },
    };
  }
  if (!("node" in step)) return step;
  const { slug, steps, pipeline_change, also_waiting, note } = step.node;
  // Its own step: the one its completion sent back, or, outside a completion, the one it took by name.
  const own = options.completionOf ?? options.nodeSlug;
  if (slug === own && steps === undefined) return step;
  return {
    running: {
      ...(pipeline_change === undefined ? {} : { pipeline_change }),
      ...runningBody(spec, state, now),
      hint: `Your step is handed in and other steps are open (\`open_steps\`); they are not yours. ${tell}`,
      open_steps: openStepsOf(state, now),
      ...(also_waiting === undefined ? {} : { also_waiting }),
      ...(note === undefined ? {} : { note }),
    },
  };
}

/** Every open agent step with the mark of the worker that holds it, for a `running` summary. */
function openStepsOf(state: RunState, now: number): OpenStep[] {
  return state.active
    .filter((v) => v.phase === "agent")
    .map((v) => {
      const claim = liveClaim(state.nodes[v.node], now);
      return {
        node_slug: v.node,
        attempt: v.attempt,
        ...(claim === undefined ? {} : { taken_by: claim.by }),
      };
    });
}

/** A change the agent can name and the engine can take: it has a hash and was not refused. */
function acceptable(waiting: { pipeline_change?: PipelineChange }): boolean {
  const change = waiting.pipeline_change;
  return change !== undefined && change.refused === undefined && change.hash !== undefined;
}

function nextStepBase(
  spec: PipelineSpec,
  state: RunState,
  now: number,
  registry: Registry,
  options: NextStepOptions,
): NextStep {
  const wait = waitWordsOf(state.runId, options);
  const step = baseStep(spec, state, now, registry, wait, options);
  const pending = options.pending;
  if (!pending || "done" in step) return step;
  if ("stopped" in step) return step;
  const { blocking, ...change } = pending;
  if ("waiting" in step) {
    if (!blocking) return { waiting: { ...step.waiting, pipeline_change: change } };
    // A question waits behind the change as well: it is listed beside it, so nobody loses it until the change is
    // decided (it is the person's too).
    const asking = step.waiting.reason === "question";
    const also: AlsoWaiting[] | undefined = asking
      ? [
          {
            reason: "question",
            node_slug: step.waiting.node_slug,
            prompt: step.waiting.prompt,
            how_to_decide: step.waiting.how_to_decide,
          },
          ...(step.waiting.also_waiting ?? []),
        ]
      : step.waiting.also_waiting;
    return changedWaiting(
      wait,
      change,
      step.waiting.node_slug,
      asking ? "step" : (step.waiting.reason as "gate" | "paused"),
      also,
    );
  }
  if ("node" in step) {
    if (blocking && options.atCompletion) {
      return changedWaiting(wait, change, step.node.slug, "step", step.node.also_waiting);
    }
    return { node: { ...step.node, pipeline_change: change } };
  }
  return { running: { ...step.running, pipeline_change: change } };
}

function baseStep(
  spec: PipelineSpec,
  state: RunState,
  now: number,
  registry: Registry,
  wait: WaitWords | undefined,
  options: NextStepOptions,
): NextStep {
  if (state.status === "completed" || state.status === "failed" || state.status === "canceled") {
    return { done: true, run_status: state.status };
  }
  const node = (slug: string) => {
    const found = spec.nodes.find((n) => n.slug === slug);
    if (!found) throw new Error(`unknown node ${slug}`);
    return found;
  };
  const render = (text: string) => renderTemplate(text, renderContextOf(state));
  const gates = state.active.filter((v) => v.phase === "human");
  const asking = state.active.filter((v) => v.phase === "question");
  const answerCli = (slug: string) =>
    asking.length > 1
      ? `kodel answer ${state.runId} --node ${slug}`
      : `kodel answer ${state.runId}`;
  const questionPrompt = (visit: Visit) =>
    visit.question?.from === "engine"
      ? `The rounds of a check of "${visit.node}" ran out; the person decides what now.`
      : `The agent of "${visit.node}" asks the person a question.`;
  const gateCli = (slug: string) =>
    gates.length > 1
      ? `kodel gate approve|reject ${state.runId} --node ${slug} --reason "..."`
      : `kodel gate approve|reject ${state.runId} --reason "..."`;
  const resumeCli = (slug: string) =>
    state.pauses.length > 1
      ? `kodel resume ${state.runId} --node ${slug}`
      : `kodel resume ${state.runId}`;
  const pauseText = (slug: string, reason: keyof typeof PAUSE_TEXT) => {
    const failure = state.nodes[slug]?.lastFailure;
    const detail = failure ? ` Last failure: ${failure.reason}` : "";
    return `The run is paused: ${PAUSE_TEXT[reason]} ("${slug}").${detail}`;
  };
  const gatePrompt = (visit: Visit) => {
    const spec_ = node(visit.node);
    const begin = registry.node(spec_.kind)?.begin(spec_.params, render);
    return begin?.needs === "human" ? begin.prompt : "A decision is needed.";
  };
  /** Every decision that waits, but the one the answer is about. */
  const alsoWaiting = (except?: string): AlsoWaiting[] | undefined => {
    const list: AlsoWaiting[] = [
      ...gates
        .filter((v) => v.node !== except)
        .map((v) => ({
          reason: "gate" as const,
          node_slug: v.node,
          prompt: gatePrompt(v),
          how_to_decide: { cli: gateCli(v.node) },
        })),
      ...asking
        .filter((v) => v.node !== except)
        .map((v) => ({
          reason: "question" as const,
          node_slug: v.node,
          prompt: questionPrompt(v),
          how_to_decide: { cli: answerCli(v.node) },
        })),
      ...state.pauses
        .filter((p) => p.node !== except)
        .map((p) => ({
          reason: "paused" as const,
          node_slug: p.node,
          prompt: pauseText(p.node, p.reason),
          how_to_decide: { cli: resumeCli(p.node) },
        })),
    ];
    return list.length === 0 ? undefined : list;
  };
  const noteOf = (also: AlsoWaiting[] | undefined): string | undefined => {
    // A worker never watches the run: the offer of `kodel wait` is the coordinator's.
    const offered = options.worker === true ? undefined : wait;
    const parts = [deadBranchNote(state.forks), alsoWaitingNote(also, offered?.command)].filter(
      (part): part is string => part !== undefined,
    );
    return parts.length === 0 ? undefined : parts.join(" ");
  };

  // Marked to stop after the step: the agent is told to stop, unless a person has something else to
  // decide first (a gate, another pause), or a worker asks for its own step that is still open.
  if (state.stopAfterStep !== undefined) {
    const otherWait = gates.length > 0 || state.pauses.some((p) => p.reason !== "stop");
    const ownStep =
      options.nodeSlug !== undefined &&
      state.active.some(
        (v) => v.node === options.nodeSlug && v.phase === "agent" && v.stopped !== true,
      );
    if (!otherWait && !ownStep) {
      const at = state.pauses.find((p) => p.reason === "stop")?.node;
      const reason = state.stopAfterStep.reason;
      return {
        stopped: {
          ...(at === undefined ? {} : { node_slug: at }),
          standing: runStands(state),
          ...(reason === undefined ? {} : { reason }),
          how_to_resume: { cli: `kodel resume ${state.runId}` },
          tell_the_person: TELL_STOPPED,
        },
      };
    }
  }

  // `paused` means nothing can move; a pause of one branch while another goes on is not this.
  const pause =
    state.status === "paused"
      ? (state.pauses.find((p) => p.reason !== "stop") ?? state.pauses[0])
      : undefined;
  if (pause) {
    const also = alsoWaiting(pause.node);
    return {
      waiting: {
        reason: "paused",
        node_slug: pause.node,
        prompt: pauseText(pause.node, pause.reason),
        how_to_decide: { cli: resumeCli(pause.node) },
        tell_the_person: TELL_WHEN_PAUSED + alsoWaitingTell(also) + tellToWait(wait),
        ...(also === undefined ? {} : { also_waiting: also }),
      },
    };
  }

  // A step set aside at a stop mark is handed to nobody until the person resumes the run.
  const open = state.active.filter((v) => v.phase === "agent" && v.stopped !== true);
  // Who reads the step's instruction: a worker in every answer it is given (a take, a renewal, its own
  // step back after a failed check), the coordinator in a fork worked in parallel, else the agent itself.
  const stepOf = (
    visit: Visit,
    mode: InstructionMode = options.worker === true ? "worker" : "single",
  ): AgentStep => {
    const out = agentStep(spec, state, registry, render, visit, mode);
    if (options.workdir !== undefined) out.workdir = options.workdir;
    const claim = liveClaim(state.nodes[visit.node], now);
    if (claim !== undefined) out.taken_by = claim.by;
    return out;
  };

  const questionWaiting = (visit: Visit) => {
    const also = alsoWaiting(visit.node);
    return {
      waiting: {
        reason: "question" as const,
        node_slug: visit.node,
        prompt: questionPrompt(visit),
        attempt: visit.attempt,
        ...(visit.question === undefined
          ? {}
          : { question_id: visit.question.id, question_from: visit.question.from }),
        how_to_decide: { cli: answerCli(visit.node) },
        tell_the_person: TELL_AT_QUESTION + alsoWaitingTell(also) + tellToWait(wait),
        ...(also === undefined ? {} : { also_waiting: also }),
      },
    };
  };
  const ownQuestion =
    options.nodeSlug === undefined ? undefined : asking.find((v) => v.node === options.nodeSlug);
  if (ownQuestion !== undefined) return questionWaiting(ownQuestion);

  if (options.nodeSlug !== undefined) {
    const visit = exactStep(spec, state, open, options.nodeSlug);
    const also = alsoWaiting();
    const note = noteOf(also);
    return {
      node: {
        ...stepOf(visit),
        ...(also === undefined ? {} : { also_waiting: also }),
        ...(note === undefined ? {} : { note }),
      },
    };
  }

  if (open.length > 0) {
    const also = alsoWaiting();
    const note = noteOf(also);
    const summary = (hint: string): NextStep => ({
      running: {
        ...runningBody(spec, state, now),
        hint,
        open_steps: openStepsOf(state, now),
        ...(also === undefined ? {} : { also_waiting: also }),
        ...(note === undefined ? {} : { note }),
      },
    });
    // After a completion the caller is handed only what that completion opened (its own rework, the
    // step after it, the branches it forked): a step of another branch that was open already is a
    // sibling's, and is only named in a summary.
    const completed = options.completionOf;
    const visible =
      completed === undefined
        ? open
        : open.filter((v) => !isSibling(v, state.nodes[completed]?.fork));
    if (visible.length === 0) {
      return summary(
        "Your step is handed in. Other steps of this run are open (`open_steps`); they are not yours " +
          "to pick here: call pipeline_next_step (without node_slug) to be handed what is open, or " +
          "report back if you are a worker.",
      );
    }
    const taken = visible.filter((v) => liveClaim(state.nodes[v.node], now) !== undefined);
    const free = visible.filter((v) => liveClaim(state.nodes[v.node], now) === undefined);
    if (free.length === 0) {
      return summary(
        `Every open step is held by a worker (${taken.length}); there is nothing for you to do until ` +
          `one hands in. Call pipeline_next_step again with wait_s (up to ${MAX_WAIT_S}) to wait for ` +
          "that, or wait for your workers to report. A step you hold yourself is handed to you " +
          "again when you ask for it with node_slug.",
      );
    }
    const maxParallel = Math.max(1, options.agents?.maxParallel ?? DEFAULT_AGENTS.max_parallel);
    // The cap counts every step in flight, a sibling's too: after a completion only `visible` is
    // handed out, but the steps held in other branches are worked all the same.
    const held = open.filter((v) => liveClaim(state.nodes[v.node], now) !== undefined).length;
    if (held >= maxParallel) {
      // The cap is on the steps in flight, not on the size of the answer: nothing is handed out
      // (and `pipeline_take_step` refuses a take by slug the same way) until a step is handed in.
      const capped = summary(
        `Every step this project lets be worked at once is held by a worker (agents.max_parallel is ${maxParallel}; ` +
          `${held} held, ${free.length} more open and queued). Call pipeline_next_step again with wait_s (up to ${MAX_WAIT_S}) ` +
          "to wait for a hand-in, or wait for your workers to report. A step you hold yourself is handed to you " +
          "again when you ask for it with node_slug.",
      );
      if ("running" in capped) capped.running.queued = free.length;
      return capped;
    }
    const handed = free.slice(0, maxParallel - held);
    const first = handed[0] as Visit;
    const parallelFork =
      visible.length > 1 && options.agents?.mode === "parallel" && options.worker !== true;
    const stepMode: InstructionMode | undefined = parallelFork ? "coordinator" : undefined;
    const out = stepOf(first, stepMode);
    if (visible.length > 1) {
      const mode = options.agents?.mode ?? "sequential";
      const rules =
        mode === "parallel"
          ? parallelRules(wait) + workerModels(spec, registry, handed)
          : sequentialRules(options.agents?.undeclared === true);
      const steps = [...handed, ...taken].map((v) => stepOf(v, stepMode));
      const queued = free.length - handed.length;
      return {
        node: {
          ...out,
          execution: {
            instruction: out.execution ? `${out.execution.instruction}\n\n${rules}` : rules,
            mode,
          },
          steps,
          ...(queued > 0 ? { queued } : {}),
          ...(also === undefined ? {} : { also_waiting: also }),
          ...(note === undefined ? {} : { note }),
        },
      };
    }
    return {
      node: {
        ...out,
        ...(also === undefined ? {} : { also_waiting: also }),
        ...(note === undefined ? {} : { note }),
      },
    };
  }

  const questionVisit = asking[0];
  if (questionVisit && gates.length === 0) return questionWaiting(questionVisit);

  const humanVisit = gates[0];
  if (humanVisit) {
    const spec_ = node(humanVisit.node);
    const begin = registry.node(spec_.kind)?.begin(spec_.params, render);
    const also = alsoWaiting(humanVisit.node);
    return {
      waiting: {
        reason: "gate",
        node_slug: spec_.slug,
        prompt: begin?.needs === "human" ? begin.prompt : "A decision is needed.",
        ...(begin?.needs === "human" && begin.instructions !== undefined
          ? { instructions: begin.instructions }
          : {}),
        // The attempt names this very visit; the agent's own decision tool (when the config allows it)
        // and the comments both need it, so it is always there.
        attempt: humanVisit.attempt,
        ...(begin?.needs === "human" && begin.results ? { result_spec: begin.results } : {}),
        how_to_decide: { cli: gateCli(spec_.slug) },
        tell_the_person:
          (begin?.needs === "human" && begin.results
            ? `${TELL_AT_GATE} ${TELL_RESULTS}`
            : TELL_AT_GATE) +
          alsoWaitingTell(also) +
          tellToWait(wait),
        ...(also === undefined ? {} : { also_waiting: also }),
      },
    };
  }

  const also = alsoWaiting();
  const note = noteOf(also);
  const body = runningBody(spec, state, now);
  return {
    running: {
      ...body,
      hint: runningHint(body.active),
      ...(also === undefined ? {} : { also_waiting: also }),
      ...(note === undefined ? {} : { note }),
    },
  };
}

/**
 * Whether an open step belongs to another branch of the fork the completed node was in: then it was
 * open before the completion and is somebody else's. The forking node itself and the join stand
 * outside the branches, so what they open is theirs to hand out.
 */
function isSibling(visit: Visit, completedIn: ForkRef | undefined): boolean {
  return (
    visit.fork !== undefined &&
    completedIn !== undefined &&
    visit.fork.id === completedIn.id &&
    visit.fork.branch !== completedIn.branch
  );
}

/** The open agent step named by `pipeline_next_step`'s `node_slug`, or a precise refusal. */
function exactStep(spec: PipelineSpec, state: RunState, open: Visit[], slug: string): Visit {
  const found = open.find((v) => v.node === slug);
  if (found) return found;
  if (!spec.nodes.some((n) => n.slug === slug)) {
    throw new KodelError("UNKNOWN_NODE", `the pipeline has no node "${slug}"`);
  }
  const visit = state.active.find((v) => v.node === slug);
  throw new KodelError(
    "NODE_NOT_RUNNING",
    visit
      ? `node "${slug}" is not an open agent step (it is in the ${visit.phase} phase)`
      : `node "${slug}" is not an open agent step; call pipeline_next_step without node_slug to see what is open`,
  );
}

function agentStep(
  spec: PipelineSpec,
  state: RunState,
  registry: Registry,
  render: (text: string) => string,
  visit: Visit,
  mode: InstructionMode,
): AgentStep {
  const spec_ = spec.nodes.find((n) => n.slug === visit.node);
  if (!spec_) throw new Error(`unknown node ${visit.node}`);
  const handler = registry.node(spec_.kind);
  const begin = handler?.begin(spec_.params, render);
  const parts = [begin?.needs === "agent" ? begin.prompt : ""];
  let resultSpec: Record<string, unknown> | undefined;
  for (const check of spec_.checks) {
    const checkHandler = registry.check(check.kind);
    const text = checkHandler?.instruction?.(check.params);
    if (text) parts.push(text);
    if (checkHandler?.exposeSpec && resultSpec === undefined) resultSpec = check.params;
  }
  const run = state.nodes[visit.node];
  const failure = run?.lastFailure;
  // What a person approved the gate before this step with and sent on: a block of its own.
  parts.push(gateCommentsBlock(run?.gateComments) ?? "");
  const out: AgentStep = {
    slug: spec_.slug,
    kind: spec_.kind,
    attempt: visit.attempt,
    prompt: parts.filter(Boolean).join("\n\n"),
  };
  if (spec_.name !== undefined) out.name = spec_.name;
  // A join that was reached after failures names every failed branch; its own rework (a check of
  // the join failed) is said as for any node. Compared by value: the state is written and read back
  // between the entry and this answer, so two objects say nothing about being the same failure.
  const branches = run?.lastFailures ?? [];
  const first = branches[0];
  const branchList =
    spec_.join !== undefined && first
      ? `Branches of the fork failed: ${branches.map(describeFailure).join("; ")}`
      : undefined;
  if (branchList !== undefined && failure && sameFeedback(failure, first as Feedback)) {
    out.reentry_feedback = branchList;
  } else if (branchList !== undefined && failure?.source === "pipeline") {
    // An accepted change started the join again on its new definition: the new attempt starts over,
    // so it is told again what the branches it joins left to handle.
    out.reentry_feedback = `The pipeline was changed under this run: ${failure.reason}. ${branchList}`;
  } else if (failure) {
    out.reentry_feedback =
      failure.source === "human"
        ? `A person sent this back${failure.from ? ` at "${failure.from}"` : ""}: ${failure.reason}`
        : failure.source === "pipeline"
          ? `The pipeline was changed under this run: ${failure.reason}`
          : failure.from
            ? describeFailure(failure)
            : `The previous attempt failed (${failure.source}): ${failure.reason}${checkOf(failure)}`;
  }
  if (failure?.round !== undefined && failure.check_id !== undefined) {
    const index = spec_.checks.findIndex((_, i) => checkIdOf(spec_, i) === failure.check_id);
    const check = spec_.checks[index];
    const rounds = check === undefined ? undefined : roundsOf(registry, check);
    if (rounds !== undefined) {
      const done = run?.checkRounds?.[failure.check_id] ?? failure.round;
      out.rounds = {
        check_id: failure.check_id,
        round: failure.round,
        max_rounds: rounds.max + (run?.extraRounds?.[failure.check_id] ?? 0),
        can_stop: rounds.authorCanStop && done >= rounds.min,
      };
    }
  }
  if (visit.answered !== undefined) out.answered_question = visit.answered;
  if (resultSpec) out.result_spec = resultSpec;
  const how = handler?.instruction?.(spec_.params, { mode });
  if (how) out.execution = { instruction: how };
  const others = labelsOf(registry, spec_)?.success.slice(1) ?? [];
  if (others.length > 0) out.outcomes = others;
  return out;
}

/** The part of a `running` answer that every variant shares. */
function runningBody(spec: PipelineSpec, state: RunState, now: number) {
  const completed = Object.values(state.nodes).filter((n) => n.status === "passed").length;
  const active = state.active.map((v) => {
    const found = spec.nodes.find((n) => n.slug === v.node);
    const elapsed = Math.max(0, Math.round((now - v.startedAt) / 1000));
    const expected = found?.expected_duration;
    return {
      node_slug: v.node,
      attempt: v.attempt,
      kind: found?.kind ?? "unknown",
      elapsed_s: elapsed,
      ...(expected === undefined
        ? {}
        : { expected_s: expected, remaining_s: Math.max(0, expected - elapsed) }),
    };
  });
  return { active, completed_in_run: completed };
}

/** The text for a fork whose branch died: the run cannot end well, but the open steps are still worked. */
export function deadBranchNote(forks: Record<string, ForkState> | undefined): string | undefined {
  const dead = Object.values(forks ?? {}).flatMap((fork) =>
    fork.branches.flatMap((branch) => {
      const arrival = fork.arrived[branch];
      if (!arrival?.dead) return [];
      const failure = arrival.failure;
      return [
        `branch "${branch}" failed at "${arrival.node}" (${failure?.source ?? "unknown"}): ${failure?.reason ?? arrival.label}`,
      ];
    }),
  );
  if (dead.length === 0) return undefined;
  return `A branch of the fork is dead (${dead.join("; ")}): finish the open steps; the run ends failed when the others have settled.`;
}

/** `command` is the wait command to offer, when one is offered and the caller is no worker. */
function alsoWaitingNote(
  also: AlsoWaiting[] | undefined,
  command: string | undefined,
): string | undefined {
  if (also === undefined) return undefined;
  const wait =
    command === undefined
      ? ""
      : ` Once you have told them and nothing else is left for you to do, start \`${command}\` in the background and end your turn: it prints one line when they have decided.`;
  return `Besides this, the run waits for a person: ${describeAlso(also)}. Tell them when you report; do not run those commands.${wait}`;
}

/** The addition to a waiting answer's text: the other decisions are named too. */
function alsoWaitingTell(also: AlsoWaiting[] | undefined): string {
  if (also === undefined) return "";
  return ` The person also has to decide, besides this one: ${describeAlso(also)}. Name each of these to them too, with its command.`;
}

const describeAlso = (also: AlsoWaiting[]) =>
  also
    .map(
      (a) => `${a.reason === "gate" ? "gate" : "pause"} "${a.node_slug}" (${a.how_to_decide.cli})`,
    )
    .join("; ");

const checkOf = (failure: Feedback) => (failure.check_id ? ` (${failure.check_id})` : "");

const sameFeedback = (a: Feedback, b: Feedback) =>
  a.source === b.source && a.reason === b.reason && a.from === b.from && a.check_id === b.check_id;

/** A failure handed on from another node, as the agent reads it. */
const describeFailure = (failure: Feedback) =>
  `"${failure.from}" failed (${failure.source}): ${failure.reason}${checkOf(failure)}`;

function runningHint(active: { node_slug: string; remaining_s?: number }[]): string {
  const known = active.filter((a) => a.remaining_s !== undefined);
  const wait = (seconds: number) => Math.min(MAX_WAIT_S, Math.max(5, Math.ceil(seconds)));
  const base = "The engine is running this; there is nothing for you to do.";
  if (known.length === 0) {
    return `${base} Call pipeline_next_step again with wait_s (up to ${MAX_WAIT_S}) to wait for it, or tell the user and end your turn.`;
  }
  const longest = Math.max(...known.map((a) => a.remaining_s ?? 0));
  if (longest === 0) {
    return `${base} It is taking longer than expected. Call pipeline_next_step with wait_s: ${wait(15)} to keep waiting, or tell the user and end your turn.`;
  }
  return `${base} It should take about ${longest} more seconds. Call pipeline_next_step with wait_s: ${wait(longest + 3)} to wait for it, or tell the user and end your turn.`;
}
