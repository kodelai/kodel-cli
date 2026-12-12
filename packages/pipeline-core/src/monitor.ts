/**
 * The events of a project (TASK-VAKC): what began to wait for the person, and the runs that started and
 * ended. Pure: a host looks at its storage and hands a snapshot in; this says which facts are new against
 * a cursor, gives every fact its id, writes the next cursor and words the lines. `kodel monitor`,
 * `manager_watch` and `manager_inbox` are built on it, and a server with another storage uses the same
 * key strings and the same cursor.
 *
 * An id says which fact it is and depends on the storage alone; a cursor says what one consumer was
 * given. Hashing and compression come in as functions: nothing here reads a file or a clock.
 */
import { cutText } from "./history-view";
import type { InboxItem } from "./manager-view";
import { UNSAFE_CODES } from "./plain";
import { redactText } from "./redact";
import type { RunStatus } from "./run";
import { RUN_ID_PATTERN, runIdTime } from "./run-id";

export const MONITOR_LIMITS = {
  /** The look that catches what no file-system event told of. */
  safetyMs: 5_000,
  hintDebounceMs: 150,
  minLookGapMs: 500,
  /** The second read that confirms a vanished agent and a state changed outside kodel. */
  confirmMs: 1_000,
  quietMs: 2_000,
  quietCapMs: 10_000,
  /** How long an inbox call waits for the journal line of a pause. */
  journalGraceMs: 3_000,
  /** A pause whose journal line never came is a fact once its state file is this old. */
  pauseFallbackMs: 60_000,
  trackerGapMs: 60_000,
  sourceDownMs: 60_000,
  notResumedMs: 300_000,
  sleepGapMs: 60_000,
  /** The window before the time mark of a cursor in which a run it does not know is still named. */
  recentMs: 600_000,
  watchRetryMaxMs: 300_000,
  parentGraceMs: 2_000,
  title: 60,
  initial: 20,
  cursorChars: 4_096,
  cursorBodyBytes: 65_536,
} as const;

export type MonitorPart = "runs" | "tracker" | "agents";

/** The parts a `not_watching` line names: what this consumer cannot see. */
export const MONITOR_OFF_PARTS = ["fs", "tracker", "agents", "runs", "more", "config"] as const;
export type MonitorOffPart = (typeof MONITOR_OFF_PARTS)[number];

export interface MonitorOff {
  part: MonitorOffPart;
  detail: string;
}

/**
 * One fact: an inbox item with its id, its time and the part of the storage it was read from. `rank` is
 * the time the cursor's boundary sorts it by when `at` is only the time of the look that saw it first
 * (milliseconds; a time from the storage, so two processes agree on it). `part` and `rank` never leave
 * the process.
 */
export type MonitorFact = InboxItem & {
  id: string;
  at: string;
  part: MonitorPart;
  rank?: number;
};

/** The kinds that are events only; `run_failed` is an inbox item too when its run has a task. */
export const RUN_EVENT_KINDS = ["run_started", "run_completed", "run_failed", "run_canceled"];

/** Whether the fact is one the inbox lists: something that waits for the person. */
export function isInboxFact(fact: { kind: string; key?: unknown }): boolean {
  if (!RUN_EVENT_KINDS.includes(fact.kind)) return true;
  return fact.kind === "run_failed" && typeof fact.key === "string";
}

/** A run as one look read it. */
export interface MonitorRun {
  runId: string;
  status: RunStatus;
  pipeline: string;
  slug?: string;
  taskKey?: string;
  /** The title of the run's task, when the tracker gave it. */
  title?: string;
  /** From the state of the run (milliseconds). */
  startedAt?: number;
  endedAt?: number;
}

/**
 * `full`: the part was read, and its facts are all there is. `partial`: what is listed is true, but a
 * fact this reader could not check may be missing (processes it cannot see), so the ids of the cursor
 * are kept beside the ones seen. `none`: not read; the cursor carries the part as it was.
 */
export type MonitorRead = "full" | "partial" | "none";

export interface MonitorPartState {
  read: MonitorRead;
  facts: MonitorFact[];
}

export interface MonitorSnapshot {
  /** What names the project (its id, or its root): a cursor of another project is refused. */
  project: string;
  /** When the look began, taken before the list of runs was read (milliseconds). */
  at: number;
  parts: Record<MonitorPart, MonitorPartState>;
  runs: {
    /** `false`: the list of runs could not be read; what the cursor knows of the runs is carried. */
    read: boolean;
    /** The runs of this checkout that were read, open and ended. A run that was skipped is not listed. */
    list: MonitorRun[];
    /** Ids of the runs that cannot be read: one the cursor knows as open stays known. */
    unreadable: string[];
  };
  /** What this look could not see, each part once. */
  off: MonitorOff[];
}

