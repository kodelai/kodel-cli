/**
 * One line of the feed a person reads, and what hangs off it (the body of an action, a permission, an approval, an
 * offer). The field names are those of Kodel Server's `AgentWorkEntry`, so an entry built here is assignable to it.
 */

export type FeedEntryKind =
  | "prompt"
  | "response"
  | "tool_call"
  | "reasoning"
  | "task_offer"
  | "subagent"
  | "pipeline_step"
  | "turn_failed";

/** The decision on a tool call that goes through approval, kept on the call's own line. */
export interface FeedPermission {
  /** `aborted`: the turn closed before anyone decided. */
  status: "pending" | "allowed" | "denied" | "aborted";
  /** Who decided: a person, the autonomy policy, or a rule of the session. */
  via?: "user" | "policy" | "rule";
  /** Which policy allowed it, for `via: policy`. */
  policy?: string;
  /** The rule that matched (`via: rule`), or the rule this decision created (`always`). */
  rule?: { tool: string; class: string; detail: string };
  /** The person chose "allow in this session", which created a rule. */
  always?: boolean;
  note?: string;
}

export interface FeedEntry {
  id: string;
  kind: FeedEntryKind;
  at: string;
  duration_ms: number;
  tokens_input: number;
  tokens_output: number;
  title: string;
  tool_name: string;
  /** A machine word (a step's status, `aborted`); a client translates it. */
  decision: string;
  status: "ok" | "error";
  has_body: boolean;
  source: "telemetry" | "proxy";
  preview?: string;
  /** The whole text, when the event carried it. */
  text?: string;
  /** The machine code a turn failed with, for a hint. */
  error_code?: string;
  /** The text is still being written. */
  streaming?: boolean;
  /** A tool call with no result yet (it runs or waits for approval). */
  pending?: boolean;
  permission?: FeedPermission;
  lines_added?: number;
  lines_removed?: number;
  change_kind?: "create" | "modify" | "delete";
  file_path?: string;
  edit?: boolean;
  /** The line stands between turns (a step that did not run in this session), not inside one. */
  between_turns?: boolean;
  /** The same message started a second turn (the step was handed back to the agent): a mark, not a new prompt. */
  repeat?: boolean;
}

export interface FeedEntryBody {
  input: string;
  output: string;
  title: string;
  /** The body exists but the viewer may not read it: not the same as empty. */
  hidden?: boolean;
}

/** The class of an action, as the engine's classifier names it. */
export type ActionClass = "read" | "edit" | "exec-safe" | "exec" | "outside" | "destructive";

export type ApprovalDecision = "approve" | "approve_always" | "deny";

export interface Approval {
  id: string;
  /** The tool call it is about: the decision lands on that call's line. */
  callId?: string;
  actionClass: ActionClass;
  tool: string;
  /** What exactly the agent wants to do: a command, a path. */
  summary: string;
  /** The JSON input of an edit or a write, from the `tool.call` of the same call. */
  input?: string;
  /** The engine cut the input; only `summary` can be shown. */
  truncated?: boolean;
  status: "pending" | "approved" | "denied" | "aborted";
  decidedBy?: string;
  note?: string;
  decidedAt?: string;
}

/** The agent offers to make a task of the work. */
export interface Offer {
  id: string;
  /** The default title: the first line of the person's request the work started from. */
  prefillTitle: string;
}

export function baseEntry(id: string, kind: FeedEntryKind, at: string): FeedEntry {
  return {
    id,
    kind,
    at,
    duration_ms: 0,
    tokens_input: 0,
    tokens_output: 0,
    title: "",
    tool_name: "",
    decision: "",
    status: "ok",
    has_body: false,
    source: "telemetry",
  };
}
