/**
 * The attach protocol of a terminal session, and of an sdk session (TASK-FHXB): length-prefixed frames over a
 * byte stream. Pure: bytes in, bytes out. A frame is one type byte, a 32-bit big-endian length and that many
 * bytes. Everything a peer sends is untrusted: an unknown type or an oversize length ends the decoding for good
 * (fail closed).
 */
import {
  type CardCheck,
  type CardNote,
  type CardShow,
  checkCardNote,
  checkCardShow,
} from "./cards";
import {
  type DecodeEventResult,
  decodeEvent,
  EFFORTS,
  type Effort,
  encodeEvent,
  type SdkCapabilities,
  SESSION_EVENT_VERSION,
  type SessionEvent,
} from "./sessions/events";

export const ATTACH_PROTOCOL_VERSION = 1;
/** The most one frame may carry. The holder cuts its output into frames of at most this size. */
export const MAX_FRAME_PAYLOAD = 64 * 1024;
export const FRAME_HEADER_BYTES = 5;

export const FRAME = {
  HELLO: 0x01,
  INPUT: 0x02,
  RESIZE: 0x03,
  SEND: 0x04,
  /** sdk: end the turn that runs. */
  INTERRUPT: 0x05,
  /** sdk: how a person's own program of the engine joins the session (an engine whose `nativeAttach` is live). */
  NATIVE_ASK: 0x06,
  /** sdk: the model of the next turns (an engine whose `setModel` is declared). */
  SET_MODEL: 0x07,
  /** sdk: a card a manager's server shows the person (`ui.show`); the holder checks it and keeps it in the feed. */
  UI_SHOW: 0x08,
  /** sdk: what the person did through a card of this session (the node's facts); the holder tells its agent. */
  CARD_NOTE: 0x09,
  /** sdk: the effort of the next turns (an engine whose `setEffort` is declared). */
  SET_EFFORT: 0x0a,
  WELCOME: 0x11,
  OUTPUT: 0x12,
  SENT: 0x13,
  /** sdk: one event of the session's stream. */
  EVENT: 0x14,
  /** sdk: the answer to `NATIVE_ASK`. */
  NATIVE: 0x15,
  /** sdk: the answer to `UI_SHOW`: the `seq` the card took in the feed. */
  UI_SHOWN: 0x16,
  /** sdk: the answer to `CARD_NOTE`: the holder took it. */
  NOTED: 0x17,
  BYE: 0x1f,
} as const;
export type FrameType = (typeof FRAME)[keyof typeof FRAME];

const KNOWN_TYPES: ReadonlySet<number> = new Set(Object.values(FRAME));
/** Frames only a client may send, and frames only the holder may send. */
export const CLIENT_FRAMES: ReadonlySet<number> = new Set([
  FRAME.HELLO,
  FRAME.INPUT,
  FRAME.RESIZE,
  FRAME.SEND,
  FRAME.INTERRUPT,
  FRAME.NATIVE_ASK,
  FRAME.SET_MODEL,
  FRAME.SET_EFFORT,
  FRAME.UI_SHOW,
  FRAME.CARD_NOTE,
]);
export const HOLDER_FRAMES: ReadonlySet<number> = new Set([
  FRAME.WELCOME,
  FRAME.OUTPUT,
  FRAME.SENT,
  FRAME.EVENT,
  FRAME.NATIVE,
  FRAME.UI_SHOWN,
  FRAME.NOTED,
  FRAME.BYE,
]);

export interface Frame {
  type: FrameType;
  payload: Uint8Array;
}

/**
 * A two-way byte stream between the holder and one client. The socket implements it in `packages/local`; a test
 * uses an in-memory pair.
 */