export interface MonitorHash {
  /** The SHA-256 of the text in UTF-8, in lowercase hexadecimal. */
  sha256(text: string): string;
}

export interface MonitorPack {
  /** Raw deflate of the text. */
  pack(text: string): Uint8Array;
}

export interface MonitorUnpack {
  /** The text behind raw deflate; `undefined` or a throw when it is none, or longer than `maxBytes`. */
  unpack(bytes: Uint8Array, maxBytes: number): string | undefined;
}

// ── ids ─────────────────────────────────────────────────────────────────────

type KeyPart = string | number | undefined;

/**
 * The id of an event. Frozen with the cursor version: `ev_` and the first 12 hexadecimal characters of
 * the SHA-256 of `kodel-ev1\n<kind>\n<part>\n<part>…`; a number in decimal, a time in milliseconds, a
 * part that is absent as the empty string.
 */
export function factId(kind: string, parts: readonly KeyPart[], deps: MonitorHash): string {
  const text = ["kodel-ev1", kind, ...parts.map((p) => (p === undefined ? "" : String(p)))];
  return `ev_${deps.sha256(text.join("\n")).slice(0, 12)}`;
}

/**
 * The key of each kind, in the order the contract fixes. A new wait must get a new key: the attempt of
 * a gate, the journal line of a pause, the time of an edit, the session of an agent.
 */
export const monitorKey = {
  gate: (runId: string, node: string, attempt: number): KeyPart[] => [runId, node, attempt],
  /** `seq`: the journal line `run_paused`; absent only for the fallback of a pause that has none. */
  paused: (runId: string, node: string, reason: string, seq?: number): KeyPart[] => [
    runId,
    node,
    reason,
    seq,
  ],
  /** `seq`: the journal line of the proposal; absent for a pipeline file edited by hand. */
  pipeline_change: (runId: string, hash: string | undefined, seq?: number): KeyPart[] => [
    runId,
    hash,
    seq,
  ],
  proposal: (name: string, proposedAt: number): KeyPart[] => [name, proposedAt],
  /** `stateHash`: of the raw state file; absent when there is no file. */
  unreadable: (runId: string, problem: string, stateHash?: string): KeyPart[] => [
    runId,
    problem,
    stateHash,
  ],
  /** `editedAt`: the agent's last edit, else its creation by the agent. */
  task_approval: (key: string, editedAt: number): KeyPart[] => [key, editedAt],
  task_open: (runId: string, key: string): KeyPart[] => [runId, key],
  /** `seq`: the journal line of the agent's request. */
  repo_request: (runId: string, name: string, seq: number): KeyPart[] => [runId, name, seq],
  /** `question`: the id of the open question of the step (TASK-F8Y4). */
  question: (runId: string, node: string, attempt: number, question: string): KeyPart[] => [
    runId,
    node,
    attempt,
    question,
  ],
  /**
   * `sessionId`: the id of the session record (`a_<time>_<random>`), never the name `kw-…`, which
   * repeats; `noteSeq`: the journal line of a daemon's note that names no session.
   */
  worker_gone: (runId: string, sessionId: string | undefined, noteSeq?: number): KeyPart[] => [
    runId,
    sessionId,
    sessionId === undefined ? noteSeq : undefined,
  ],
  worker_stalled: (runId: string, sessionId: string, quietSince: number): KeyPart[] => [
    runId,
    sessionId,
    quietSince,
  ],
  /** `mark`: the journal line of the decision; for `no_first_call` the session id. */
  worker_not_moving: (runId: string, why: string, mark: string | number): KeyPart[] => [
    runId,
    why,
    mark,
  ],
  run_started: (runId: string): KeyPart[] => [runId],
  run_completed: (runId: string): KeyPart[] => [runId],
  run_failed: (runId: string): KeyPart[] => [runId],
  run_canceled: (runId: string): KeyPart[] => [runId],
} as const;

/** What a cursor keeps of an id: the first 8 characters of the same hash. */
export const shortId = (id: string): string => id.slice(3, 11);

const END_KIND: Partial<Record<RunStatus, string>> = {
  completed: "run_completed",
  failed: "run_failed",
  canceled: "run_canceled",
};

/** The id of the event that a run started. */
export const runStartedId = (runId: string, deps: MonitorHash): string =>
  factId("run_started", monitorKey.run_started(runId), deps);

