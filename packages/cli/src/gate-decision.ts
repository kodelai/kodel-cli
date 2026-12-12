/**
 * The checks of a decision at a gate or a pause, in one place for `kodel gate`, `kodel resume` and
 * the terminal UI, so they cannot drift apart. Two phases: `prepare*` looks at the run and says what
 * the person must be asked; `commit*` writes the decision. The terminal UI asks its question and
 * writes much later than the command does, so it turns on `recheck`: the commit then looks at the run
 * again and refuses when what was shown is no longer what is true. The command does not.
 *
 * This module is not a security boundary: the entry points decide who may call it (`requireHuman`).
 */
import type { ChangeReport, PendingFound } from "@kodel-ai/local";
import type {
  DecidedVia,
  Decision,
  GateAttachments,
  PipelineSpec,
  RunState,
} from "@kodel-ai/pipeline-core";
import {
  ATTACHMENTS_MOVED,
  changesFingerprint,
  gateAttachmentsText,
  gateChangesText,
  gateCommentsText,
} from "./decide-text";
import { plain } from "./plain";

/** How long a command (or the UI at quit) stays for the work a decision led into. */
export const WORK_WAIT_MS = 30 * 60_000;

/**
 * A refusal in words for the person. `needs_reason`: the UI answers it by asking for one.
 * `comments_undecided`: an approval of a step with comments that does not say what becomes of them;
 * the UI asks the person (`comments` is what they are asked about).
 */
export class DecisionRefused extends Error {
  constructor(
    message: string,
    readonly code?: "needs_reason" | "comments_undecided",
    readonly comments?: { csv: string; count: number },
  ) {
    super(message);
  }
}

/** What an approval does with the comments recorded at the step. */
export type CommentsChoice = "carry" | "drop";

/** The part of a run the decisions need; `LocalRun` fits it. */
export interface DecisionRun {
  readonly runId: string;
  foreignRoot?(): Promise<string | undefined>;
  state(): Promise<RunState>;
  pendingChange(state?: RunState): Promise<PendingFound | undefined>;
  changesSinceGate(node: string): Promise<ChangeReport>;
  gateResults(node: string): Promise<{ csv: string; count: number } | undefined>;
  /** The attachments the run keeps, on a host that keeps them (T-45). */
  gateAttachments?(node: string): Promise<GateAttachments>;
  /** The commit the run's worktree is at; none without a repository or a commit. */
  head?(): Promise<string | undefined>;
  /** The pipeline of a version the run has had (`LocalRun.specFor`): whether a `merge` stands on a gate. */
  specFor?(hash: string): Promise<PipelineSpec>;
  decideHuman(
    node: string,
    decision: "approved" | "rejected",
    reason?: string,
    byAgent?: undefined,
    /** The attachments the person was shown: compared under the run's lock (see `LocalRun.decideHuman`). */
    seen?: { attachments: string | undefined },
    /** Over the node's local socket: the journal marks it (`decided_via`). */
    source?: DecidedVia,
    /** What an approval does with the comments recorded at the step; needed when there are some. */
    comments?: CommentsChoice,
    /** The commit the person was shown; an approval keeps it for a `merge` that names the step. */
    head?: string,
  ): Promise<Decision>;
  /** `warning`: the session of an engine step whose outcome was unknown could not be judged. */
  resume(node?: string, source?: DecidedVia): Promise<Decision & { warning?: string }>;
}

/** The decisions at a gate or a pause go after the pipeline change that is waiting, not before it. */
export async function refuseWhilePending(
  run: DecisionRun,
  ignore: boolean,
  offerIgnore = true,
): Promise<void> {
  if (ignore) return;
  const found = await run.pendingChange().catch(() => undefined);
  if (!found?.info.blocking) return;
  throw new DecisionRefused(
    `a change of the pipeline of run ${run.runId} is waiting for you: look at it and accept it with "${plain(found.info.apply)}", or put the pipeline file back as it was.${offerIgnore ? " To decide here without it: --ignore-pending-change" : ""}`,
  );
}

