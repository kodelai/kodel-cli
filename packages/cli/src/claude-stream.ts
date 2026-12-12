/**
 * Claude-specific: reads the `stream-json` lines `claude -p --output-format stream-json --verbose`
 * writes. One parse (`parseClaudeEvent`) turns a line into what it says; from it come one plain line per
 * event for the card of a run (the digest), the session id (`system/init` and `result` carry it), and the
 * events of an sdk session (`claude-sdk.ts`). Pure: the tail is a string, the rules are given. Everything
 * the agent wrote goes through the redaction rules and `plain` before it is a line, and the screen
 * neutralizes it once more when it draws.
 */
import {
  EFFORTS,
  type Effort,
  type ModelChoice,
  type RedactRule,
  redactText,
} from "@kodel-ai/pipeline-core";
import { plain } from "./plain";

/** How many digest lines the card shows. */
export const DIGEST_LINES = 8;
/** How much of the latest record's stdout is read for the digest. */
export const DIGEST_TAIL_BYTES = 256 * 1024;

const TEXT_CHARS = 120;
const COMMAND_CHARS = 60;
const RESULT_CHARS = 80;

/** The one line for every event the parser cannot show; written once per digest. */
export const UNSHOWN_EVENT = "· (an event the TUI cannot show)";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The id in a `session_id` field, when it has the shape `claude` gives; anything else is no id. */
export const sessionIdField = (value: unknown): string | undefined =>
  typeof value === "string" && UUID.test(value) ? value : undefined;

// ── one event of claude's stream-json, by what it says ─────────────────────

/** A block of an `assistant` or `user` message. */
export type ClaudeBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; text: string; isError: boolean };

/** One window of a `rate_limit_event`, when it says how much of it is used. */
export interface ClaudeLimit {
  name: string;
  /** 0..1. */
  used: number;
  /** Milliseconds since the epoch. */
  resetsAt?: number;
}

/** A refusal claude itself made, as `result.permission_denials` lists it. */
export interface ClaudeDenial {
  name: string;
  input?: unknown;
}

export interface ClaudeTokens {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

/**
 * What one event of claude's stream says. The print worker's digest and the sdk adapter read the same
 * parse. `parent` is the `parent_tool_use_id` of an event a subagent made. `quiet` is an event this
 * parser knows and nobody needs to see (a status, a partial event that is not text, a keep-alive).
 */
export type ClaudeItem =
  | { kind: "init"; sessionId?: string; tools: string[]; version?: string }
  | {
      kind: "message";
      role: "assistant" | "user";
      parent?: string;
      blocks: ClaudeBlock[];
      /** How many blocks the message had, those this parser does not read (thinking) among them. */
      count: number;
    }
  | { kind: "partial"; parent?: string; text: string }
  | {
      kind: "result";
      isError: boolean;
      subtype?: string;
      sessionId?: string;
      numTurns?: number;
      durationMs?: number;
      costUsd?: number;
      tokens?: ClaudeTokens;
      /** How full the context is after the turn: its last call's tokens, and the model's window. */
      context?: { used: number; window?: number };
      denials: ClaudeDenial[];
    }
  | { kind: "limits"; limits: ClaudeLimit[] }
  /** claude asks the host something (`can_use_tool`, a dialog, a hook) and waits for a `control_response`. */
  | { kind: "request"; requestId: string; subtype: string; toolName?: string; input?: unknown }
  /** The answer to a control request of the host (`initialize`, `interrupt`). */
  | {
      kind: "response";
      requestId?: string;
      ok: boolean;
      version?: string;
      /** The models `initialize` names (`value`, `displayName`, `description`, the effort levels), at most 64. */
      models?: ModelChoice[];
    }
  /** Work claude left running in the background (a subagent, a command), and its end; `ambient` work is left out. */
  | { kind: "task"; task: string; taskKind: string; description?: string }
  | { kind: "task_end"; task: string; status: "completed" | "failed" | "stopped" }
  | { kind: "quiet" }
  | { kind: "unknown"; why: string };

const parentOf = (event: Record<string, unknown>): string | undefined =>
  typeof event.parent_tool_use_id === "string" && event.parent_tool_use_id !== ""
    ? event.parent_tool_use_id
    : undefined;

const amount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The text of a `tool_result` block: a string, or the text parts of a list. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isObject(part) && typeof part.text === "string" ? part.text : ""))
    .filter((part) => part !== "")
    .join(" ");
}