/** The id of the event that a run ended in `status`; `undefined` for a run that is open. */
export function runEndedId(
  runId: string,
  status: RunStatus,
  deps: MonitorHash,
): string | undefined {
  const kind = END_KIND[status];
  return kind === undefined ? undefined : factId(kind, [runId], deps);
}

// ── the cursor ──────────────────────────────────────────────────────────────

/**
 * What a cursor says: the short ids of the facts its consumer was given and that still held, by part
 * (`r` runs and proposals, `t` the tracker, `g` the agents); `n` the runs it knows as open (the short
 * ids of their `run_started`); `h` the time mark of its look; `e` the ends of the runs of the window
 * before `h` that it saw ended; `c` the time before which nothing is watched, once the facts were more
 * than a cursor holds; `o` the parts a `not_watching` line was said about.
 */
export interface CursorBase {
  /** The fingerprint of the project: 6 hexadecimal characters. */
  project: string;
  r: string[];
  t: string[];
  g: string[];
  n: string[];
  h: number;
  e: string[];
  c?: number;
  o: MonitorOffPart[];
}

const CURSOR_PREFIX = "m1.";
const IDS = "(?:[0-9a-f]{8}(?:-[0-9a-f]{8})*)?";
const TIME = "[0-9a-z]{1,11}";
const OFF = `(?:${MONITOR_OFF_PARTS.join("|")})`;
const BODY = new RegExp(
  `^p([0-9a-f]{6})\\.r(${IDS})\\.t(${IDS})\\.g(${IDS})\\.n(${IDS})\\.h(${TIME})\\.e(${IDS})` +
    `\\.c(${TIME})?\\.o((?:${OFF}(?:-${OFF})*)?)\\.s([0-9a-f]{6})$`,
);

/** The fingerprint a cursor carries of the project. */
export const monitorProject = (project: string, deps: MonitorHash): string =>
  deps.sha256(`kodel-monitor-project\n${project}`).slice(0, 6);

const sumOf = (head: string, deps: MonitorHash) =>
  deps.sha256(`kodel-cursor1\n${head}`).slice(0, 6);

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    out += ALPHABET[a >> 2];
    out += ALPHABET[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += ALPHABET[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += ALPHABET[c & 63];
  }
  return out;
}

function fromBase64Url(text: string): Uint8Array | undefined {
  if (text.length % 4 === 1) return undefined;
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let held = 0;
  let at = 0;
  for (const char of text) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) return undefined;
    held = (held << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = (held >> bits) & 0xff;
    }
  }
  // The bits no byte took must be zero: one text for one run of bytes.
  if ((held & ((1 << bits) - 1)) !== 0) return undefined;
  return bytes;
}

const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

function bodyOf(base: CursorBase, deps: MonitorHash): string {
  const head = [
    `p${base.project}`,
    `r${sorted(base.r).join("-")}`,
    `t${sorted(base.t).join("-")}`,
    `g${sorted(base.g).join("-")}`,
    `n${sorted(base.n).join("-")}`,
    `h${base.h.toString(36)}`,
    `e${sorted(base.e).join("-")}`,
    `c${base.c === undefined ? "" : base.c.toString(36)}`,
    `o${MONITOR_OFF_PARTS.filter((part) => base.o.includes(part)).join("-")}`,
  ].join(".");
  return `${head}.s${sumOf(head, deps)}`;
}

/** The cursor of a base, whatever its length: `advanceMonitorCursor` is what keeps a cursor in its limit. */
export function encodeCursorBase(base: CursorBase, deps: MonitorHash & MonitorPack): string {
  return `${CURSOR_PREFIX}${toBase64Url(deps.pack(bodyOf(base, deps)))}`;
}

export type CursorRefusal = "NOT_A_CURSOR" | "NEWER" | "OTHER_PROJECT";

export const CURSOR_REFUSALS: Record<CursorRefusal, string> = {
  NOT_A_CURSOR: "it is not a cursor of kodel monitor",
  NEWER: "it was written by a newer kodel, upgrade kodel",
  OTHER_PROJECT: "it is of another project",
};

export type CursorDecoded =
  | { ok: true; base: CursorBase }
  | { ok: false; code: CursorRefusal; why: string };

const refuse = (code: CursorRefusal): CursorDecoded => ({
  ok: false,
  code,
  why: CURSOR_REFUSALS[code],
});

/**
 * What an agent may have put around a cursor it copied: quotes, the word `cursor` before it, spaces
 * and line breaks anywhere. Nothing else is forgiven.
 */
