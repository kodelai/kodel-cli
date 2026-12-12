/** What the screens know about a run: the engine's state boiled down to what a person looks at. */
// The shapes are the node's API contract (`@kodel-ai/node-client`); the screens of the terminal read them too.
import type { Need } from "@kodel-ai/node-client";

export type {
  Activity,
  AgentSession,
  AgentWords,
  AttachmentVersionView,
  AttachmentView,
  Attempt,
  ChangeSummary,
  CheckLine,
  CheckResult,
  CodeCheckView,
  Comment,
  DecisionOutcome,
  DecisionRef,
  Finding,
  GateCode,
  GateDetail,
  LogEntry,
  Metrics,
  Need,
  OpenQuestion,
  Session,
  Status,
  StepLine,
  StepState,
  Visit,
} from "@kodel-ai/node-client";
export { decisionKey, formatAge, sortSessions } from "@kodel-ai/node-client";

/** The word in the list for what is asked. */
export const NEED_TAG: Record<Need, string> = {
  hand_edit: "hand edit",
  pipeline_edit: "pipeline edit",
  paused: "paused",
  approve: "approve",
  answer: "answer",
};

/** What `a` and `r` mean for each need; a need without a key has no such decision. */
export const NEED_KEYS: Record<Need, { a?: string; r?: string }> = {
  hand_edit: { a: "accept as it is" },
  pipeline_edit: { a: "accept", r: "discard" },
  paused: { a: "resume" },
  approve: { a: "approve", r: "reject" },
  // A question is answered on the page or with `kodel answer`: no key here chooses its options.
  answer: {},
};

export const QUIET_MS = 5 * 60_000;
/** Engine work that has not shown a sign of life for this long is not "working". */
export const HEARTBEAT_STALE_MS = 60_000;

/**
 * How a file's diff is read: from where the run reached the gate `since` (the run's start when absent), and with
 * every line of the file as context (`full`), so the new text can be read from it.
 */
export interface DiffOptions {
  since?: { node: string; attempt: number };
  full?: boolean;
}

/** A file's diff, once it has been read. */
export type DiffState =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "missing" }
  | { kind: "error"; message: string };