function blocksOf(content: unknown): ClaudeBlock[] {
  if (!Array.isArray(content)) return [];
  const out: ClaudeBlock[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      out.push({
        type: "tool_use",
        id: typeof block.id === "string" ? block.id : "",
        name: block.name,
        input: block.input,
      });
    } else if (block.type === "tool_result") {
      out.push({
        type: "tool_result",
        id: typeof block.tool_use_id === "string" ? block.tool_use_id : "",
        text: resultText(block.content),
        isError: block.is_error === true,
      });
    }
  }
  return out;
}

function tokensOf(usage: unknown): ClaudeTokens | undefined {
  if (!isObject(usage)) return undefined;
  const input = amount(usage.input_tokens);
  const output = amount(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const read = amount(usage.cache_read_input_tokens);
  const write = amount(usage.cache_creation_input_tokens);
  return {
    input,
    output,
    ...(read === undefined ? {} : { cache_read: read }),
    ...(write === undefined ? {} : { cache_write: write }),
  };
}

/**
 * How full the context is after a turn: the last of the turn's calls to the model (`usage.iterations`), all it read
 * and wrote, and the window of the model that did the most of the turn (`modelUsage`, where a title's small model may
 * appear beside it). Nothing when claude did not say the calls.
 */
function contextOf(usage: unknown, models: unknown): { used: number; window?: number } | undefined {
  if (!isObject(usage) || !Array.isArray(usage.iterations)) return undefined;
  const last = usage.iterations.at(-1);
  if (!isObject(last)) return undefined;
  const used = [
    last.input_tokens,
    last.cache_read_input_tokens,
    last.cache_creation_input_tokens,
    last.output_tokens,
  ].reduce<number>((sum, n) => sum + (amount(n) ?? 0), 0);
  let window: number | undefined;
  let most = -1;
  if (isObject(models)) {
    for (const entry of Object.values(models)) {
      if (!isObject(entry)) continue;
      const size = amount(entry.contextWindow);
      const read =
        (amount(entry.inputTokens) ?? 0) +
        (amount(entry.cacheReadInputTokens) ?? 0) +
        (amount(entry.cacheCreationInputTokens) ?? 0);
      if (size !== undefined && size > 0 && read > most) {
        most = read;
        window = Math.round(size);
      }
    }
  }
  return { used: Math.round(used), ...(window === undefined ? {} : { window }) };
}

/** One window: said only when its use is known (a refusal is all of it). */
function limitOf(name: string, window: Record<string, unknown>): ClaudeLimit[] {
  const utilization = amount(window.utilization);
  const used =
    utilization !== undefined
      ? Math.min(1, utilization)
      : window.status === "rejected"
        ? 1
        : undefined;
  if (used === undefined) return [];
  const resets = amount(window.resetsAt);
  // claude says seconds; a value that is milliseconds already is left as it is.
  const resetsAt =
    resets === undefined ? undefined : Math.round(resets < 1e12 ? resets * 1000 : resets);
  return [{ name, used, ...(resetsAt === undefined ? {} : { resetsAt }) }];
}

/**
 * A `rate_limit_event`. claude 2.1.332 names every window in `unifiedWindows` (`{seven_day: {utilization,
 * resetsAt, status}}`), and at the top only the one the event is about, without its use; an event without
 * `unifiedWindows` is read at the top.
 */
function limitsOf(info: unknown): ClaudeLimit[] {
  if (!isObject(info)) return [];
  if (isObject(info.unifiedWindows)) {
    const windows = Object.entries(info.unifiedWindows).flatMap(([name, window]) =>
      isObject(window) ? limitOf(name, window) : [],
    );
    if (windows.length > 0) return windows;
  }
  return limitOf(typeof info.rateLimitType === "string" ? info.rateLimitType : "limit", info);
}

function denialsOf(list: unknown): ClaudeDenial[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((d) =>
    isObject(d) && typeof d.tool_name === "string"
      ? [{ name: d.tool_name, ...(d.tool_input === undefined ? {} : { input: d.tool_input }) }]
      : [],
  );
}

/** One parsed event of claude's stream-json, as what it says. Never throws. */
export function parseClaudeEvent(event: Record<string, unknown>): ClaudeItem {
  const type = event.type;
  switch (type) {
    case "system": {
      if (event.subtype === "task_started") {
        const task = typeof event.task_id === "string" ? event.task_id : undefined;
        if (task === undefined || event.is_backgrounded !== true || event.ambient === true) {
          return { kind: "quiet" };
        }
        return {
          kind: "task",
          task,
          taskKind: typeof event.task_type === "string" ? event.task_type : "task",
          ...(typeof event.description === "string" ? { description: event.description } : {}),
        };
      }
      if (event.subtype === "task_notification") {
        const task = typeof event.task_id === "string" ? event.task_id : undefined;
        const status = event.status;
        if (task === undefined) return { kind: "quiet" };
        return {
          kind: "task_end",
          task,
          status: status === "failed" || status === "stopped" ? status : "completed",
        };
      }
      if (event.subtype !== "init") return { kind: "quiet" };
      const tools = Array.isArray(event.tools)
        ? event.tools.filter((t): t is string => typeof t === "string")
        : [];
      const sessionId = sessionIdField(event.session_id);
      const version =
        typeof event.claude_code_version === "string" ? event.claude_code_version : undefined;
      return {
        kind: "init",
        tools,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(version === undefined ? {} : { version }),
      };
    }
    case "assistant":
    case "user": {
      const message = isObject(event.message) ? event.message : undefined;
      const content = message?.content;
      const parent = parentOf(event);
      return {
        kind: "message",
        role: type,
        ...(parent === undefined ? {} : { parent }),
        blocks: blocksOf(content),
        count: Array.isArray(content) ? content.length : 0,
      };
    }
    case "stream_event": {
      const inner = isObject(event.event) ? event.event : undefined;
      const delta = isObject(inner?.delta) ? inner.delta : undefined;
      if (inner?.type !== "content_block_delta" || delta?.type !== "text_delta") {
        return { kind: "quiet" };
      }
      const parent = parentOf(event);
      return {
        kind: "partial",
        ...(parent === undefined ? {} : { parent }),
        text: typeof delta.text === "string" ? delta.text : "",
      };
    }
    case "result": {
      const sessionId = sessionIdField(event.session_id);
      const numTurns = amount(event.num_turns);
      const durationMs = amount(event.duration_ms);
      const costUsd = amount(event.total_cost_usd);
      const tokens = tokensOf(event.usage);
      const context = contextOf(event.usage, event.modelUsage);
      return {
        kind: "result",
        isError: event.is_error === true,
        ...(typeof event.subtype === "string" ? { subtype: event.subtype } : {}),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(numTurns === undefined ? {} : { numTurns }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(costUsd === undefined ? {} : { costUsd }),
        ...(tokens === undefined ? {} : { tokens }),
        ...(context === undefined ? {} : { context }),
        denials: denialsOf(event.permission_denials),
      };
    }
    case "rate_limit_event":
      return { kind: "limits", limits: limitsOf(event.rate_limit_info) };
    case "control_request": {
      const request = isObject(event.request) ? event.request : undefined;
      if (typeof event.request_id !== "string" || typeof request?.subtype !== "string") {
        return { kind: "unknown", why: "a control request with no id or no subtype" };
      }
      return {
        kind: "request",
        requestId: event.request_id,
        subtype: request.subtype,
        ...(typeof request.tool_name === "string" ? { toolName: request.tool_name } : {}),
        ...(request.input === undefined ? {} : { input: request.input }),
      };
    }
    case "control_response": {
      const response = isObject(event.response) ? event.response : undefined;
      const inner = isObject(response?.response) ? response.response : undefined;
      return {
        kind: "response",
        ...(typeof response?.request_id === "string" ? { requestId: response.request_id } : {}),
        ok: response?.subtype === "success",
        ...(typeof inner?.claude_code_version === "string"
          ? { version: inner.claude_code_version }
          : {}),
        ...(Array.isArray(inner?.models) ? { models: claudeModelsOf(inner.models) } : {}),
      };
    }
    case "keep_alive":
    case "control_cancel_request":
      return { kind: "quiet" };
    default:
      return {
        kind: "unknown",
        why: `an event of type ${typeof type === "string" ? type.slice(0, 64) : "?"}`,
      };
  }
}

/** One line of the stream: its JSON object, when it is one, and what it says. */
export function parseClaudeLine(line: string): {
  raw?: Record<string, unknown>;
  item: ClaudeItem;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { item: { kind: "unknown", why: "a line that is not JSON" } };
  }
  if (!isObject(parsed)) return { item: { kind: "unknown", why: "a line that is not an object" } };
  return { raw: parsed, item: parseClaudeEvent(parsed) };
}

/** The lines of a tail: a tail starts mid-event, so the first line is only taken when it parses. */
function* items(tail: string): Generator<{ item: ClaudeItem | undefined; first: boolean }> {
  // A tail cut inside a UTF-8 character starts with replacement characters: they are no event.
  const text = tail.replace(/^�+/, "");
  let first = true;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const { raw, item } = parseClaudeLine(trimmed);
    yield { item: raw === undefined ? undefined : item, first };
    first = false;
  }
}