export interface AttachStream {
  /** Queues the bytes for the peer. */
  write(data: Uint8Array): void;
  /** Bytes written here that the peer has not taken yet. */
  pending(): number;
  onData(listener: (data: Uint8Array) => void): void;
  /** Called once, for an end and for an error alike. */
  onClose(listener: (error?: Error) => void): void;
  /** Stops and restarts the delivery of the peer's bytes (backpressure). */
  pause(): void;
  resume(): void;
  /** Sends what is queued, then closes. */
  close(): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const encodeFrame = (
  type: FrameType,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array => {
  if (payload.length > MAX_FRAME_PAYLOAD) {
    throw new RangeError(`a frame carries at most ${MAX_FRAME_PAYLOAD} bytes`);
  }
  const out = new Uint8Array(FRAME_HEADER_BYTES + payload.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, FRAME_HEADER_BYTES);
  return out;
};

/** Bytes of any length as frames of one type, each within the limit. */
export const encodeChunked = (
  type: typeof FRAME.INPUT | typeof FRAME.OUTPUT,
  data: Uint8Array,
): Uint8Array[] => {
  const frames: Uint8Array[] = [];
  for (let at = 0; at < data.length; at += MAX_FRAME_PAYLOAD) {
    frames.push(encodeFrame(type, data.subarray(at, at + MAX_FRAME_PAYLOAD)));
  }
  return frames;
};

export type FrameProblem = "unknown_type" | "oversize";

export interface FrameDecoder {
  /** The whole frames the bytes so far hold; a partial frame waits for the next call. */
  push(chunk: Uint8Array): { frames: Frame[]; problem?: FrameProblem };
  /** Bytes of a frame that is not whole yet. */
  buffered(): number;
  /**
   * Bytes the decoder has copied to keep what it holds, since it was made: at most a small multiple of the bytes
   * pushed, however they were cut into chunks.
   */
  moved(): number;
}

/** The store of a decoder that waits for nothing is given back when it grew past this. */
const DECODER_KEEP_BYTES = 2 * (FRAME_HEADER_BYTES + MAX_FRAME_PAYLOAD);

export const createFrameDecoder = (): FrameDecoder => {
  // The bytes not yet decoded are `store[start..end)`. A chunk is appended in place and the store doubles when it
  // is full, so a frame that arrives a byte at a time is copied a bounded number of times, not once per byte.
  let store = new Uint8Array(0);
  let start = 0;
  let end = 0;
  let failed: FrameProblem | undefined;
  let moved = 0;
  const append = (chunk: Uint8Array): void => {
    const held = end - start;
    moved += chunk.length;
    if (store.length - end < chunk.length) {
      const need = held + chunk.length;
      moved += held;
      if (need <= store.length) store.copyWithin(0, start, end);
      else {
        const grown = new Uint8Array(Math.max(need, 2 * store.length));
        grown.set(store.subarray(start, end));
        store = grown;
      }
      start = 0;
      end = held;
    }
    store.set(chunk, end);
    end += chunk.length;
  };
  return {
    buffered: () => end - start,
    moved: () => moved,
    push(chunk) {
      if (failed) return { frames: [], problem: failed };
      append(chunk);
      const frames: Frame[] = [];
      // The type and the length are judged as soon as they are there, before any payload is kept.
      while (end - start >= 1) {
        const type = store[start] as number;
        if (!KNOWN_TYPES.has(type)) {
          failed = "unknown_type";
          break;
        }
        if (end - start < FRAME_HEADER_BYTES) break;
        const length = new DataView(store.buffer, store.byteOffset + start + 1, 4).getUint32(0);
        if (length > MAX_FRAME_PAYLOAD) {
          failed = "oversize";
          break;
        }
        if (end - start < FRAME_HEADER_BYTES + length) break;
        frames.push({
          type: type as FrameType,
          payload: store.slice(start + FRAME_HEADER_BYTES, start + FRAME_HEADER_BYTES + length),
        });
        start += FRAME_HEADER_BYTES + length;
      }
      if (failed || start === end) {
        start = 0;
        end = 0;
        if (failed || store.length > DECODER_KEEP_BYTES) store = new Uint8Array(0);
      }
      return failed ? { frames, problem: failed } : { frames };
    },
  };
};

export interface TerminalSize {
  cols: number;
  rows: number;
}

export const MAX_TERMINAL_SIDE = 4096;

export const isTerminalSize = (value: unknown): value is TerminalSize => {
  if (typeof value !== "object" || value === null) return false;
  const { cols, rows } = value as { cols?: unknown; rows?: unknown };
  const side = (n: unknown) =>
    typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_TERMINAL_SIDE;
  return side(cols) && side(rows);
};

export interface HelloMessage {
  v: number;
  /** Absent for a client that does not show the terminal (`send`): it gets no output and resizes nothing. */
  size?: TerminalSize;
  /** A client of an sdk session; it never has a size. A terminal holder that is sent one does not serve it. */
  mode?: "sdk";
  /** sdk: the events after this `seq` of the feed come first. */
  from?: number;
  /** sdk: the client also wants the raw events of the engine (the native channel). */
  native?: true;
}

export type ByeReason =
  | "exited"
  | "killed"
  | "holder_error"
  | "version"
  | "protocol"
  | "hello_timeout"
  | "full"
  | "lagging";

export interface ByeMessage {
  reason: ByeReason;
  text?: string;
  exitCode?: number;
  signal?: string;
}

export interface SendMessage {
  text: string;
  submit?: boolean;
  /** The host's turn to an sdk session it drives: begun only when the session is idle (`SENT` with 0 bytes when not). */
  host?: boolean;
  /**
   * What the feed shows of a person's message when the engine gets more than their words (a question at a gate is
   * wrapped in what the agent may and may not do): the `message.person` of the turn is this.
   */
  shown?: string;
}

const json = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value));

