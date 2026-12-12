/**
 * The events of an sdk session (TASK-FHXB): one stream an engine adapter normalizes its protocol into, the feed
 * file `events.jsonl` (completed events only, one JSON per line) and the `EVENT` frames of the holder's socket.
 * Like the session records this is machine-local state: `decode` is tolerant (an unknown key is dropped, an
 * unknown `type` or a line that does not fit is skipped), `encode` is an allow-list, and a line of a newer `v`
 * stops the reading ("written by a newer kodel, upgrade kodel"). Version 2 gave every event a globally unique
 * `id`; a line of version 1 is skipped. No event may carry a credential (`secret-fields.ts`). Pure: no file is read
 * or written here.
 */
import { z } from "zod";
import {
  CARD_TOOLS,
  CARD_URI_LIST,
  CARD_URIS,
  cardInputSchema,
  cardSnapshotSchema,
  checkCardShow,
} from "../cards";
import { UUID_PATTERN } from "../project";
// The pattern itself, not `session.ts`: the frames of the socket import this module, and `session.ts` imports them.
import { ENGINE_PROFILE_NAME as AGENT_ENGINE_PATTERN } from "../registry";
import { assertNoSecrets } from "../secret-fields";

export const SESSION_EVENT_VERSION = 2;

/** The eleven keys every `session.started` carries (D-12), in this order. */
export const SDK_CAPABILITY_KEYS = [
  "interrupt",
  "steer",
  "setModel",
  "setEffort",
  "rewind",
  "fork",
  "compact",
  "turnDiff",
  "todo",
  "usageLimits",
  "nativeAttach",
] as const;

const capabilitiesShape = {
  interrupt: z.boolean(),
  steer: z.boolean(),
  setModel: z.boolean(),
  setEffort: z.boolean(),
  rewind: z.boolean(),
  fork: z.boolean(),
  compact: z.boolean(),
  turnDiff: z.boolean(),
  todo: z.boolean(),
  usageLimits: z.boolean(),
  nativeAttach: z.enum(["live", "sequential"]),
};
const capabilitiesSchema = z.object(capabilitiesShape).strict();
/**
 * On read a key that is missing or has a value this build does not know is "not there" (fail closed: nothing is
 * offered that was not declared), so the model always has all eleven.
 */
const capabilitiesRead = z
  .object({
    interrupt: z.boolean().catch(false),
    steer: z.boolean().catch(false),
    setModel: z.boolean().catch(false),
    setEffort: z.boolean().catch(false),
    rewind: z.boolean().catch(false),
    fork: z.boolean().catch(false),
    compact: z.boolean().catch(false),
    turnDiff: z.boolean().catch(false),
    todo: z.boolean().catch(false),
    usageLimits: z.boolean().catch(false),
    nativeAttach: z.enum(["live", "sequential"]).catch("sequential"),
  })
  .strip();

export type SdkCapabilities = z.infer<typeof capabilitiesSchema>;

/** All eleven keys: what an engine does not declare is off, and its native TUI attaches only between turns. */
export const sdkCapabilities = (declared: Partial<SdkCapabilities> = {}): SdkCapabilities => {
  const all: SdkCapabilities = {
    interrupt: false,
    steer: false,
    setModel: false,
    setEffort: false,
    rewind: false,
    fork: false,
    compact: false,
    turnDiff: false,
    todo: false,
    usageLimits: false,
    nativeAttach: "sequential",
  };
  for (const key of SDK_CAPABILITY_KEYS) {
    const value = declared[key];
    if (value !== undefined) (all as Record<string, unknown>)[key] = value;
  }
  return all;
};

const turn = z.number().int().nonnegative();
const text = z.string();
/** Ids and names an engine gives: bounded, never trusted to mean anything. */
const label = z.string().max(512);

const base = {
  v: z.literal(SESSION_EVENT_VERSION),
  /** Globally unique (a uuid), so a copy of the feed elsewhere can be added to by id. */
  id: z.string().regex(UUID_PATTERN),
  seq: z.number().int().positive(),
  ts: z.number().int().nonnegative(),
};