/** The session id the tail names: the last `result`'s, else the last `system/init`'s, else none. */
export function sessionIdOf(tail: string): string | undefined {
  let fromInit: string | undefined;
  let fromResult: string | undefined;
  for (const { item } of items(tail)) {
    if (item?.kind === "result") fromResult = item.sessionId ?? fromResult;
    if (item?.kind === "init") fromInit = item.sessionId ?? fromInit;
  }
  return fromResult ?? fromInit;
}

export interface DigestOptions {
  rules?: RedactRule[];
  /**
   * A resumed session: its number (2 for the first resume), and the session id the launcher asked
   * `claude` to resume. The digest opens with `· resumed (session N)`, and says when the `init` of
   * the tail names another id (a fork: the card keeps the launcher's id).
   */
  resumed?: { session: number; sessionId?: string };
}

/** One line of text as the card shows it: redacted, made plain, on one line, cut. */
function oneLine(text: string, rules: RedactRule[], chars: number): string {
  const flat = plain(redactText(text, rules)).replace(/\s+/g, " ").trim();
  const all = [...flat];
  return all.length > chars ? `${all.slice(0, chars).join("")}…` : flat;
}

/** The one argument of a tool call worth a line: a command or a path. */
export const toolArgument = (name: string, input: unknown): string | undefined => {
  if (!isObject(input)) return undefined;
  if (name === "Bash" && typeof input.command === "string") return input.command;
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  return undefined;
};

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * The lines of a tail, oldest first; the caller shows the last `DIGEST_LINES`. Never a cost: the
 * person's account is theirs. An event the parser does not show, or a line that does not parse (apart
 * from the first, which a tail cuts), is one `UNSHOWN_EVENT` line for the whole digest.
 */