const parse = (payload: Uint8Array): unknown => {
  try {
    return JSON.parse(decoder.decode(payload)) as unknown;
  } catch {
    return undefined;
  }
};

const sizeOf = (size: TerminalSize): TerminalSize => ({ cols: size.cols, rows: size.rows });

export const encodeHello = (
  size: TerminalSize | undefined,
  v: number = ATTACH_PROTOCOL_VERSION,
): Uint8Array => encodeFrame(FRAME.HELLO, json({ v, ...(size ? sizeOf(size) : {}) }));
export const encodeWelcome = (size: TerminalSize): Uint8Array =>
  encodeFrame(FRAME.WELCOME, json({ v: ATTACH_PROTOCOL_VERSION, ...sizeOf(size) }));
export const encodeResize = (size: TerminalSize): Uint8Array =>
  encodeFrame(FRAME.RESIZE, json(sizeOf(size)));
export const encodeBye = (message: ByeMessage): Uint8Array => encodeFrame(FRAME.BYE, json(message));
export const encodeSend = (message: SendMessage): Uint8Array =>
  encodeFrame(FRAME.SEND, json(message));
export const encodeSent = (bytes: number): Uint8Array => encodeFrame(FRAME.SENT, json({ bytes }));

/** `undefined` for a payload that is not a hello; the version is the caller's to judge. */
export const parseHello = (payload: Uint8Array): HelloMessage | undefined => {
  const value = parse(payload);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { v, cols, rows, mode, from, native } = value as Record<string, unknown>;
  if (typeof v !== "number" || !Number.isInteger(v)) return undefined;
  if (mode !== undefined) {
    if (mode !== "sdk" || cols !== undefined || rows !== undefined) return undefined;
    if (from !== undefined && !(typeof from === "number" && Number.isInteger(from) && from >= 0))
      return undefined;
    if (native !== undefined && native !== true) return undefined;
    return {
      v,
      mode,
      ...(from !== undefined ? { from } : {}),
      ...(native === true ? { native } : {}),
    };
  }
  if (cols === undefined && rows === undefined) return { v };
  return isTerminalSize(value) ? { v, size: sizeOf(value) } : undefined;
};

export const parseSize = (payload: Uint8Array): TerminalSize | undefined => {
  const value = parse(payload);
  return isTerminalSize(value) ? sizeOf(value) : undefined;
};