export function unwrapCursor(text: string): string {
  let out = text.replace(/\s+/g, "");
  for (let again = true; again; ) {
    const before = out;
    out = trimQuotes(out).replace(/^cursor[:=]?(?=["'`]*m\d)/, "");
    again = out !== before;
  }
  return out;
}

const QUOTES = new Set(['"', "'", "`"]);

// A scan, not a regular expression: an end-anchored `["'`]+$` is quadratic on a run of quotes.
function trimQuotes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && QUOTES.has(text.charAt(start))) start++;
  while (end > start && QUOTES.has(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

const ids = (text: string | undefined): string[] =>
  text === undefined || text === "" ? [] : text.split("-");

/**
 * Read a cursor. It is untrusted input: its length is checked before it is unpacked, the size of what
 * it unpacks to after, and the body against a strict pattern and its checksum. `project` is what names
 * the project here (`MonitorSnapshot.project`). The reading of `m1` stays in the code for good.
 */
export function decodeMonitorCursor(
  text: string,
  deps: MonitorHash & MonitorUnpack & { project: string },
): CursorDecoded {
  if (typeof text !== "string" || text.length > MONITOR_LIMITS.cursorChars * 2) {
    return refuse("NOT_A_CURSOR");
  }
  const cursor = unwrapCursor(text);
  if (cursor.length > MONITOR_LIMITS.cursorChars || !/^[A-Za-z0-9_.-]+$/.test(cursor)) {
    return refuse("NOT_A_CURSOR");
  }
  const version = /^m([1-9][0-9]{0,3})\./.exec(cursor)?.[1];
  if (version === undefined) return refuse("NOT_A_CURSOR");
  if (version !== "1") return refuse("NEWER");
  const packed = cursor.slice(CURSOR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(packed)) return refuse("NOT_A_CURSOR");
  const bytes = fromBase64Url(packed);
  if (bytes === undefined) return refuse("NOT_A_CURSOR");
  let body: string | undefined;
  try {
    body = deps.unpack(bytes, MONITOR_LIMITS.cursorBodyBytes);
  } catch {
    body = undefined;
  }
  if (typeof body !== "string" || body.length > MONITOR_LIMITS.cursorBodyBytes) {
    return refuse("NOT_A_CURSOR");
  }
  const found = BODY.exec(body);
  if (found === null) return refuse("NOT_A_CURSOR");
  const [, project, r, t, g, n, h, e, c, o, sum] = found;
  if (sum !== sumOf(body.slice(0, body.lastIndexOf(".s")), deps)) return refuse("NOT_A_CURSOR");
  const mark = Number.parseInt(h ?? "", 36);
  const boundary = c === undefined || c === "" ? undefined : Number.parseInt(c, 36);
  if (!Number.isSafeInteger(mark) || (boundary !== undefined && !Number.isSafeInteger(boundary))) {
    return refuse("NOT_A_CURSOR");
  }
  if (project !== monitorProject(deps.project, deps)) return refuse("OTHER_PROJECT");
  return {
    ok: true,
    base: {
      project: project as string,
      r: ids(r),
      t: ids(t),
      g: ids(g),
      n: ids(n),
      h: mark,
      e: ids(e),
      ...(boundary === undefined ? {} : { c: boundary }),
      o: ids(o) as MonitorOffPart[],
    },
  };
}

/** A cursor that was given nothing: every fact is new to it, and a run of the window before `at` is named. */
export function emptyMonitorBase(project: string, at: number, deps: MonitorHash): CursorBase {
  return {
    project: monitorProject(project, deps),
    r: [],
    t: [],
    g: [],
    n: [],
    h: at,
    e: [],
    o: [],
  };
}

// ── events ──────────────────────────────────────────────────────────────────

const SEGMENT: Record<MonitorPart, "r" | "t" | "g"> = { runs: "r", tracker: "t", agents: "g" };
const PARTS: MonitorPart[] = ["runs", "tracker", "agents"];

function timeOf(fact: { at: string; rank?: number }): number {
  if (fact.rank !== undefined) return fact.rank;
  const time = Date.parse(fact.at);
  return Number.isFinite(time) ? time : 0;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function runFact(run: MonitorRun, kind: string, id: string, at: number): MonitorFact {
  return {
    kind,
    id,
    run_id: run.runId,
    pipeline: run.pipeline,
    ...(run.slug === undefined ? {} : { slug: run.slug }),
    ...(run.taskKey === undefined ? {} : { task_key: run.taskKey }),
    ...(run.title === undefined ? {} : { title: run.title }),
    ...(kind === "run_failed" ? { command: `kodel report ${run.runId}` } : {}),
    at: iso(at),
    part: "runs",
  };
}

interface RunVerdict {
  run: MonitorRun;
  time: number;
  startId: string;
  /** Absent while the run is open. */
  endId?: string;
  started: boolean;
  ended: boolean;
}

/**
 * The rules of the run events, a pure function of the cursor and the look. An end: the cursor knows the
 * run as open and it was read ended; no clock takes part. A start: read open, not known, and made in
 * the window before the cursor's time mark; an older open run is taken as known in silence. Both: read
 * ended, not known, in the window, and its end is not one the cursor saw. A run from before the
 * boundary `c` is not watched at all.
 */
function runVerdicts(base: CursorBase, now: MonitorSnapshot, deps: MonitorHash): RunVerdict[] {
  if (!now.runs.read) return [];
  const known = new Set(base.n);
  const seenEnds = new Set(base.e);
  const given = new Set(base.t);
  const out: RunVerdict[] = [];
  for (const run of now.runs.list) {
    const time = runIdTime(run.runId);
    if (time === undefined || (base.c !== undefined && time < base.c)) continue;
    const startId = runStartedId(run.runId, deps);
    const endId = runEndedId(run.runId, run.status, deps);
    const wasOpen = known.has(shortId(startId));
    const recent = time >= base.h - MONITOR_LIMITS.recentMs;
    if (endId === undefined) {
      out.push({ run, time, startId, started: !wasOpen && recent, ended: false });
      continue;
    }
    // A failed run of a task is an inbox item with this very id: one the consumer has is not said again.
    const said = given.has(shortId(endId));
    const whole = !wasOpen && recent && !seenEnds.has(shortId(endId));
    out.push({ run, time, startId, endId, started: whole, ended: (wasOpen || whole) && !said });
  }
  return out;
}

/**
 * What is new against a cursor: every fact of a part that was read whose id the cursor does not have,
 * and the run events, oldest first. A fact older than the cursor's boundary is not an event.
 */
export function monitorEvents(
  base: CursorBase,
  now: MonitorSnapshot,
  deps: MonitorHash,
): MonitorFact[] {
  const events = new Map<string, MonitorFact>();
  for (const verdict of runVerdicts(base, now, deps)) {
    const { run, startId, endId } = verdict;
    if (verdict.started) {
      events.set(startId, runFact(run, "run_started", startId, run.startedAt ?? verdict.time));
    }
    if (verdict.ended && endId !== undefined) {
      const kind = END_KIND[run.status] as string;
      events.set(endId, runFact(run, kind, endId, run.endedAt ?? now.at));
    }
  }
  for (const part of PARTS) {
    const state = now.parts[part];
    if (state.read === "none") continue;
    const have = new Set(base[SEGMENT[part]]);
    for (const fact of state.facts) {
      if (base.c !== undefined && timeOf(fact) < base.c) continue;
      if (have.has(shortId(fact.id))) continue;
      const event = events.get(fact.id);
      // The end of a failed run and its inbox item are one event: the item's fields, the end's time.
      events.set(fact.id, event === undefined ? fact : { ...event, ...fact, at: event.at });
    }
  }
  return [...events.values()]
    .map((fact, index) => ({ fact, index, time: timeOf(fact) }))
    .sort((a, b) => a.time - b.time || a.index - b.index)
    .map((entry) => entry.fact);
}

export interface MonitorAdvance {
  base: CursorBase;
  cursor: string;
  /** The `not_watching` lines this step owes its consumer: parts the cursor had not said yet. */
  said: MonitorOff[];
}

interface Entry {
  segment: "r" | "t" | "g" | "n" | "e";
  id: string;
  /** Absent for an id carried from the cursor: it is kept, since nothing here can date it. */
  time?: number;
}

const MORE = "more waits and open runs than a cursor holds: the oldest are not watched";

/**
 * The cursor after a look. A part that was read holds the ids of its facts; a part that was not is
 * carried as it was, and one read in part keeps the ids it could not check. `delivered` names the ids
 * of the events that reached the consumer when not all did (an answer that was full): what did not is
 * left out, so the next look with this cursor gives it again, and nothing is given twice. When the
 * cursor would be longer than its limit the newest facts and runs stay and the boundary `c` moves up;
 * it never moves back.
 */
export function advanceMonitorCursor(
  base: CursorBase,
  now: MonitorSnapshot,
  deps: MonitorHash & MonitorPack,
  options: { delivered?: Iterable<string> } = {},
): MonitorAdvance {
  const held = new Set<string>();
  if (options.delivered !== undefined) {
    const delivered = new Set(options.delivered);
    for (const event of monitorEvents(base, now, deps)) {
      if (!delivered.has(event.id)) held.add(event.id);
    }
  }
  const entries: Entry[] = [];
  for (const part of PARTS) {
    const segment = SEGMENT[part];
    const state = now.parts[part];
    const seen = new Set<string>();
    if (state.read !== "none") {
      for (const fact of state.facts) {
        const time = timeOf(fact);
        if ((base.c !== undefined && time < base.c) || held.has(fact.id)) continue;
        seen.add(shortId(fact.id));
        entries.push({ segment, id: shortId(fact.id), time });
      }
    }
    if (state.read !== "full") {
      for (const id of base[segment]) if (!seen.has(id)) entries.push({ segment, id });
    }
  }
  let h = base.h;
  if (!now.runs.read) {
    for (const id of base.n) entries.push({ segment: "n", id });
    for (const id of base.e) entries.push({ segment: "e", id });
  } else {
    const verdicts = runVerdicts(base, now, deps);
    const startHeld = (v: RunVerdict) => v.started && held.has(v.startId);
    const endHeld = (v: RunVerdict) => v.ended && v.endId !== undefined && held.has(v.endId);
    // The window of what was held back must not close on it: the time mark stays.
    if (!verdicts.some((v) => startHeld(v) || endHeld(v))) h = now.at;
    for (const v of verdicts) {
      if (startHeld(v)) continue;
      if (v.endId === undefined || endHeld(v)) {
        entries.push({ segment: "n", id: shortId(v.startId), time: v.time });
        continue;
      }
      if (v.time >= h - MONITOR_LIMITS.recentMs) {
        entries.push({ segment: "e", id: shortId(v.endId), time: v.time });
      }
      // The inbox item of a failed run has the id of its end: given once, by either way.
      if (v.run.status === "failed" && (v.ended || v.time >= h - MONITOR_LIMITS.recentMs)) {
        entries.push({ segment: "t", id: shortId(v.endId), time: v.time });
      }
    }
    const known = new Set(base.n);
    for (const runId of now.runs.unreadable) {
      const id = shortId(runStartedId(runId, deps));
      const time = runIdTime(runId);
      if (known.has(id) && time !== undefined && (base.c === undefined || time >= base.c)) {
        entries.push({ segment: "n", id, time });
      }
    }
  }

  const off = new Set<MonitorOffPart>(base.o);
  const said: MonitorOff[] = [];
  for (const line of now.off) {
    if (off.has(line.part)) continue;
    off.add(line.part);
    said.push(line);
  }
  const build = (kept: Entry[], c: number | undefined, more: boolean): CursorBase => {
    const of = (segment: Entry["segment"]) =>
      sorted(kept.filter((entry) => entry.segment === segment).map((entry) => entry.id));
    return {
      project: base.project,
      r: of("r"),
      t: of("t"),
      g: of("g"),
      n: of("n"),
      h,
      e: of("e"),
      ...(c === undefined ? {} : { c }),
      o: MONITOR_OFF_PARTS.filter((part) => off.has(part) || (more && part === "more")),
    };
  };
  const fits = (candidate: CursorBase): string | undefined => {
    const cursor = encodeCursorBase(candidate, deps);
    return cursor.length <= MONITOR_LIMITS.cursorChars ? cursor : undefined;
  };
  const done = (next: CursorBase, cursor: string): MonitorAdvance => {
    if (next.o.includes("more") && !off.has("more")) said.push({ part: "more", detail: MORE });
    return { base: next, cursor, said };
  };

  const whole = build(entries, base.c, false);
  const cursor = fits(whole);
  if (cursor !== undefined) return done(whole, cursor);

  // Too long: the oldest go. Every entry of one time goes or stays together, so the boundary is exact.
  const carried = entries.filter((entry) => entry.time === undefined);
  const dated = entries.filter(
    (entry): entry is Entry & { time: number } => entry.time !== undefined,
  );
  const times = [...new Set(dated.map((entry) => entry.time))].sort((a, b) => a - b);
  const from = (index: number) => {
    const last = times[times.length - 1];
    // Past the newest time nothing dated stays; with nothing dated at all the boundary is as it was.
    const c = times[index] ?? (last === undefined ? base.c : last + 1);
    const kept = c === undefined ? [] : dated.filter((entry) => entry.time >= c);
    return build([...carried, ...kept], c, true);
  };
  let low = 1;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (fits(from(middle)) === undefined) low = middle + 1;
    else high = middle;
  }
  let next = from(low);
  let text = fits(next);
  // Only ids nothing here can date are left, and they are too many: the cursor that carried them was
  // one of another limit. They are cut, which at worst says a fact again.
  for (let keep = carried.length; text === undefined; keep = Math.floor(keep / 2)) {
    next = build(carried.slice(0, keep), next.c, true);
    text = fits(next);
    if (keep === 0) break;
  }
  return done(next, text ?? encodeCursorBase(next, deps));
}

/** The cursor after a look, as text (see `advanceMonitorCursor`). */
export function encodeMonitorCursor(
  snapshot: MonitorSnapshot,
  base: CursorBase,
  deps: MonitorHash & MonitorPack,
  options: { delivered?: Iterable<string> } = {},
): string {
  return advanceMonitorCursor(base, snapshot, deps, options).cursor;
}

/**
 * The base of a watch that starts "from now": the first look is known, so nothing it shows is an event
 * (what waits is in the inbox and in `--initial`), and the runs that go on are known as open.
 */
export function startMonitorBase(
  snapshot: MonitorSnapshot,
  deps: MonitorHash & MonitorPack,
): MonitorAdvance {
  return advanceMonitorCursor(
    emptyMonitorBase(snapshot.project, snapshot.at, deps),
    snapshot,
    deps,
  );
}

// ── text ────────────────────────────────────────────────────────────────────

/** Characters that break a line become a space; the invisible ones go, so a word they split is whole again. */
function strip(text: string, tidy = true): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      out += " ";
    } else if (!UNSAFE_CODES.some(([from, to]) => code >= from && code <= to)) {
      out += char;
    }
  }
  return tidy ? out.replace(/ {2,}/g, " ").trim() : out;
}

/**
 * Text an agent or a file wrote, or an error of the system, made fit for one line: redacted, cleaned
 * of control and invisible characters, redacted again (a secret an invisible character split is whole
 * now) and cut.
 */
export function monitorText(
  text: string,
  redact: (text: string) => string,
  max: number = MONITOR_LIMITS.title,
): string {
  const clean = redact(strip(redact(text)));
  return clean.length <= max ? clean : `${cutText(clean, max - 1)}…`;
}

const quoted = (text: string, redact: (text: string) => string, max?: number): string =>
  `"${monitorText(text, redact, max).replace(/[\\"]/g, "\\$&")}"`;

/** A bare word of a line: anything that could end it, or read as another field, is replaced. */
function word(value: unknown, redact: (text: string) => string): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  return monitorText(value, redact).replace(/[^A-Za-z0-9_.:@/-]/g, "_");
}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