export function digest(tail: string, options: DigestOptions = {}): string[] {
  const rules = options.rules ?? [];
  const out: string[] = [];
  let unshown = false;
  const cannotShow = () => {
    if (unshown) return;
    unshown = true;
    out.push(UNSHOWN_EVENT);
  };
  if (options.resumed !== undefined) out.push(`· resumed (session ${options.resumed.session})`);
  for (const { item, first } of items(tail)) {
    if (item === undefined) {
      if (!first) cannotShow();
      continue;
    }
    if (item.kind === "init") {
      const kodel = item.tools.filter((t) => t.startsWith("mcp__kodel__")).length;
      out.push(`init · ${item.tools.length} tools (kodel ${kodel})`);
      const resumed = options.resumed;
      if (
        resumed?.sessionId !== undefined &&
        item.sessionId !== undefined &&
        item.sessionId !== resumed.sessionId
      ) {
        out.push("· session id changed");
      }
      continue;
    }
    if (item.kind === "message") {
      let shown = false;
      for (const block of item.blocks) {
        if (block.type === "text") {
          if (block.text.trim() === "") continue;
          out.push(`> ${oneLine(block.text, rules, TEXT_CHARS)}`);
        } else if (block.type === "tool_use") {
          const name = oneLine(block.name.replace(/^mcp__kodel__/, ""), rules, COMMAND_CHARS);
          const argument = toolArgument(block.name, block.input);
          out.push(
            argument === undefined
              ? `→ ${name}`
              : `→ ${name}: ${oneLine(argument, rules, COMMAND_CHARS)}`,
          );
        } else {
          const text = oneLine(block.text, rules, RESULT_CHARS);
          out.push(`${block.isError ? "← error" : "← ok"}${text === "" ? "" : `: ${text}`}`);
        }
        shown = true;
      }
      // A message with nothing to show (a thinking block, say) is not an event the person misses.
      if (!shown && item.count === 0) cannotShow();
      continue;
    }
    if (item.kind === "result") {
      const parts = [item.isError ? "result: error" : "result: ok"];
      if (item.numTurns !== undefined) {
        parts.push(`${item.numTurns} turn${item.numTurns === 1 ? "" : "s"}`);
      }
      if (item.durationMs !== undefined) parts.push(duration(item.durationMs));
      out.push(parts.join(" · "));
      continue;
    }
    // Everything else a print worker writes is nothing the card shows.
    cannotShow();
  }
  return out;
}