export const parseBye = (payload: Uint8Array): ByeMessage | undefined => {
  const value = parse(payload);
  if (typeof value !== "object" || value === null) return undefined;
  const { reason, text, exitCode, signal } = value as Record<string, unknown>;
  if (typeof reason !== "string") return undefined;
  return {
    reason: reason as ByeReason,
    ...(typeof text === "string" ? { text } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    ...(typeof signal === "string" ? { signal } : {}),
  };
};

export const parseSend = (payload: Uint8Array): SendMessage | undefined => {
  const value = parse(payload);
  if (typeof value !== "object" || value === null) return undefined;
  const { text, submit, host, shown } = value as Record<string, unknown>;
  if (typeof text !== "string") return undefined;
  if (submit !== undefined && typeof submit !== "boolean") return undefined;
  if (host !== undefined && host !== true) return undefined;
  if (shown !== undefined && typeof shown !== "string") return undefined;
  return {
    text,
    ...(submit !== undefined ? { submit } : {}),
    ...(host === true ? { host } : {}),
    ...(typeof shown === "string" ? { shown } : {}),
  };
};

export const parseSent = (payload: Uint8Array): { bytes: number } | undefined => {
  const value = parse(payload);
  const bytes = (value as { bytes?: unknown } | null | undefined)?.bytes;
  return typeof bytes === "number" ? { bytes } : undefined;
};

/** The hello of an sdk client: the feed after `from`, and the native channel when asked for. */
export const encodeSdkHello = (opts: { from?: number; native?: boolean }): Uint8Array =>
  encodeFrame(
    FRAME.HELLO,
    json({
      v: ATTACH_PROTOCOL_VERSION,
      mode: "sdk",
      ...(opts.from !== undefined ? { from: opts.from } : {}),
      ...(opts.native === true ? { native: true } : {}),
    }),
  );

export interface SdkWelcome {
  v: number;
  mode: "sdk";
  /** The last `seq` of the session so far. */
  seq: number;
  capabilities: SdkCapabilities;
}

export const encodeSdkWelcome = (opts: {
  seq: number;
  capabilities: SdkCapabilities;
}): Uint8Array =>
  encodeFrame(
    FRAME.WELCOME,
    json({
      v: ATTACH_PROTOCOL_VERSION,
      mode: "sdk",
      seq: opts.seq,
      capabilities: opts.capabilities,
    }),
  );

/** The id of the event the capabilities of a welcome are read through; it is never stored. */
const PROBE_ID = "00000000-0000-7000-8000-000000000000";

/** `undefined` for a welcome that is not an sdk holder's. Capabilities are read as a `session.started` reads them. */
export const parseSdkWelcome = (payload: Uint8Array): SdkWelcome | undefined => {
  const value = parse(payload);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { v, mode, seq, capabilities } = value as Record<string, unknown>;
  if (typeof v !== "number" || !Number.isInteger(v) || mode !== "sdk") return undefined;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) return undefined;
  const started = decodeEvent({
    v: SESSION_EVENT_VERSION,
    id: PROBE_ID,
    seq: 1,
    ts: 0,
    type: "session.started",
    engine: "x",
    nativeId: "x",
    permissions: "dontAsk",
    capabilities,
  });
  if (!started.ok || started.event.type !== "session.started") return undefined;
  return { v, mode, seq, capabilities: started.event.capabilities };
};

export const encodeInterrupt = (): Uint8Array => encodeFrame(FRAME.INTERRUPT, json({}));

/** What a model is named by: an engine's own id or alias (`sonnet`, `claude-opus-5-5`, `openai/gpt-5`), never more. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,127}$/;

export const encodeSetModel = (model: string): Uint8Array =>
  encodeFrame(FRAME.SET_MODEL, json({ model }));

/** The model a `SET_MODEL` names, or `undefined` for a payload that does not name one. */
export const parseSetModel = (payload: Uint8Array): string | undefined => {
  const value = parse(payload);
  const model = (value as { model?: unknown } | null | undefined)?.model;
  return typeof model === "string" && MODEL_NAME.test(model) ? model : undefined;
};

export const encodeSetEffort = (effort: Effort): Uint8Array =>
  encodeFrame(FRAME.SET_EFFORT, json({ effort }));