const tokens = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cache_read: z.number().nonnegative().optional(),
    cache_write: z.number().nonnegative().optional(),
  })
  .strict();

/** How hard a model reasons, as the engines name the levels (claude: `low`…`max`; codex: `minimal`…`xhigh`). */
export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const effortSchema = z.enum(EFFORTS);

/**
 * A model the engine offers: its id, how it is shown, a line about it, the efforts it takes (none: it takes no effort)
 * the one it reasons with when it is given none (when the engine says it) and whether it is the model the engine starts
 * with when it is given none.
 */
const modelChoice = z
  .object({
    id: label,
    label: label,
    description: text.optional(),
    efforts: z.array(effortSchema).max(EFFORTS.length).optional(),
    default_effort: effortSchema.optional(),
    default: z.literal(true).optional(),
  })
  .strict();
export type ModelChoice = z.infer<typeof modelChoice>;

const usageWindow = z
  .object({
    name: label,
    used: z.number().min(0).max(1),
    resets_at: z.number().int().nonnegative().optional(),
  })
  .strict();

/** One schema per type; the key order is the order a line is written in. */
const shapes = {
  "session.started": {
    engine: z.string().regex(AGENT_ENGINE_PATTERN),
    nativeId: label,
    permissions: z.enum(["dontAsk", "auto"]),
    model: label.optional(),
    /** How hard it reasons, as the person chose; none: the engine's own default. */
    effort: effortSchema.optional(),
    /** Only for showing: no decision is made from it (D-8). */
    engineVersion: label.optional(),
    capabilities: capabilitiesSchema,
    /** The models a person may switch to (an engine that declares `setModel` and names them). */
    models: z.array(modelChoice).max(64).optional(),
  },
  /** The model of the next turns changed: a person chose it (`setModel`). */
  "session.model": { model: label },
  /** The effort of the next turns changed: a person chose it (`setEffort`). */
  "session.effort": { effort: effortSchema },
  "session.status": { status: z.enum(["working", "idle", "error"]) },
  /** `engine`: the engine began a turn by itself (claude, when background work it started ends). */
  "turn.started": { turn, origin: z.enum(["start", "person", "wake", "engine"]) },
  /** What a person sent, as the engine was given it (redacted and cut like every completed text); a steer has no turn of its own. */
  "message.person": { turn, text, truncated: z.literal(true).optional() },
  /**
   * A message of kodel's to the agent, shown as kodel's and never as the person's: what the person did through a card
   * the agent showed (`docs/plans/agent_cards.md`). Built by kodel from the node's records.
   */
  "message.kodel": { turn, text, truncated: z.literal(true).optional() },
  "message.delta": { turn, text },
  "message.completed": { turn, text, truncated: z.literal(true).optional() },
  "tool.started": { turn, tool: label, name: label, summary: text.optional() },
  "tool.output.delta": { turn, tool: label, text },
  "tool.completed": { turn, tool: label, ok: z.boolean(), summary: text.optional() },
  "permission.denied": {
    turn,
    name: label,
    by: z.enum(["engine", "holder"]),
    detail: text.optional(),
  },
  "turn.completed": {
    turn,
    status: z.enum(["ok", "error", "interrupted"]),
    cost: z.object({ usd: z.number().nonnegative() }).strict().optional(),
    tokens: tokens.optional(),
    /**
     * How full the conversation's context is after the turn: what its last call to the model held, and the model's
     * window when the engine says it.
     */
    context: z
      .object({
        used: z.number().int().nonnegative(),
        window: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  },
  "usage.limits": { windows: z.array(usageWindow) },
  /**
   * Work the agent left running in the background (a subagent, a command): the session is not idle while one goes,
   * even with no turn running. `kind` is the engine's word (`local_agent`, `local_bash`, ...).
   */
  "task.started": { task: label, kind: label, description: text.optional() },
  "task.completed": { task: label, status: z.enum(["completed", "failed", "stopped"]) },
  error: { message: text },
  "log.truncated": { dropped: z.number().int().nonnegative() },
  /**
   * A card shown to the person (`docs/plans/agent_cards.md`): what a manager's `show_*` tool asked for and the
   * snapshot its server took from the node. The holder writes it; the window reads only this, never the tool's input.
   */
  "ui.show": {
    turn,
    tool: z.enum(CARD_TOOLS),
    uri: z.enum(CARD_URI_LIST),
    args: z.record(z.unknown()),
    snapshot: z.record(z.unknown()),
    at: z.number().int().nonnegative(),
  },
  /** A raw event of the engine, redacted (`redactNativeEvent`); only to live readers that asked for it. */
  native: {
    engine: z.string().regex(AGENT_ENGINE_PATTERN),
    event: z.record(z.unknown()),
  },
} as const;

type Shapes = typeof shapes;
export type SessionEventType = keyof Shapes;
export const SESSION_EVENT_TYPES = Object.keys(shapes) as SessionEventType[];

const writeSchemas = Object.fromEntries(
  SESSION_EVENT_TYPES.map((type) => [
    type,
    z.object({ ...base, type: z.literal(type), ...shapes[type] }).strict(),
  ]),
) as {
  [K in SessionEventType]: z.ZodObject<
    typeof base & { type: z.ZodLiteral<K> } & (Shapes[K] extends z.ZodRawShape ? Shapes[K] : never),
    "strict"
  >;
};

export type SessionEventOf<K extends SessionEventType> = z.infer<(typeof writeSchemas)[K]>;
export type SessionEvent = { [K in SessionEventType]: SessionEventOf<K> }[SessionEventType];

/** The schema a line is read with: unknown keys are dropped at every level, the capabilities filled in. */
const readSchema = (type: SessionEventType): z.ZodTypeAny => {
  const shape: Record<string, z.ZodTypeAny> = { ...base, type: z.literal(type) };
  for (const [key, inner] of Object.entries(shapes[type])) {
    shape[key] = key === "capabilities" ? capabilitiesRead : loosen(inner as z.ZodTypeAny);
  }
  return z.object(shape).strip();
};

/** A strict object (or an array or optional of one) that drops unknown keys instead of refusing them. */
const loosen = (schema: z.ZodTypeAny): z.ZodTypeAny => {
  if (schema instanceof z.ZodOptional) return loosen(schema.unwrap()).optional();
  if (schema instanceof z.ZodArray) return z.array(loosen(schema.element));
  if (schema instanceof z.ZodObject) {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, inner] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
      shape[key] = loosen(inner);
    }
    return z.object(shape).strip();
  }
  return schema;
};