function detailOf(fact: MonitorFact, redact: (text: string) => string): string | undefined {
  switch (fact.kind) {
    case "unreadable":
      return word(fact.problem, redact);
    case "worker_gone":
      return word(fact.reason, redact);
    case "worker_stalled":
      return `quiet ${count(fact.quiet_s)}s`;
    case "worker_not_moving":
      return `${word(fact.why, redact) ?? "unknown"} ${count(fact.seconds)}s`;
    default:
      return undefined;
  }
}

/**
 * `titles: false` leaves the free text out (a title, a proposal's or a run's name): for a host whose
 * redaction rules could not be read, so that nothing they would have hidden is shown.
 */
export interface MonitorTextOptions {
  titles?: boolean;
}

/** The redaction of one consumer of the events, with what it does when the host's rules fail. */
export interface MonitorRedaction {
  /** The host's redaction; the built-in rules alone once the host's failed. */
  redact(text: string): string;
  /** `false` once the host's redaction failed, or when the consumer was started without titles. */
  titles(): boolean;
  /** Word something with this redaction. Worded again without titles when the rules failed on the way. */
  text<T>(make: (redact: (text: string) => string, options: MonitorTextOptions) => T): T;
}

/**
 * Fail closed on redaction rules that cannot be used (a project rule that throws is one that could not
 * be read): from then on the built-in rules apply and no free text is shown (`titles: false`), since
 * nothing says what the lost rules would have hidden in it.
 */