/** The sentence about a run another checkout made; the command prints it, the UI asks with it. */
export function foreignText(runId: string, root: string): string {
  return `Run ${plain(runId)} was made by the checkout at ${plain(root)}, not this one: you are deciding on its behalf, and the work that follows the decision runs in this checkout.`;
}

export interface GateInput {
  decision: "approve" | "reject";
  /** Which step, when more than one waits; the UI always names it. */
  node?: string;
  reason?: string;
  /** The attempt the person looked at; the command has none. */
  expectAttempt?: number;
  ignorePendingChange?: boolean;
  /** The command names its flag in a refusal; the screen has none to name. */
  offerIgnore?: boolean;
  /** What an approval does with the comments recorded at the step; asked for when there are some. */
  comments?: CommentsChoice;
  /** The commit the person was shown (the head of the pull request), recorded with the decision. */
  head?: string;
  /**
   * A page decides (`web/handler.ts`): an approval of a gate a `merge` stands on must name the commit the page
   * showed, never take the one the run is at now. The command and the terminal approve the commit the run is at.
   */
  headRequired?: boolean;
}

export interface PreparedGate {
  runId: string;
  decision: "approve" | "reject";
  node: string;
  attempt: number;
  /** Asked in this order; every answer must be yes before anything is written. */
  questions: string[];
  /** What the person is shown, to be compared at the write. */
  found: ChangeReport;
  comments: { csv: string; count: number } | undefined;
  /** What the approval does with `comments`, when there are some. */
  commentsChoice: CommentsChoice | undefined;
  /** The attachments the person is shown; an approval is held against their fingerprint. */
  attachments: GateAttachments | undefined;
  /** The root of the checkout that made the run, when it is not this one. */
  foreign: string | undefined;
  /** The commit the person was shown, recorded with the decision. */
  head?: string;
}