const readSchemas = Object.fromEntries(
  SESSION_EVENT_TYPES.map((type) => [type, readSchema(type)]),
) as Record<SessionEventType, z.ZodTypeAny>;

/** The events a feed file keeps: the completed ones. A delta and the native channel go only to live readers. */
export const FEED_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set(
  SESSION_EVENT_TYPES.filter(
    (type) => type !== "message.delta" && type !== "tool.output.delta" && type !== "native",
  ),
);

export const isFeedEvent = (event: SessionEvent | SessionEventType): boolean =>
  FEED_EVENT_TYPES.has(typeof event === "string" ? event : event.type);

const isType = (value: unknown): value is SessionEventType =>
  typeof value === "string" && Object.hasOwn(shapes, value);

export const NEWER_EVENTS_TEXT =
  "the events of this session were written by a newer kodel; upgrade kodel";

export type DecodeEventResult =
  | { ok: true; event: SessionEvent }
  /** `SKIP`: an unknown type or a line that does not fit; a reader goes on with the next one. */
  | { ok: false; code: "SKIP" | "NEWER_FORMAT"; why: string };

/** One event, from its parsed JSON. */
export function decodeEvent(raw: unknown): DecodeEventResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "SKIP", why: "not an object" };
  }
  const { v, type } = raw as { v?: unknown; type?: unknown };
  if (typeof v !== "number" || !Number.isInteger(v))
    return { ok: false, code: "SKIP", why: "no v" };
  if (v > SESSION_EVENT_VERSION) {
    return { ok: false, code: "NEWER_FORMAT", why: `${NEWER_EVENTS_TEXT} (v ${v})` };
  }
  if (v < SESSION_EVENT_VERSION) {
    return { ok: false, code: "SKIP", why: `v ${v} is a format this kodel does not read` };
  }
  if (!isType(type)) return { ok: false, code: "SKIP", why: `unknown type ${String(type)}` };
  const parsed = readSchemas[type].safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      code: "SKIP",
      why: `${type}: ${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid"}`,
    };
  }
  if (type === "ui.show") return readCard(parsed.data as SessionEventOf<"ui.show">);
  return { ok: true, event: parsed.data as SessionEvent };
}