export function monitorRedaction(
  redact: (text: string) => string,
  options: MonitorTextOptions = {},
): MonitorRedaction {
  let titles = options.titles !== false;
  let failed = false;
  const guarded = (text: string): string => {
    if (!failed) {
      try {
        return redact(text);
      } catch {
        failed = true;
        titles = false;
      }
    }
    return redactText(text);
  };
  return {
    redact: guarded,
    titles: () => titles,
    text(make) {
      const before = titles;
      const made = make(guarded, { titles });
      return before && !titles ? make(guarded, { titles: false }) : made;
    },
  };
}

const TITLE_FIELDS = ["title", "name", "slug", "summary", "message"];

/**
 * One event as one line: `<kind> <run_id> [<step>[#<attempt>]] [<TASK-KEY>] ["<title>"] [<detail>]
 * id=<event id>`. Text from agents and files is always in quotes and cannot end the line; the id is the
 * last word, whatever a title says.
 */
export function monitorLine(
  fact: MonitorFact,
  redact: (text: string) => string,
  options: MonitorTextOptions = {},
): string {
  const words: string[] = [word(fact.kind, redact) ?? "event"];
  const runId = typeof fact.run_id === "string" ? fact.run_id : undefined;
  if (runId !== undefined) {
    words.push(RUN_ID_PATTERN.test(runId) ? runId : (word(runId, redact) ?? "?"));
  }
  const step = word(fact.node_slug, redact);
  if (step !== undefined) {
    words.push(typeof fact.attempt === "number" ? `${step}#${count(fact.attempt)}` : step);
  }
  const key = word(fact.task_key, redact) ?? word(fact.key, redact);
  if (key !== undefined) words.push(key);
  const title =
    typeof fact.title === "string"
      ? fact.title
      : fact.kind === "proposal"
        ? fact.name
        : RUN_EVENT_KINDS.includes(fact.kind)
          ? fact.slug
          : undefined;
  if (typeof title === "string" && title !== "" && options.titles !== false) {
    words.push(quoted(title, redact));
  }
  const detail = detailOf(fact, redact);
  if (detail !== undefined) words.push(detail);
  words.push(`id=${/^ev_[0-9a-f]{12}$/.test(fact.id) ? fact.id : "ev_000000000000"}`);
  return words.join(" ");
}