/** The effort a `SET_EFFORT` names, or `undefined` for a payload that does not name one kodel knows. */
export const parseSetEffort = (payload: Uint8Array): Effort | undefined => {
  const effort = (parse(payload) as { effort?: unknown } | null | undefined)?.effort;
  return (EFFORTS as readonly unknown[]).includes(effort) ? (effort as Effort) : undefined;
};

/**
 * How a person's own program of the engine joins a live session beside the holder (`kodel agent attach` on an engine
 * whose `nativeAttach` is live): the arguments after the program's name, and the variables it needs (opencode: the
 * password of its server, which this frame is the one way to carry: the argv of a process is public). Or why not.
 * Asked only after the welcome, by a person's command; a process of the same user can ask it too, as it can read the
 * engine's environment (TASK-3BXC).
 */
export type NativeLaunch = { argv: string[]; env: Record<string, string> } | { refused: string };

export const encodeNativeAsk = (): Uint8Array => encodeFrame(FRAME.NATIVE_ASK, json({}));
export const encodeNative = (launch: NativeLaunch): Uint8Array =>
  encodeFrame(FRAME.NATIVE, json(launch));

export const parseNative = (payload: Uint8Array): NativeLaunch | undefined => {
  const value = parse(payload);
  if (typeof value !== "object" || value === null) return undefined;
  const { argv, env, refused } = value as Record<string, unknown>;
  if (typeof refused === "string") return { refused };
  if (!Array.isArray(argv) || !argv.every((a): a is string => typeof a === "string")) {
    return undefined;
  }
  if (typeof env !== "object" || env === null || Array.isArray(env)) return undefined;
  const vars = Object.entries(env as Record<string, unknown>);
  if (!vars.every(([name, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof v === "string")) {
    return undefined;
  }
  return { argv, env: Object.fromEntries(vars) as Record<string, string> };
};

/** One event as a frame. Throws for an event that does not fit a frame (the holder cuts texts long before that). */
export const encodeEventFrame = (event: SessionEvent): Uint8Array =>
  encodeFrame(FRAME.EVENT, encoder.encode(encodeEvent(event)));

export const parseEventFrame = (payload: Uint8Array): DecodeEventResult => {
  const value = parse(payload);
  return value === undefined ? { ok: false, code: "SKIP", why: "not JSON" } : decodeEvent(value);
};

/** A card for the holder to keep. Throws for one that does not fit a frame (the snapshot is bounded far below). */
export const encodeUiShow = (show: CardShow): Uint8Array => encodeFrame(FRAME.UI_SHOW, json(show));

/** The card a `UI_SHOW` carries, checked against the schemas of its tool; a refusal says why. */
export const parseUiShow = (payload: Uint8Array): CardCheck<CardShow> => {
  const value = parse(payload);
  if (value === undefined) {
    return { ok: false, message: "not JSON", issues: [{ path: [], message: "not JSON" }] };
  }
  return checkCardShow(value);
};

export const encodeUiShown = (seq: number): Uint8Array =>
  encodeFrame(FRAME.UI_SHOWN, json({ seq }));

export const parseUiShown = (payload: Uint8Array): { seq: number } | undefined => {
  const seq = (parse(payload) as { seq?: unknown } | null | undefined)?.seq;
  return typeof seq === "number" && Number.isInteger(seq) && seq > 0 ? { seq } : undefined;
};

export const encodeCardNote = (note: CardNote): Uint8Array =>
  encodeFrame(FRAME.CARD_NOTE, json(note));

/** The note a `CARD_NOTE` carries, checked: ids, an outcome and counts only. */
export const parseCardNote = (payload: Uint8Array): CardCheck<CardNote> => {
  const value = parse(payload);
  if (value === undefined) {
    return { ok: false, message: "not JSON", issues: [{ path: [], message: "not JSON" }] };
  }
  return checkCardNote(value);
};

export const encodeNoted = (): Uint8Array => encodeFrame(FRAME.NOTED, json({}));

/** What an sdk holder answers a terminal's hello with. */
export const SDK_TERMINAL_HELLO_BYE: ByeMessage = {
  reason: "protocol",
  text: "this session has no terminal (mode sdk)",
};