/**
 * The card of a `ui.show` line, read as tolerantly as the rest of the line (unknown keys are dropped): its arguments
 * and its snapshot must still hold to the schemas of its tool, and its resource must be that tool's.
 */
const readCard = (event: SessionEventOf<"ui.show">): DecodeEventResult => {
  if (event.uri !== CARD_URIS[event.tool]) {
    return { ok: false, code: "SKIP", why: `ui.show: ${event.tool} does not show ${event.uri}` };
  }
  const args = loosen(cardInputSchema(event.tool)).safeParse(event.args);
  const snapshot = loosen(cardSnapshotSchema(event.tool)).safeParse(event.snapshot);
  if (!args.success || !snapshot.success) {
    return {
      ok: false,
      code: "SKIP",
      why: `ui.show: the ${args.success ? "snapshot" : "args"} of ${event.tool} do not fit`,
    };
  }
  return {
    ok: true,
    event: {
      ...event,
      args: args.data as Record<string, unknown>,
      snapshot: snapshot.data as Record<string, unknown>,
    },
  };
};

export type DecodeEventsResult =
  | {
      ok: true;
      events: SessionEvent[];
      /** Lines that were not read: an unknown type, broken JSON, a field that does not fit. */
      skipped: number;
      /** The text ended in a line with no line end: a write that is not finished. It is not read. */
      torn: boolean;
    }
  | { ok: false; code: "NEWER_FORMAT"; why: string; events: SessionEvent[]; skipped: number };

/** The lines of a feed file. A line of a newer `v` stops the reading; the events before it are given. */
export function decodeEvents(text: string): DecodeEventsResult {
  const lines = text.split("\n");
  // the piece after the last line end is a line that is still being written (or nothing)
  const last = lines.pop() ?? "";
  const events: SessionEvent[] = [];
  let skipped = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    const read = decodeEvent(raw);
    if (read.ok) events.push(read.event);
    else if (read.code === "NEWER_FORMAT") {
      return { ok: false, code: "NEWER_FORMAT", why: read.why, events, skipped };
    } else skipped++;
  }
  return { ok: true, events, skipped, torn: last !== "" };
}

/** The text of one event, without the line end. Refuses an unknown or a missing field. */
export function encodeEvent(event: SessionEvent): string {
  const type = (event as { type?: unknown }).type;
  if (!isType(type)) throw new Error(`unknown event type ${String(type)}`);
  const parsed = writeSchemas[type].parse(event);
  if (parsed.type === "ui.show") {
    const { tool, uri, args, snapshot, at } = parsed;
    const card = checkCardShow({ tool, uri, args, snapshot, at });
    if (!card.ok) throw new Error(`the session event ui.show: ${card.message}`);
  }
  // The raw event of an engine goes to live readers only, redacted, and is never stored: it is not judged here.
  if (type !== "native") assertNoSecrets(parsed, `the session event ${type}`);
  return JSON.stringify(parsed);
}

/** One line of the feed file. */
export const eventLine = (event: SessionEvent): string => `${encodeEvent(event)}\n`;

/** The most a feed file holds; past it the older half goes (`capEventsLog`). */
export const EVENTS_LOG_LIMIT = 4 * 1024 * 1024;

const utf8 = new TextEncoder();

/**
 * A feed file that has grown past `limit`, cut: the older lines go until what is left is at most half of it, and
 * a `log.truncated` line comes first. It takes the next `seq` (a seq is never reset) and counts every event
 * dropped since the file began, those an earlier cut dropped too. `undefined` when the text is within the limit.
 * Replacing the file (atomically) is the holder's.
 */
