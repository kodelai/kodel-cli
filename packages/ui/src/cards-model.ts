/**
 * The cards a manager shows in its conversation (`docs/plans/agent_cards.md`), without the page: the check of a card
 * line, and what a gate card says of the gate and the run now. A card is the snapshot of when it was shown; what
 * became of it since is read from the node and only marks it.
 */
import {
  type CardCheck,
  type CardShow,
  type CardSnapshot,
  checkCardShow,
} from "@kodel-ai/pipeline-core/cards";
import type { RunStatus, RunStepStatus, RunView } from "@kodel-ai/run-feed";
import type { CardLine } from "./chat-model";

/** The longest URI the "cannot show" line repeats. */
const URI_CHARS = 120;

/** A card line, checked again as the holder had to check it: the event is trusted only as far as its schema. */
export const checkCardLine = (line: CardLine): CardCheck<CardShow> =>
  checkCardShow({
    tool: line.tool,
    uri: line.uri,
    args: line.args,
    snapshot: line.snapshot,
    at: line.at,
  });

/** The quiet line of a card this window does not draw. */
export function cannotShowText(uri: unknown): string {
  const text = typeof uri === "string" ? uri : "an unknown card";
  return `A card this app cannot show: ${text.length > URI_CHARS ? `${text.slice(0, URI_CHARS - 1)}…` : text}`;
}

/** How long something has waited, the way a list says it: `<1 min`, `14 min`, `3 h`, `2 d`. */
export function waitedText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "<1 min";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** `12:40`, in the page's time zone. */
export function clockText(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** What a gate card shows was decided here, before the node's own record of it is read. */
export interface DecidedHere {
  decision: "approve" | "reject";
  /** The comments that went to the agent with it. */
  sent: number;
  at: number;
}

/** What became of the gate a card shows. */
export type GateLive =
  /** It still waits (or nothing could be read yet: the snapshot stands). */
  | { state: "waiting" }
  | {
      state: "approved" | "rejected";
      /** The person's name as the node recorded it; `you` when it is this device's, or it was decided here. */
      by?: string;
      you: boolean;
      at?: number;
      /** Comments that went to the agent, when decided here. */
      sent?: number;
    }
  /** The run goes on, or ended, without this gate waiting: decided in a way the record does not say, or canceled. */
  | { state: "moved" }
  /** The node no longer keeps the run. */
  | { state: "gone" };

const parsed = (at: string | undefined): number | undefined => {
  const t = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(t) ? t : undefined;
};

/**
 * The gate now: `run` is the run as the node has it (`null`: the node no longer keeps it; `undefined`: not read yet),
 * `here` what this card decided, `me` this device's name.
 */
export function gateLiveOf(
  snapshot: Pick<CardSnapshot<"show_gate">, "node_slug" | "attempt">,
  run: RunView | null | undefined,
  here: DecidedHere | undefined,
  me: string | undefined,
): GateLive {
  if (here !== undefined) {
    return {
      state: here.decision === "approve" ? "approved" : "rejected",
      you: true,
      at: here.at,
      sent: here.sent,
    };
  }
  if (run === null) return { state: "gone" };
  if (run === undefined) return { state: "waiting" };
  const step = run.steps.findLast(
    (s) =>
      s.slug === snapshot.node_slug &&
      (snapshot.attempt === undefined || s.attempt === snapshot.attempt),
  );
  if (step === undefined) return { state: "moved" };
  if (step.status === "waiting")
    return run.status === "running" ? { state: "waiting" } : { state: "moved" };
  if (step.status === "approved" || step.status === "rejected") {
    const by = step.holder?.kind === "human" ? step.holder.decidedBy : undefined;
    const at = parsed(step.endedAt);
    return {
      state: step.status,
      ...(by === undefined ? {} : { by }),
      you: by !== undefined && by === me,
      ...(at === undefined ? {} : { at }),
    };
  }
  return { state: "moved" };
}

/** The words of a decided gate: `approved by you · 12:40`. */
export function decidedText(live: Extract<GateLive, { by?: string }>): string {
  const what = live.state === "approved" ? "approved" : "sent back";
  const who = live.you ? " by you" : live.by !== undefined ? ` by ${live.by}` : "";
  return `${what}${who}${live.at === undefined ? "" : ` · ${clockText(live.at)}`}`;
}

/** Where the run stands now: the step it is at, or how it ended. */
export type RunNow =
  | {
      kind: "at";
      name: string;
      status: RunStepStatus;
      /** Its place among the run's steps, and how many those are. */
      index: number;
      of: number;
      since?: number;
    }
  | { kind: "over"; status: RunStatus };

export function runNowOf(run: RunView): RunNow | undefined {
  if (run.status !== "running") return { kind: "over", status: run.status };
  const step = run.steps.findLast((s) => s.status === "running" || s.status === "waiting");
  if (step === undefined) return undefined;
  const slugs = [...new Set(run.steps.map((s) => s.slug))];
  const since = parsed(step.startedAt);
  return {
    kind: "at",
    name: step.name,
    status: step.status,
    index: slugs.indexOf(step.slug) + 1,
    of: slugs.length,
    ...(since === undefined ? {} : { since }),
  };
}