/** The fields of an inbox item that an event leaves out: long, and read from the inbox when wanted. */
export const EVENT_OMITS = ["prompt", "changes", "redo", "refused"];

/** As `monitorText`, cut the way the inbox cuts its texts, so an event's field reads as the item's. */
const jsonText = (text: string, redact: (text: string) => string): string =>
  cutText(redact(strip(redact(text), false)));

function cleanDeep(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return jsonText(value, redact);
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return undefined;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => cleanDeep(v, redact, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value).slice(0, 50)) {
    out[jsonText(key, redact)] = cleanDeep(inner, redact, depth + 1);
  }
  return out;
}

/**
 * One event as an object: the inbox item without its four long fields, with `at`. Every text in it is
 * redacted, cleaned of control and invisible characters and redacted again.
 */
export function monitorJson(
  fact: MonitorFact,
  redact: (text: string) => string,
  options: MonitorTextOptions = {},
): Record<string, unknown> {
  const { part: _part, rank: _rank, id, at, kind, ...rest } = fact;
  const out: Record<string, unknown> = { kind: word(kind, redact) ?? "event", id };
  for (const [key, value] of Object.entries(rest)) {
    if (EVENT_OMITS.includes(key) || value === undefined) continue;
    if (options.titles === false && TITLE_FIELDS.includes(key)) continue;
    out[key] = cleanDeep(value, redact);
  }
  out.at = at;
  return out;
}