/**
 * The models of claude's answer to `initialize`: each with a string `value`; its name, its line and the effort levels it
 * takes when it has them. claude's own `default` entry ("Default (recommended)") is not a model a person can read: the
 * entry it resolves to is marked as the default instead, and it is kept, named by that model, only when none is listed.
 */
export function claudeModelsOf(raw: unknown[]): ModelChoice[] {
  const listed: { entry: ModelChoice; resolved?: string }[] = [];
  let usual: { entry: ModelChoice; resolved?: string } | undefined;
  for (const item of raw.slice(0, 64)) {
    if (!isObject(item) || typeof item.value !== "string" || item.value === "") continue;
    // The levels it takes, those kodel knows, in kodel's order; a model that takes none says so with `supportsEffort`.
    const levels: unknown[] =
      item.supportsEffort === true && Array.isArray(item.supportedEffortLevels)
        ? item.supportedEffortLevels
        : [];
    const efforts = EFFORTS.filter((e: Effort) => levels.includes(e));
    const one = {
      entry: {
        id: item.value,
        label:
          typeof item.displayName === "string" && item.displayName !== ""
            ? item.displayName
            : item.value,
        ...(typeof item.description === "string" && item.description !== ""
          ? { description: item.description }
          : {}),
        ...(efforts.length === 0 ? {} : { efforts }),
      },
      ...(typeof item.resolvedModel === "string" ? { resolved: item.resolvedModel } : {}),
    };
    if (item.value === "default") usual ??= one;
    else listed.push(one);
  }
  const models = listed.map((one) => one.entry);
  if (usual === undefined) return models;
  const index =
    usual.resolved === undefined ? -1 : listed.findIndex((one) => one.resolved === usual.resolved);
  const found = models[index];
  if (found !== undefined) {
    models[index] = { ...found, default: true };
    return models;
  }
  // named by the model it stands for ("Opus 5.5 · Best for…"), not by "Default (recommended)"
  const [name = "", ...rest] = (usual.entry.description ?? "").split(" · ");
  const { description: _, ...entry } = usual.entry;
  return [
    {
      ...entry,
      label: name !== "" ? name : (usual.resolved ?? entry.label),
      ...(rest.length > 0 ? { description: rest.join(" · ") } : {}),
      default: true,
    },
    ...models,
  ];
}