export function capEventsLog(
  text: string,
  next: { id: string; seq: number; ts: number },
  limit: number = EVENTS_LOG_LIMIT,
): { text: string; dropped: number } | undefined {
  const bytes = utf8.encode(text);
  if (bytes.length <= limit) return undefined;
  const keepFrom = bytes.length - Math.floor(limit / 2);
  // the first whole line that starts at or after `keepFrom`
  let cut = bytes.indexOf(0x0a, Math.max(0, keepFrom - 1));
  cut = cut < 0 ? bytes.length : cut + 1;
  const old = new TextDecoder().decode(bytes.subarray(0, cut));
  let dropped = 0;
  for (const line of old.split("\n")) {
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      dropped++;
      continue;
    }
    const read = decodeEvent(raw);
    if (read.ok && read.event.type === "log.truncated") dropped += read.event.dropped;
    else dropped++;
  }
  const marker = eventLine({
    v: SESSION_EVENT_VERSION,
    id: next.id,
    seq: next.seq,
    ts: next.ts,
    type: "log.truncated",
    dropped,
  });
  return { text: marker + new TextDecoder().decode(bytes.subarray(cut)), dropped };
}

const oneLine = (text: string, max = 200): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * The text a person reads of one feed event (the tail of an sdk session, `kodel agent logs`): lines of its own
 * for a message, one line for anything else, nothing for an event that says nothing to read. The event is
 * redacted already: this only formats it.
 */
export function eventText(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "session.started":
      return `[session] ${event.engine} ${event.nativeId} (permissions ${event.permissions}${event.model ? `, model ${event.model}` : ""})`;
    case "turn.started":
      return `[turn ${event.turn}] started (${event.origin})`;
    case "message.person":
      return `[person] ${event.text}${event.truncated ? "\n[the message was cut]" : ""}`;
    case "message.kodel":
      return `[kodel] ${event.text}${event.truncated ? "\n[the message was cut]" : ""}`;
    case "message.completed":
      return `${event.text}${event.truncated ? "\n[the message was cut]" : ""}`;
    case "tool.started":
      return `[tool] ${event.name}${event.summary ? `: ${oneLine(event.summary)}` : ""}`;
    case "tool.completed":
      return `[tool] ${event.ok ? "done" : "failed"}${event.summary ? `: ${oneLine(event.summary)}` : ""}`;
    case "permission.denied":
      return `[denied] ${event.name}${event.detail ? `: ${oneLine(event.detail)}` : ""} (refused by the ${event.by})`;
    case "turn.completed":
      return `[turn ${event.turn}] ${event.status}${event.cost ? ` ($${event.cost.usd.toFixed(2)})` : ""}`;
    case "usage.limits":
      return `[limits] ${event.windows.map((w) => `${w.name} ${Math.round(w.used * 100)}%`).join(", ")}`;
    case "task.started":
      return `[background] ${event.kind} started${event.description ? `: ${oneLine(event.description)}` : ""}`;
    case "task.completed":
      return `[background] ${event.status}`;
    case "error":
      return `[error] ${oneLine(event.message, 1000)}`;
    case "log.truncated":
      return `[${event.dropped} earlier events were dropped]`;
    case "ui.show":
      return `[card] ${event.uri}`;
    default:
      return undefined;
  }
}

/** The effort a session's feed says it ran with last: the latest `session.effort`, else that of `session.started`. */
export function effortOfFeed(events: readonly SessionEvent[]): Effort | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent;
    if (event.type === "session.effort") return event.effort;
    if (event.type === "session.started") return event.effort;
  }
  return undefined;
}

/**
 * The model a session's feed says it ran with last: the latest `session.model` (a person's choice), else the model
 * of its `session.started`. Nothing when neither names one (the engine's default).
 */
export function modelOfFeed(events: readonly SessionEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as SessionEvent;
    if (event.type === "session.model") return event.model;
    if (event.type === "session.started") return event.model;
  }
  return undefined;
}