/** `not_watching <part> "<reason>"`: said once for a chain of cursors, and it wakes nobody. */
export function monitorOffLine(off: MonitorOff, redact: (text: string) => string): string {
  return `not_watching ${off.part} ${quoted(off.detail, redact)}`;
}

export function monitorOffJson(
  off: MonitorOff,
  redact: (text: string) => string,
): Record<string, unknown> {
  return { kind: "not_watching", part: off.part, detail: monitorText(off.detail, redact) };
}

/**
 * The line of `--initial`: everything that waits now, each with its id. Only what the inbox lists; the
 * first `MONITOR_LIMITS.initial`, and how many more.
 */
export function monitorInitialLine(
  facts: readonly MonitorFact[],
  redact: (text: string) => string,
  options: MonitorTextOptions = {},
): string {
  const waiting = facts.filter(isInboxFact);
  if (waiting.length === 0) return "waiting 0";
  const shown = waiting
    .slice(0, MONITOR_LIMITS.initial)
    .map((fact) => monitorLine(fact, redact, options));
  const more = waiting.length - shown.length;
  if (more > 0) shown.push(`+${more} more (manager_inbox)`);
  return `waiting ${waiting.length}: ${shown.join(" | ")}`;
}

export function monitorInitialJson(
  facts: readonly MonitorFact[],
  redact: (text: string) => string,
  options: MonitorTextOptions = {},
): Record<string, unknown> {
  const waiting = facts.filter(isInboxFact);
  const shown = waiting.slice(0, MONITOR_LIMITS.initial);
  return {
    kind: "initial",
    waiting: shown.map((fact) => monitorJson(fact, redact, options)),
    omitted: waiting.length - shown.length,
  };
}