export async function prepareGateDecision(
  run: DecisionRun,
  input: GateInput,
): Promise<PreparedGate> {
  await refuseWhilePending(run, input.ignorePendingChange === true, input.offerIgnore !== false);
  const state = await run.state();
  const waiting = state.active.filter((v) => v.phase === "human");
  if (input.node === undefined && waiting.length > 1) {
    throw new DecisionRefused(
      `run ${run.runId} waits for a decision at ${waiting.length} steps: ${waiting
        .map((v) => `"${plain(v.node)}"`)
        .join(", ")}. Say which with --node <slug>`,
    );
  }
  const node = input.node ?? waiting[0]?.node;
  const visit = waiting.find((v) => v.node === node);
  if (!node || !visit) {
    throw new DecisionRefused(
      `run ${run.runId} is not waiting for a decision${input.node ? ` at "${plain(input.node)}"` : ""}`,
    );
  }
  if (input.expectAttempt !== undefined && visit.attempt !== input.expectAttempt) {
    throw new DecisionRefused(
      `"${plain(node)}" is no longer at the attempt you looked at (it was decided or reworked meanwhile); look again`,
    );
  }
  if (
    input.decision === "approve" &&
    input.headRequired === true &&
    input.head === undefined &&
    (await mergeStandsOn(run, state, node))
  ) {
    throw new DecisionRefused(
      `a merge stands on the approval of "${plain(node)}", and this approval names no commit you were shown: open the gate again and approve it once it shows the commit`,
    );
  }
  // What the agent did after the run stopped here is not what the checks saw. When that cannot be
  // told (the record is gone, or git fails: something an agent could make happen), it is said so
  // and approving needs one more yes. "Nothing changed" is only ever shown when the engine really
  // compared the files.
  const found = await run.changesSinceGate(node);
  // What the agent recorded as the person's comments goes back with a rejection, or on with an
  // approval that carries them, so it is shown before the person confirms: the agent's wording, not
  // necessarily theirs. An approval says what becomes of them; nothing chooses for the person.
  const recorded = await run.gateResults(node);
  if (input.decision === "reject" && !input.reason && !recorded) {
    throw new DecisionRefused('a rejection needs a reason: --reason "..."', "needs_reason");
  }
  if (input.decision === "approve" && recorded && input.comments === undefined) {
    throw new DecisionRefused(
      `${recorded.count} comment(s) were recorded at "${plain(node)}": say whether they go to the next step (--with-comments) or are dropped (--drop-comments)`,
      "comments_undecided",
      recorded,
    );
  }
  const comments =
    input.decision === "reject" || (recorded && input.comments === "carry") ? recorded : undefined;
  const commentsChoice = input.decision === "approve" && recorded ? input.comments : undefined;
  const attachments = await run.gateAttachments?.(node);
  const verb = input.decision === "approve" ? "Approve" : "Reject";
  const questions = [
    [
      gateChangesText(found),
      gateAttachmentsText(attachments, run.runId),
      comments
        ? gateCommentsText(comments, input.decision === "approve" ? "carry" : "reject")
        : undefined,
      recorded && commentsChoice === "drop"
        ? `${recorded.count} comment(s) recorded at this step will be dropped.`
        : undefined,
      `${verb} "${plain(node)}" of run ${plain(run.runId)}?`,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n"),
  ];
  if (found.kind === "unavailable" && input.decision === "approve") {
    questions.push(
      "Approve although what changed since the run stopped here could not be checked?",
    );
  }
  const foreign = await run.foreignRoot?.().catch(() => undefined);
  // An approval is of the commit the person saw: a page names it; the command and the terminal approve the commit
  // the run is at now. A commit that moved since the page was drawn is refused, so the person looks again.
  const head = input.decision === "approve" ? await headToApprove(run, input.head) : input.head;
  return {
    runId: run.runId,
    decision: input.decision,
    node,
    attempt: visit.attempt,
    questions,
    found,
    comments: recorded,
    commentsChoice,
    attachments,
    foreign,
    ...(head === undefined ? {} : { head }),
  };
}

/** Whether a `merge` of the run's pipeline names the gate as its approval; closed (yes) when that cannot be read. */
async function mergeStandsOn(run: DecisionRun, state: RunState, node: string): Promise<boolean> {
  if (run.specFor === undefined) return true;
  let spec: PipelineSpec;
  try {
    spec = await run.specFor(state.specHash);
  } catch {
    return true;
  }
  return spec.nodes.some((n) => n.kind === "merge" && n.params.approval === node);
}

/** The commit an approval records: the one the person was shown, while the run is still at it; else the run's own. */
async function headToApprove(
  run: DecisionRun,
  shown: string | undefined,
): Promise<string | undefined> {
  const now = await currentHead(run, shown);
  if (shown !== undefined && now !== undefined && shown !== now) {
    throw new DecisionRefused(movedText(shown, now));
  }
  return shown ?? now;
}

/**
 * The run's commit now, for an approval. Fail closed: a head that cannot be read, or that is gone while the
 * person was shown one, cannot be compared with what they saw, so the approval is refused rather than
 * recorded unchecked.
 */
async function currentHead(
  run: DecisionRun,
  shown: string | undefined,
): Promise<string | undefined> {
  if (!run.head) return undefined;
  let now: string | undefined;
  try {
    now = await run.head();
  } catch {
    // Nothing was shown, so there is nothing to tie the approval to: the state's own checks decide.
    if (shown === undefined) return undefined;
    throw new DecisionRefused(HEAD_UNREADABLE);
  }
  if (shown !== undefined && now === undefined) throw new DecisionRefused(HEAD_UNREADABLE);
  return now;
}

const HEAD_UNREADABLE =
  "the run's commit could not be read, so the approval cannot be tied to the commit you saw: look again";

const movedText = (shown: string, now: string): string =>
  `the run's commit moved since you looked (you saw ${shown.slice(0, 12)}, it is now at ${now.slice(0, 12)}): look again`;

const isShared = (report: ChangeReport) => report.kind === "changes" && report.note !== undefined;

/**
 * Writes the decision. `recheck` (the UI) first looks at the run again: it refuses unless the step
 * still waits at the attempt that was shown, no change of the pipeline blocks, the comments are the
 * ones that were shown (and a rejection without a typed reason still has some), and the files are not
 * worse than shown. A different set of files is kept only while other branches of a fork were
 * running (the tree is one; T-40), as the dialog does.
 */
export async function commitGateDecision(
  run: DecisionRun,
  prepared: PreparedGate,
  reason: string | undefined,
  options: { recheck?: boolean; source?: DecidedVia } = {},
): Promise<Decision> {
  if (options.recheck) await recheckGate(run, prepared, reason);
  // Always, for the command too: a version written after the person looked (a sibling branch of a
  // fork goes on writing while a gate waits) is something they have not seen. Not relaxed for a
  // shared tree: an attachment has a writer and a number, so whose write it is can be told.
  const approving = prepared.decision === "approve" && run.gateAttachments !== undefined;
  if (approving && run.gateAttachments) {
    const now = await run.gateAttachments(prepared.node);
    if (now.fingerprint !== prepared.attachments?.fingerprint) {
      throw new DecisionRefused(ATTACHMENTS_MOVED);
    }
  }
  // The same comparison is made again under the run's lock, with the write: a version that lands
  // between the look above and the decision is refused there, not approved unseen.
  return run.decideHuman(
    prepared.node,
    prepared.decision === "approve" ? "approved" : "rejected",
    reason,
    undefined,
    approving ? { attachments: prepared.attachments?.fingerprint } : undefined,
    options.source,
    prepared.commentsChoice,
    prepared.head,
  );
}

async function recheckGate(
  run: DecisionRun,
  prepared: PreparedGate,
  reason: string | undefined,
): Promise<void> {
  const state = await run.state();
  if (prepared.decision === "approve" && prepared.head !== undefined) {
    const now = await currentHead(run, prepared.head);
    if (now !== undefined && now !== prepared.head)
      throw new DecisionRefused(movedText(prepared.head, now));
  }
  const visit = state.active.find((v) => v.node === prepared.node && v.phase === "human");
  if (!visit || visit.attempt !== prepared.attempt) {
    throw new DecisionRefused(
      `"${plain(prepared.node)}" is no longer waiting for this decision (it was decided or reworked meanwhile); look again`,
    );
  }
  await refuseWhilePending(run, false, false);
  const comments = await run.gateResults(prepared.node);
  if (prepared.decision === "reject" && !reason && !comments) {
    throw new DecisionRefused(
      "the comments recorded at this step are gone and no reason was given; look again",
    );
  }
  // An approval too: what it carries on or drops is what was shown.
  if (comments?.csv !== prepared.comments?.csv) {
    throw new DecisionRefused(
      "the comments recorded at this step changed while you were reading; look again",
    );
  }
  const now = await run.changesSinceGate(prepared.node);
  if (prepared.found.kind === "changes" && now.kind !== "changes") {
    throw new DecisionRefused(
      "the files could no longer be listed to compare with what was shown; look again",
    );
  }
  if (prepared.found.kind !== "unavailable" && now.kind === "unavailable") {
    throw new DecisionRefused(
      "what changed since the run stopped here can no longer be checked; look again",
    );
  }
  if (
    !isShared(now) &&
    !isShared(prepared.found) &&
    changesFingerprint(now) !== changesFingerprint(prepared.found)
  ) {
    throw new DecisionRefused("the files changed while you were reading; look again");
  }
}

export interface ResumeInput {
  /** Which paused step, when more than one is paused; the UI always names it. */
  node?: string;
  ignorePendingChange?: boolean;
  offerIgnore?: boolean;
}

export interface PreparedResume {
  runId: string;
  /** Exactly what the person named, for the engine call (the record names the pause either way). */
  argNode: string | undefined;
  /** The paused step. */
  node: string;
  question: string;
  /**
   * The resume lifts a stop after the step: every step the run holds after (`stop` pauses), none when
   * no step had settled yet and only the mark goes.
   */
  stop?: string[];
}

export async function prepareResume(run: DecisionRun, input: ResumeInput): Promise<PreparedResume> {
  // Resuming continues the run, which only the checkout that made it does: said before asking.
  const owner = await run.foreignRoot?.().catch(() => undefined);
  if (owner !== undefined) {
    throw new DecisionRefused(
      `run ${plain(run.runId)} belongs to the checkout at ${plain(owner)}; it is resumed from there`,
    );
  }
  await refuseWhilePending(run, input.ignorePendingChange === true, input.offerIgnore !== false);
  const state = await run.state();
  const stop = liftsStop(state, input.node);
  if (stop !== undefined) {
    const named = stop.length === 0 ? "" : ` after "${stop.map(plain).join('", "')}"`;
    return {
      runId: run.runId,
      argNode: input.node,
      node: stop[0] ?? input.node ?? "",
      stop,
      question:
        stop.length === 0
          ? `Run ${run.runId} is marked to stop after its current step. Take the mark off and let it go on?`
          : `Run ${run.runId} stopped${named}, as it was asked to. Let it go on?`,
    };
  }
  if (state.pauses.length === 0 || (state.status !== "running" && state.status !== "paused")) {
    throw new DecisionRefused(`run ${run.runId} is not paused`);
  }
  if (input.node === undefined && state.pauses.length > 1) {
    throw new DecisionRefused(
      `run ${run.runId} is paused at ${state.pauses.length} steps: ${state.pauses
        .map((p) => `"${plain(p.node)}"`)
        .join(", ")}. Say which with --node <slug>`,
    );
  }
  const pause =
    input.node === undefined ? state.pauses[0] : state.pauses.find((p) => p.node === input.node);
  if (!pause) {
    throw new DecisionRefused(`run ${run.runId} is not paused at "${plain(input.node ?? "")}"`);
  }
  return {
    runId: run.runId,
    argNode: input.node,
    node: pause.node,
    question: `Resume run ${run.runId}${state.pauses.length > 1 ? ` at "${plain(pause.node)}"` : ""} with more attempts?`,
  };
}

/**
 * The steps a resume lifts a stop after, when it lifts one: the run is marked to stop after its step
 * and the person names no pause but a `stop` one (or none, when every pause is one). `undefined`: an
 * ordinary resume.
 */
export function liftsStop(state: RunState, node: string | undefined): string[] | undefined {
  if (state.stopAfterStep === undefined) return undefined;
  if (state.status !== "running" && state.status !== "paused") return undefined;
  const stops = state.pauses.filter((p) => p.reason === "stop");
  const lifts =
    node === undefined
      ? state.pauses.every((p) => p.reason === "stop")
      : stops.some((p) => p.node === node);
  return lifts ? [...new Set(stops.map((p) => p.node))] : undefined;
}

export async function commitResume(
  run: DecisionRun,
  prepared: PreparedResume,
  options: { recheck?: boolean; source?: DecidedVia } = {},
): Promise<Decision & { warning?: string }> {
  if (options.recheck) {
    const owner = await run.foreignRoot?.().catch(() => undefined);
    if (owner !== undefined) {
      throw new DecisionRefused(
        `run ${plain(run.runId)} belongs to the checkout at ${plain(owner)}; it is resumed from there`,
      );
    }
    await refuseWhilePending(run, false, false);
    const state = await run.state();
    if (state.status !== "running" && state.status !== "paused") {
      throw new DecisionRefused(`run ${run.runId} is not paused any more; look again`);
    }
    if (prepared.stop !== undefined) {
      if (state.stopAfterStep === undefined) {
        throw new DecisionRefused(`run ${run.runId} is no longer marked to stop; look again`);
      }
    } else if (!state.pauses.some((p) => p.node === prepared.node)) {
      throw new DecisionRefused(
        `run ${run.runId} is no longer paused at "${plain(prepared.node)}"; look again`,
      );
    }
  }
  return run.resume(prepared.argNode, options.source);
}
