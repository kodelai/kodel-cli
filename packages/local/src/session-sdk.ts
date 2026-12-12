/**
 * An sdk session (TASK-FHXB): the holder drives a coding agent over the engine's own protocol, through an
 * `EngineAdapter` that the starter of the holder hands in (as the PTY module is handed in). No terminal: one stream
 * of events (`sessions/events.ts`), a feed file of the completed ones, a readable tail made from it, and the
 * socket of the session for live readers, `SEND` and `INTERRUPT`.
 *
 * Every output goes through one release function and the one rule of redaction: the feed, the tail, the frames of
 * the socket and the native channel get only what it has released. What the engine asks for (a permission) is
 * refused at once (D-1).
 */
import { type ChildProcess, spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  AGENT_SESSION_PATTERN,
  ATTACH_PROTOCOL_VERSION,
  type AttachStream,
  type ByeMessage,
  CARD_NOTE_BATCH_MS,
  type CardNote,
  type CardShow,
  capEventsLog,
  cardNotesText,
  createFrameDecoder,
  decodeEvents,
  decodeRecord,
  type Effort,
  EVENTS_LOG_LIMIT,
  encodeBye,
  encodeEventFrame,
  encodeNative,
  encodeNoted,
  encodeRecord,
  encodeSdkWelcome,
  encodeSent,
  encodeUiShown,
  eventLine,
  eventText,
  FRAME,
  type Frame,
  isFeedEvent,
  type ModelChoice,
  type NativeLaunch,
  type ProcessSandbox,
  parseCardNote,
  parseHello,
  parseSend,
  parseSetEffort,
  parseSetModel,
  parseUiShow,
  type RedactRule,
  redactCompleted,
  redactNativeEvent,
  SDK_TERMINAL_HELLO_BYE,
  type SdkCapabilities,
  type SdkPermissions,
  SESSION_EVENT_VERSION,
  SessionError,
  type SessionEvent,
  type SessionEventOf,
  type StreamRedactor,
  streamMargin,
  streamRedactor,
} from "@kodel-ai/pipeline-core";
import { type AttachTimers, realAttachTimers } from "./attach-server";
import { KILL_GRACE_MS } from "./command";
import { appendAuditLine, ManagerWatcher } from "./manager-watch";
import { descendantGroupsOf, processIdentity } from "./process-table";
import { newUuid } from "./project-identity";
import { createSandbox, noneSandbox } from "./sandbox";
import { SdkWatcher, turnEndsSession, type WatchSpawner, type WatchTimers } from "./sdk-watcher";
import type { HolderInput } from "./session-holder";
import { ATTACH_FLUSH_MS, candidatesOf, HOLDER_SIGNALS, type HolderSignal } from "./session-pty";
import {
  AGENT_FILE,
  readSession,
  readStatus,
  replaceRecord,
  STATUS_FILE,
  STOP_FILE,
  type StatusRecord,
  TAIL_FILE,
} from "./session-records";
import {
  type BoundSocket,
  bindSessionSocket,
  type SocketBinder,
  type SocketRoots,
} from "./session-socket";
import { resolveBase } from "./storage-paths";

// ── the trait ───────────────────────────────────────────────────────────────

type Bare<E> = E extends unknown ? Omit<E, "v" | "id" | "seq" | "ts" | "turn"> : never;

/**
 * What an engine adapter says, normalized: an event without `v`, `id`, `seq`, `ts` and `turn` (the holder numbers them)
 * and without the events only the holder makes (`session.started`, `session.status`, `turn.started`,
 * `log.truncated`, `native`). `permission.denied` here is the engine's own refusal (`by: "engine"`).
 */
export type EngineEvent =
  | Bare<
      | SessionEventOf<"message.delta">
      | SessionEventOf<"message.completed">
      | SessionEventOf<"tool.started">
      | SessionEventOf<"tool.output.delta">
      | SessionEventOf<"tool.completed">
      | SessionEventOf<"permission.denied">
      | SessionEventOf<"turn.completed">
      | SessionEventOf<"usage.limits">
      | SessionEventOf<"task.started">
      | SessionEventOf<"task.completed">
      | SessionEventOf<"error">
    > /** The engine begins a turn by itself (claude after its background work ends): a turn of the session when none runs. */
  | { type: "turn.begun" };

export interface EngineStart {
  /** The engine's program and arguments, as the starter built them. */
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  permissions: SdkPermissions;
  model?: string;
  effort?: Effort;
  /** The engine may write nothing: its own sandbox, where it has one, is read-only on every turn. */
  readOnly?: true;
  /** A new conversation with this id, or one to continue. */
  session?: string;
  resume?: string;
  /**
   * The session's own folder (its records live there): an adapter may keep the engine's temporary files under it,
   * never anything a reader of the records reads.
   */
  dir?: string;
  /**
   * kodel's MCP server for this engine, served by the holder (TASK-M4CA): the adapter points the engine at `url`, with
   * the token in the engine's environment under `MCP_TOKEN_ENV`, in place of the server its argv starts.
   */
  mcp?: { url: string; token: string };
  /** Wraps the start in the session's sandbox (TASK-M4CA); `spawnEngine` applies it. */
  wrap?: EngineWrap;
  /**
   * The port on the host's loopback that leads to a port of the engine's own loopback (a container's): the adapter of
   * an engine that serves its protocol on a port connects there. Absent: the same port.
   */
  reach?: (port: number) => Promise<number>;
}

/** What the sandbox makes of one start of the engine's program. */
export type EngineWrap = (request: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}) => {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
};

/** The variable the engine finds the token of kodel's MCP endpoint in (TASK-M4CA). */
export const MCP_TOKEN_ENV = "KODEL_MCP_TOKEN";

/** Starts the HTTP endpoint of the worker's MCP server (the CLI's `startMcpBridge`). */
export type McpBridgeStarter = (input: {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  listen: string;
  connect: string;
}) => Promise<{ url: string; token: string; close(): Promise<void> }>;

export interface EngineReady {
  /** The id of the engine's conversation. */
  nativeId: string;
  /** The engine named the id itself (the starter could not choose it): the holder writes it into `agent.json` once. */
  observed?: boolean;
  /** Only for showing (D-8). */
  engineVersion?: string;
  /** The models a person may switch to (an engine that declares `setModel` and names them). */
  models?: ModelChoice[];
}

export interface EngineSession {
  /** The engine's process; it leads a process group of its own (`spawnEngine`). */
  readonly pid: number;
  /** The engine answered and its conversation is known; a rejection ends the session. */
  readonly ready: Promise<EngineReady>;
  /** Begins a turn with this text. The holder calls it only between turns. */
  send(text: string): void;
  /** Ends the turn that runs; the adapter then reports `turn.completed` with `interrupted`. */
  interrupt(): void;
  /**
   * Gives this text to the turn that runs (only where the adapter declares `steer`). Resolves `false` when the
   * engine did not take it (the turn had just ended): the holder then gives it as a turn of its own.
   */
  steer?(text: string): Promise<boolean>;
  /**
   * How a person's own program of the engine joins the session beside the holder (only where the adapter declares
   * `nativeAttach: "live"`): the arguments after the program's name and the variables it needs; nothing while the
   * engine is not ready.
   */
  nativeAttach?(): { argv: string[]; env: Record<string, string> } | undefined;
  /** The model of the turns from the next one on (only where the adapter declares `setModel`). */
  setModel?(model: string): void;
  /** The effort of the turns from the next one on (only where the adapter declares `setEffort`). */
  setEffort?(effort: Effort): void;
  /** Asks the engine to end (it closes its input, say). The holder signals the group after a grace. */
  end(): void;
}

/** Something the engine asks for. The holder refuses it at once (D-1). */
export interface PermissionRequest {
  name: string;
  detail?: string;
  refuse(): void;
}

export interface EngineListener {
  event(event: EngineEvent): void;
  /** A raw event of the engine, for the native channel: released only when `isWhole` says so. */
  native(raw: Record<string, unknown>): void;
  permission(request: PermissionRequest): void;
  /** An event the adapter cannot read (unknown, broken): the holder shows one line and goes on. */
  unknown(why: string): void;
  /** The engine's process ended. */
  exit(exit: { code: number | null; signal: string | null }): void;
  /**
   * The adapter saw what it must not let go on (opencode: rules or servers changed by someone other than kodel): the
   * holder says why and ends the session (`exited` 1), as it ends one whose agent is not left waiting.
   */
  fail?(message: string): void;
}

export interface EngineAdapter {
  readonly engine: string;
  /** All ten keys (`sdkCapabilities`). */
  readonly capabilities: SdkCapabilities;
  /** Whether a raw event carries a finished value (the native channel releases no other). */
  isWhole(raw: Record<string, unknown>): boolean;
  /** Whether a tool's name is a call of a kodel tool (the watcher's `lastCall`). */
  isKodelCall(name: string): boolean;
  /** Starts the engine; resolves once its process runs, rejects when it could not start. */
  start(request: EngineStart, listener: EngineListener): Promise<EngineSession>;
}

/** The adapters a holder knows, by engine name; made only for the engine a session runs. */
export type EngineAdapters = Readonly<Record<string, () => EngineAdapter>>;

/**
 * Starts an engine's program as the leader of its own process group (so the holder can end all of it), with the
 * session's mark in its environment. Resolves when it runs.
 */
export const spawnEngine = (
  request: Pick<EngineStart, "argv" | "cwd" | "env" | "wrap">,
  stdio: ("pipe" | "ignore")[] = ["pipe", "pipe", "pipe"],
): Promise<ChildProcess> =>
  new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      const plain = {
        argv: request.argv,
        cwd: request.cwd,
        env: { ...request.env, KODEL_ENGINE: "1" },
      };
      const run = request.wrap === undefined ? plain : request.wrap(plain);
      child = spawn(run.argv[0] as string, run.argv.slice(1), {
        cwd: run.cwd,
        env: run.env,
        detached: true,
        stdio: stdio as ["pipe" | "ignore", "pipe" | "ignore", "pipe" | "ignore"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.once("spawn", () => resolve(child));
    child.once("error", reject);
  });

// ── the agent record ────────────────────────────────────────────────────────

/**
 * The one replacement of `agent.json` (TASK-FHXB): the id of a conversation the engine named after the start is
 * written once, atomically, with `source: "observed"`. A record that names a conversation already is left as it
 * is; so is one that cannot be read. Returns whether the file was replaced.
 */
export const recordObservedConversation = (dir: string, id: string): boolean => {
  if (!AGENT_SESSION_PATTERN.test(id)) return false;
  const path = join(dir, AGENT_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  const read = decodeRecord("agent", raw);
  if (!read.ok || read.record.session !== undefined) return false;
  const { resumes, ...rest } = read.record;
  replaceRecord(
    path,
    encodeRecord("agent", {
      ...rest,
      session: id,
      source: "observed",
      ...(resumes !== undefined ? { resumes } : {}),
    }),
  );
  return true;
};

export const UNKNOWN_CONVERSATION_TEXT = "the id of the agent's conversation is not known";

/** The conversation a new session continues, from the agent record of the one before it; refused without an id. */
export const conversationToResume = (agent: { session?: string }): string => {
  if (agent.session === undefined) throw new SessionError("UNSUPPORTED", UNKNOWN_CONVERSATION_TEXT);
  return agent.session;
};

// ── the feed file ───────────────────────────────────────────────────────────

export const FEED_FILE = "events.jsonl";

/**
 * A reader that follows a feed file as it grows. The holder replaces the file when it caps it (one rename): the
 * reader reads the file it holds to its end, opens the new one and goes on after the last `seq` it gave, so no
 * line written after the cut is lost and none is given twice. A line not finished yet waits for the next read.
 */
export class FeedFollower {
  private fd: number | undefined;
  private ino: number | undefined;
  private carry = "";
  private lastSeq = 0;
  /** Set when a line of a newer kodel stopped the reading. */
  newer: string | undefined;

  constructor(private readonly path: string) {}

  read(): SessionEvent[] {
    if (this.newer !== undefined) return [];
    const events: SessionEvent[] = [];
    if (this.fd !== undefined) events.push(...this.drain());
    let current: number | undefined;
    try {
      current = statSync(this.path).ino;
    } catch {
      return events; // not there yet, or the session was removed
    }
    if (this.fd === undefined || current !== this.ino) {
      this.close();
      try {
        this.fd = openSync(this.path, "r");
        this.ino = fstatSync(this.fd).ino;
      } catch {
        return events;
      }
      this.carry = "";
      // A reader that read the old file to its end lost nothing at the cut: the marker is not news to it.
      const fresh = this.lastSeq === 0;
      events.push(...this.drain().filter((e) => fresh || e.type !== "log.truncated"));
    }
    return events;
  }

  close(): void {
    if (this.fd !== undefined) {
      try {
        closeSync(this.fd);
      } catch {
        // closed
      }
    }
    this.fd = undefined;
  }

  private drain(): SessionEvent[] {
    const fd = this.fd as number;
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = this.carry + Buffer.concat(chunks).toString("utf8");
    const end = text.lastIndexOf("\n");
    this.carry = text.slice(end + 1);
    const read = decodeEvents(text.slice(0, end + 1));
    const events = read.events.filter((event) => event.seq > this.lastSeq);
    if (!read.ok) this.newer = read.why;
    for (const event of events) this.lastSeq = Math.max(this.lastSeq, event.seq);
    return events;
  }
}

// ── the release ─────────────────────────────────────────────────────────────
/** Unknown events of the engine shown as a line each, at most this many different ones. */
const UNKNOWN_LINES = 20;
/** A delta is sent in pieces of at most this many characters: a frame holds 64 KiB. */
const DELTA_PIECE = 8 * 1024;
const LABEL_BYTES = 512;
const TURN_TYPES = new Set(["turn.", "message.", "tool.", "permission."]);
const isTurnEvent = (type: string): boolean =>
  [...TURN_TYPES].some((prefix) => type.startsWith(prefix));
const SECRET_NAME = /token|secret|password|passwd|key|auth|credential/i;

/** One frame of an event; a text that does not fit is cut until it does (escapes can make JSON longer than the text). */
const frameOf = (event: SessionEvent): Uint8Array | undefined => {
  let current: SessionEvent = event;
  for (let i = 0; i < 8; i++) {
    try {
      return encodeEventFrame(current);
    } catch {
      if (!("text" in current) || typeof current.text !== "string") return undefined;
      const text = current.text.slice(0, Math.floor(current.text.length / 2));
      current = (
        current.type === "message.completed"
          ? { ...current, text, truncated: true }
          : { ...current, text }
      ) as SessionEvent;
    }
  }
  return undefined;
};

/** A delta text cut into pieces a frame holds. */
const pieces = (text: string): string[] => {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += DELTA_PIECE) out.push(text.slice(at, at + DELTA_PIECE));
  return out;
};

// ── the socket ──────────────────────────────────────────────────────────────

export const SDK_MAX_CLIENTS = 8;
export const SDK_HELLO_TIMEOUT_MS = 5_000;
/** What one client may leave unread before it is dropped. */
export const SDK_LAG_BYTES = 4 * 1024 * 1024;

interface SdkClient {
  stream: AttachStream;
  state: "new" | "ready" | "gone";
  native: boolean;
  cancelHello: () => void;
  decoder: ReturnType<typeof createFrameDecoder>;
}

export interface SdkServerOptions {
  timers?: AttachTimers;
  maxClients?: number;
  helloTimeoutMs?: number;
  lagBytes?: number;
  /** The last `seq` and the capabilities, for a `WELCOME`. */
  welcome(): { seq: number; capabilities: SdkCapabilities };
  /** The feed after `from`, then the text the open streams have released (one delta each). */
  replay(from: number): SessionEvent[];
  /**
   * A person's message: queued while a turn runs. `host`: the host's turn, taken only when the session is idle.
   * `shown`: what the feed shows as the person's words when the engine gets more (a question at a gate).
   * Returns the bytes taken (0: not taken).
   */
  send(text: string, host?: boolean, shown?: string): number;
  interrupt(): void;
  /** A person's choice of model (`SET_MODEL`). */
  setModel?(model: string): void;
  /** A person's choice of effort (`SET_EFFORT`). */
  setEffort?(effort: Effort): void;
  /** How a person's own program of the engine joins the session (`NATIVE_ASK`), or why not. */
  native?(): NativeLaunch;
  /**
   * A card the server of a manager shows the person (`UI_SHOW`), checked already: the `seq` it took in the feed, or
   * why it was not kept. A session without it keeps no cards.
   */
  show?(card: CardShow): { seq: number } | { refused: string };
  /**
   * What the person did through a card of this session (`CARD_NOTE`, the node's facts), checked already: taken to
   * be told to the agent, or why not. A session without it takes no notes.
   */
  note?(note: CardNote): true | { refused: string };
}

/** The holder's side of the socket of an sdk session: its clients, over `AttachStream`s. */
export class SdkServer {
  private readonly clients = new Set<SdkClient>();
  private ended: ByeMessage | undefined;
  private readonly timers: AttachTimers;

  constructor(private readonly options: SdkServerOptions) {
    this.timers = options.timers ?? realAttachTimers;
  }

  clientCount(): number {
    return this.clients.size;
  }

  accept(stream: AttachStream): void {
    if (this.ended) {
      this.refuse(stream, this.ended);
      return;
    }
    const max = this.options.maxClients ?? SDK_MAX_CLIENTS;
    if (this.clients.size >= max) {
      this.refuse(stream, { reason: "full", text: `${max} clients are connected already` });
      return;
    }
    const client: SdkClient = {
      stream,
      state: "new",
      native: false,
      cancelHello: () => {},
      decoder: createFrameDecoder(),
    };
    this.clients.add(client);
    client.cancelHello = this.timers.setTimeout(() => {
      if (client.state === "new")
        this.drop(client, { reason: "hello_timeout", text: "no hello in time" });
    }, this.options.helloTimeoutMs ?? SDK_HELLO_TIMEOUT_MS);
    stream.onClose(() => this.forget(client));
    // Asked again after every frame: handling one may have dropped the client.
    const gone = (): boolean => client.state === "gone";
    stream.onData((data) => {
      try {
        if (gone()) return;
        const { frames, problem } = client.decoder.push(data);
        for (const frame of frames) {
          if (gone()) return;
          this.frame(client, frame);
        }
        if (problem && !gone()) {
          this.drop(client, {
            reason: "protocol",
            text: problem === "oversize" ? "the frame is too long" : "the frame type is not known",
          });
        }
      } catch {
        this.drop(client, { reason: "protocol", text: "the frame could not be handled" });
      }
    });
  }

  /** An event to every client that is ready; `native` only to those that asked for it. */
  broadcast(event: SessionEvent): void {
    const frame = frameOf(event);
    if (frame === undefined) return;
    for (const client of [...this.clients]) {
      if (client.state !== "ready") continue;
      if (event.type === "native" && !client.native) continue;
      this.deliver(client, frame);
    }
  }

  end(bye: ByeMessage): void {
    if (this.ended) return;
    this.ended = bye;
    for (const client of [...this.clients]) this.drop(client, bye);
  }

  private frame(client: SdkClient, frame: Frame): void {
    if (client.state === "new") {
      if (frame.type !== FRAME.HELLO) {
        this.drop(client, { reason: "protocol", text: "the first frame must be a hello" });
        return;
      }
      const hello = parseHello(frame.payload);
      if (!hello) {
        this.drop(client, { reason: "protocol", text: "the hello cannot be read" });
        return;
      }
      if (hello.v !== ATTACH_PROTOCOL_VERSION) {
        this.drop(client, {
          reason: "version",
          text: `this holder speaks version ${ATTACH_PROTOCOL_VERSION} of the attach protocol, the client ${hello.v}`,
        });
        return;
      }
      if (hello.mode !== "sdk") {
        this.drop(client, SDK_TERMINAL_HELLO_BYE);
        return;
      }
      client.cancelHello();
      client.state = "ready";
      client.native = hello.native === true;
      client.stream.write(encodeSdkWelcome(this.options.welcome()));
      for (const event of this.options.replay(hello.from ?? 0)) {
        const out = frameOf(event);
        if (out !== undefined) this.deliver(client, out);
      }
      return;
    }
    switch (frame.type) {
      case FRAME.SEND: {
        const message = parseSend(frame.payload);
        if (!message) {
          this.drop(client, { reason: "protocol", text: "the send cannot be read" });
          return;
        }
        const bytes = this.options.send(message.text, message.host === true, message.shown);
        if (client.state === "ready") client.stream.write(encodeSent(bytes));
        return;
      }
      case FRAME.INTERRUPT:
        this.options.interrupt();
        return;
      case FRAME.SET_MODEL: {
        const model = parseSetModel(frame.payload);
        if (model === undefined) {
          this.drop(client, { reason: "protocol", text: "the model cannot be read" });
          return;
        }
        this.options.setModel?.(model);
        return;
      }
      case FRAME.SET_EFFORT: {
        const effort = parseSetEffort(frame.payload);
        if (effort === undefined) {
          this.drop(client, { reason: "protocol", text: "the effort cannot be read" });
          return;
        }
        this.options.setEffort?.(effort);
        return;
      }
      case FRAME.NATIVE_ASK: {
        const launch = this.options.native?.() ?? {
          refused: "this session's engine takes no program of its own beside the holder",
        };
        if (client.state === "ready") client.stream.write(encodeNative(launch));
        return;
      }
      case FRAME.UI_SHOW: {
        // Closed: a card that does not hold to its tool's schemas, or a session that keeps none, appends nothing.
        const card = parseUiShow(frame.payload);
        if (!card.ok) {
          this.drop(client, { reason: "protocol", text: `the card is refused: ${card.message}` });
          return;
        }
        const kept = this.options.show?.(card.value) ?? {
          refused: "this session keeps no cards",
        };
        if ("refused" in kept) {
          this.drop(client, { reason: "protocol", text: kept.refused });
          return;
        }
        if (client.state === "ready") client.stream.write(encodeUiShown(kept.seq));
        return;
      }
      case FRAME.CARD_NOTE: {
        const note = parseCardNote(frame.payload);
        if (!note.ok) {
          this.drop(client, { reason: "protocol", text: `the note is refused: ${note.message}` });
          return;
        }
        const taken = this.options.note?.(note.value) ?? { refused: "this session takes no notes" };
        if (taken !== true) {
          this.drop(client, { reason: "protocol", text: taken.refused });
          return;
        }
        if (client.state === "ready") client.stream.write(encodeNoted());
        return;
      }
      default:
        this.drop(client, { reason: "protocol", text: "a client may not send this frame" });
    }
  }

  private deliver(client: SdkClient, frame: Uint8Array): void {
    if (client.stream.pending() + frame.length > (this.options.lagBytes ?? SDK_LAG_BYTES)) {
      this.drop(client, { reason: "lagging", text: "the client does not read; connect again" });
      return;
    }
    try {
      client.stream.write(frame);
    } catch {
      this.forget(client);
    }
  }

  private refuse(stream: AttachStream, bye: ByeMessage): void {
    try {
      stream.write(encodeBye(bye));
      stream.close();
    } catch {
      // gone
    }
  }

  private forget(client: SdkClient): void {
    if (client.state === "gone") return;
    client.state = "gone";
    client.cancelHello();
    this.clients.delete(client);
  }

  private drop(client: SdkClient, bye: ByeMessage): void {
    if (client.state === "gone") return;
    this.forget(client);
    this.refuse(client.stream, bye);
  }
}

// ── the holder's branch ─────────────────────────────────────────────────────

/** What the sdk branch needs of the outside; every part has a real default except the engines. */
export interface SdkHolderParts {
  engines?: EngineAdapters;
  /** Serves the worker's MCP server over HTTP (TASK-M4CA); needed by a session whose input names one. */
  mcpBridge?: McpBridgeStarter;
  bind?: SocketBinder;
  roots?: SocketRoots;
  timers?: AttachTimers;
  /** How often the tail is written and the folder looked at. */
  watchMs?: number;
  /** How long the holder waits, at its end, for the clients to take what was queued for them. */
  flushMs?: number;
  onSignal?: (signal: HolderSignal, listener: () => void) => () => void;
  /** How long an engine that was told to end has before its group is killed. */
  killGraceMs?: number;
  /** The most the feed file holds (`EVENTS_LOG_LIMIT`). */
  eventsLimit?: number;
  /** The watcher's process and clock. */
  watch?: { spawn?: WatchSpawner; timers?: WatchTimers };
  /** The process groups of the engine's descendants (`descendantGroupsOf`); a test gives its own. */
  descendantGroups?: (pid: number) => number[];
  /** How long notes of cards are gathered before they are told (`CARD_NOTE_BATCH_MS`). */
  noteBatchMs?: number;
}

export interface SdkHolderContext {
  input: HolderInput;
  boot: (line: string) => void;
  now: () => number;
  first: StatusRecord;
  rules: RedactRule[];
  safe: (text: string) => string;
  failBoot: (reason: "holder_error" | "rules_unknown", text: string) => number;
  tailBytes: number;
  statusEveryMs: number;
  lastBytes: (text: string, bytes: number) => string;
  parts: SdkHolderParts;
}

const onProcessSignal = (signal: HolderSignal, listener: () => void): (() => void) => {
  process.on(signal, listener);
  return () => process.off(signal, listener);
};

type End = Pick<StatusRecord, "state" | "reason" | "signal" | "exitCode">;

/**
 * Runs one sdk session to its end, after the holder created its `starting` record. As in a terminal session the
 * socket is bound before the engine exists, `ready` is said only when the socket listens and the engine runs, and
 * every way out tells the clients, closes the socket and ends the engine's process group.
 */
export async function runSdkHolder(context: SdkHolderContext): Promise<number> {
  const { input, boot, now, first, failBoot, parts, rules } = context;
  const sdk = input.sdk;
  const statusPath = join(input.dir, STATUS_FILE);
  if (sdk === undefined) return failBoot("holder_error", "the input of an sdk session has no sdk");
  const make = parts.engines?.[sdk.engine];
  if (make === undefined) {
    return failBoot("holder_error", `this holder has no adapter for the engine ${sdk.engine}`);
  }
  let adapter: EngineAdapter;
  try {
    adapter = make();
  } catch (error) {
    return failBoot("holder_error", (error as Error).message);
  }
  const argv = input.argv;
  if (argv === undefined || argv.length === 0) {
    return failBoot("holder_error", "an sdk session needs argv");
  }

  // ── state
  let seq = 0;
  let turn = 0;
  let inTurn: { origin: "start" | "person" | "wake" | "engine"; calledKodel: boolean } | undefined;
  /** The background work the engine said it started and has not said ended (`task.started`). */
  const openTasks = new Set<string>();
  const queue: { text: string; shown?: string }[] = [];
  /**
   * Notes of the person's decisions through this session's cards: gathered for `CARD_NOTE_BATCH_MS`, then told after
   * the turn that runs, as a turn of their own when the session is idle (`docs/plans/agent_cards.md`).
   */
  const notes: CardNote[] = [];
  let notesTimer: (() => void) | undefined;
  let notesDue = false;
  let lastCall: number | undefined;
  let lastOutputAt: number | undefined;
  let engine: EngineSession | undefined;
  let started = false; // session.started was said
  let over = false;
  let endAs: End | undefined;
  let timedOut = false;
  let signalled: HolderSignal | undefined;
  let exited = false;
  const unknownSeen = new Set<string>();
  const secrets = Object.entries(input.env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value.length >= 8)
    .map(([, value]) => value.length);
  const margin = streamMargin(secrets);
  const streams = new Map<
    string,
    {
      redactor: StreamRedactor;
      type: "message.delta" | "tool.output.delta";
      turn: number;
      tool?: string;
      released: string;
    }
  >();

  // ── the feed and the tail
  const feedPath = join(input.dir, FEED_FILE);
  const limit = parts.eventsLimit ?? EVENTS_LOG_LIMIT;
  let feed: { seq: number; line: string; event: SessionEvent }[] = [];
  let feedBytes = 0;
  let tail = "";
  let tailDirty = true;
  const addTail = (event: SessionEvent): void => {
    const text = eventText(event);
    if (text === undefined) return;
    tail += `${text}\n`;
    if (tail.length > context.tailBytes * 4) tail = context.lastBytes(tail, context.tailBytes * 2);
    tailDirty = true;
  };
  const writeFeed = (event: SessionEvent): void => {
    const line = eventLine(event);
    feed.push({ seq: event.seq, line, event });
    feedBytes += Buffer.byteLength(line);
    try {
      appendFileSync(feedPath, line, { mode: 0o600 });
    } catch {
      // the folder is gone; the watcher below ends the session
    }
    if (feedBytes <= limit) return;
    const ts = now();
    const markerId = newUuid(ts);
    const capped = capEventsLog(
      feed.map((f) => f.line).join(""),
      { id: markerId, seq: seq + 1, ts },
      limit,
    );
    if (capped === undefined) return;
    seq++;
    // One rename: a reader that holds the old file reads it to its end, then finds the new one.
    try {
      writeFileSync(`${feedPath}.tmp`, capped.text, { mode: 0o600 });
      renameSync(`${feedPath}.tmp`, feedPath);
    } catch {
      // gone
    }
    // The cut keeps whole lines at the end: the marker, then as many of the last lines as are left.
    const keptLines = capped.text.split("\n").filter((l) => l !== "").length - 1;
    const markerEvent: SessionEvent = {
      v: SESSION_EVENT_VERSION,
      id: markerId,
      seq,
      ts,
      type: "log.truncated",
      dropped: capped.dropped,
    };
    feed = [
      { seq, line: eventLine(markerEvent), event: markerEvent },
      ...feed.slice(feed.length - keptLines),
    ];
    feedBytes = Buffer.byteLength(capped.text);
    addTail(markerEvent);
    server.broadcast(markerEvent);
  };
  const flushTail = (): void => {
    if (!tailDirty) return;
    tailDirty = false;
    try {
      const target = join(input.dir, TAIL_FILE);
      writeFileSync(`${target}.tmp`, context.lastBytes(tail, context.tailBytes), { mode: 0o600 });
      renameSync(`${target}.tmp`, target);
    } catch {
      // gone
    }
  };

  /** The one way out: every event is redacted before this, and goes to the feed (if completed) and the clients. */
  const out = (event: SessionEvent): void => {
    if (isFeedEvent(event)) {
      try {
        eventLine(event);
      } catch {
        return; // an adapter gave a value the schema does not hold: nothing of it goes anywhere
      }
      writeFeed(event);
      addTail(event);
    }
    if (isTurnEvent(event.type)) lastOutputAt = event.ts;
    server.broadcast(event);
  };
  const head = () => {
    const ts = now();
    return { v: SESSION_EVENT_VERSION as 2, id: newUuid(ts), seq: ++seq, ts };
  };
  /** The head of an event that repeats a place in the feed (`seq`) without taking a new one. */
  const headAt = (at: number) => {
    const ts = now();
    return { v: SESSION_EVENT_VERSION as 2, id: newUuid(ts), seq: at, ts };
  };
  const done = (text: string) => redactCompleted(text, rules);
  const label = (text: string) => redactCompleted(text, rules, LABEL_BYTES).text;

  const closeStream = (key: string): void => {
    const stream = streams.get(key);
    if (!stream) return;
    streams.delete(key);
    const rest = stream.redactor.flush();
    if (rest === "") return;
    for (const piece of pieces(rest)) {
      out(
        stream.type === "message.delta"
          ? { ...head(), type: "message.delta", turn: stream.turn, text: piece }
          : {
              ...head(),
              type: "tool.output.delta",
              turn: stream.turn,
              tool: stream.tool ?? "",
              text: piece,
            },
      );
    }
  };
  const delta = (
    type: "message.delta" | "tool.output.delta",
    key: string,
    text: string,
    tool?: string,
  ): void => {
    let stream = streams.get(key);
    if (!stream) {
      stream = {
        redactor: streamRedactor(rules, margin),
        type,
        turn,
        ...(tool !== undefined ? { tool } : {}),
        released: "",
      };
      streams.set(key, stream);
    }
    const released = stream.redactor.push(text);
    if (released === "") return;
    stream.released += released;
    for (const piece of pieces(released)) {
      out(
        type === "message.delta"
          ? { ...head(), type, turn, text: piece }
          : { ...head(), type, turn, tool: tool ?? "", text: piece },
      );
    }
  };

  /** An event of the engine, redacted by the rule of its kind. */
  const release = (event: EngineEvent): void => {
    switch (event.type) {
      case "message.delta":
        delta("message.delta", `m:${turn}`, event.text);
        return;
      case "tool.output.delta": {
        const tool = label(event.tool);
        delta("tool.output.delta", `t:${tool}`, event.text, tool);
        return;
      }
      case "message.completed": {
        closeStream(`m:${turn}`);
        const text = done(event.text);
        out({ ...head(), type: "message.completed", turn, ...text });
        return;
      }
      case "tool.started": {
        if (adapter.isKodelCall(event.name)) {
          lastCall = now();
          if (inTurn) inTurn.calledKodel = true;
        }
        out({
          ...head(),
          type: "tool.started",
          turn,
          tool: label(event.tool),
          name: label(event.name),
          ...(event.summary !== undefined ? { summary: done(event.summary).text } : {}),
        });
        return;
      }
      case "tool.completed": {
        const tool = label(event.tool);
        closeStream(`t:${tool}`);
        out({
          ...head(),
          type: "tool.completed",
          turn,
          tool,
          ok: event.ok,
          ...(event.summary !== undefined ? { summary: done(event.summary).text } : {}),
        });
        return;
      }
      case "permission.denied":
        out({
          ...head(),
          type: "permission.denied",
          turn,
          name: label(event.name),
          by: event.by,
          ...(event.detail !== undefined ? { detail: done(event.detail).text } : {}),
        });
        return;
      case "usage.limits":
        out({
          ...head(),
          type: "usage.limits",
          windows: event.windows.map((w) => ({ ...w, name: label(w.name) })),
        });
        return;
      case "error":
        out({ ...head(), type: "error", message: done(event.message).text });
        return;
      case "turn.completed":
        turnCompleted(event);
        return;
      case "task.started":
        openTasks.add(event.task);
        out({
          ...head(),
          type: "task.started",
          task: label(event.task),
          kind: label(event.kind),
          ...(event.description !== undefined ? { description: done(event.description).text } : {}),
        });
        return;
      case "task.completed":
        // The end of work that never ran in the background (a subagent the turn waited for) says nothing.
        if (!openTasks.delete(event.task)) return;
        out({ ...head(), type: "task.completed", task: label(event.task), status: event.status });
        return;
      case "turn.begun":
        // Only after kodel's first turn: claude says a turn begins for every turn, kodel's own included.
        if (over || !started || turn === 0 || inTurn !== undefined) return;
        clearIdle();
        turn++;
        inTurn = { origin: "engine", calledKodel: false };
        out({ ...head(), type: "turn.started", turn, origin: "engine" });
        out({ ...head(), type: "session.status", status: "working" });
        return;
    }
  };

  // ── turns
  /** A person's message into the feed, through the one rule of redaction: the readers show what was sent. */
  const personSaid = (text: string): void => {
    out({ ...head(), type: "message.person", turn, ...done(text) });
  };
  // ── the end of an idle session (`sdk.idle_stop_ms`): the next message continues it in a new session
  let idleCancel: (() => void) | undefined;
  const clearIdle = (): void => {
    idleCancel?.();
    idleCancel = undefined;
  };
  const armIdle = (): void => {
    clearIdle();
    const after = sdk.idle_stop_ms;
    if (after === undefined || over) return;
    idleCancel = timers.setTimeout(() => {
      idleCancel = undefined;
      if (over || inTurn !== undefined || queue.length > 0) return;
      // Notes not told yet keep the session: told by its next turn, never lost to its end. So does background
      // work the engine still runs: it begins a turn of its own when that work ends.
      if (notes.length > 0 || openTasks.size > 0) {
        armIdle();
        return;
      }
      // A manager stays while an agent it started still works: its wake-up needs this holder.
      if (managerWatcher?.holding() === true) {
        armIdle();
        return;
      }
      finish({ code: 0 });
    }, after);
  };
  /**
   * `shown`: the person's words the feed shows, when the engine gets more than them. `kodel`: kodel's own words at the
   * head of the text (notes of cards), shown as kodel's and never as the person's.
   */
  const beginTurn = (
    text: string,
    origin: "start" | "person" | "wake",
    shown?: string,
    kodel?: string,
  ): void => {
    if (over || engine === undefined) return;
    clearIdle();
    turn++;
    inTurn = { origin, calledKodel: false };
    out({ ...head(), type: "turn.started", turn, origin });
    if (kodel !== undefined) out({ ...head(), type: "message.kodel", turn, ...done(kodel) });
    if (origin === "person") personSaid(shown ?? text);
    // A manager's first turn carries its rules and a recap; what the person said is what the feed shows of it.
    else if (origin === "start" && sdk.personText !== undefined) personSaid(sdk.personText);
    out({ ...head(), type: "session.status", status: "working" });
    try {
      engine.send(text);
    } catch (error) {
      release({
        type: "error",
        message: `the message could not be given to the engine: ${(error as Error).message}`,
      });
      turnCompleted({ type: "turn.completed", status: "error" });
    }
  };
  const turnCompleted = (event: Bare<SessionEventOf<"turn.completed">>): void => {
    if (inTurn === undefined) return; // a turn nobody began: nothing to end
    for (const key of [...streams.keys()]) closeStream(key);
    const ended = inTurn;
    inTurn = undefined;
    out({
      ...head(),
      type: "turn.completed",
      turn,
      status: event.status,
      ...(event.cost !== undefined ? { cost: event.cost } : {}),
      ...(event.tokens !== undefined ? { tokens: event.tokens } : {}),
      ...(event.context !== undefined ? { context: event.context } : {}),
    });
    out({ ...head(), type: "session.status", status: event.status === "error" ? "error" : "idle" });
    if (over) return;
    if (
      watcher !== undefined &&
      ended.origin !== "engine" &&
      openTasks.size === 0 &&
      turnEndsSession(ended.origin, event.status, ended.calledKodel)
    ) {
      finish({
        code: 1,
        error:
          event.status === "error"
            ? "the turn ended in an error; the agent is not left waiting"
            : "the turn ended without a call of kodel; the agent is not left waiting",
      });
      return;
    }
    if (tellNotes()) return;
    const next = queue.shift();
    if (next !== undefined) beginTurn(next.text, "person", next.shown);
    else {
      watcher?.idle();
      managerWatcher?.idle();
      armIdle();
    }
  };

  /**
   * Tells the gathered notes once they are due and no turn runs: at the head of a person's message that waits, or as
   * a turn of their own. Whether a turn began.
   */
  const tellNotes = (): boolean => {
    if (!notesDue || notes.length === 0 || over || !started || inTurn !== undefined) return false;
    const text = cardNotesText(notes.splice(0));
    notesDue = false;
    const next = queue.shift();
    if (next !== undefined)
      beginTurn(`${text}\n\n${next.text}`, "person", next.shown ?? next.text, text);
    else beginTurn(text, "wake", undefined, text);
    return true;
  };
  const takeNote = (note: CardNote): true | { refused: string } => {
    if (over) return { refused: "the session is ending" };
    notes.push(note);
    if (notesTimer === undefined && !notesDue) {
      notesTimer = timers.setTimeout(() => {
        notesTimer = undefined;
        notesDue = true;
        tellNotes();
      }, parts.noteBatchMs ?? CARD_NOTE_BATCH_MS);
    }
    return true;
  };

  const server = new SdkServer({
    ...(parts.timers ? { timers: parts.timers } : {}),
    welcome: () => ({ seq, capabilities: adapter.capabilities }),
    replay: (from) => {
      const kept = feed.filter((f) => f.seq > from).map((f) => f.event);
      const open: SessionEvent[] = [];
      for (const stream of streams.values()) {
        if (stream.released === "") continue;
        for (const piece of pieces(stream.released)) {
          open.push(
            stream.type === "message.delta"
              ? { ...headAt(seq), type: "message.delta", turn: stream.turn, text: piece }
              : {
                  ...headAt(seq),
                  type: "tool.output.delta",
                  turn: stream.turn,
                  tool: stream.tool ?? "",
                  text: piece,
                },
          );
        }
      }
      return [...kept, ...open];
    },
    send: (text, host, shown) => {
      if (host) {
        // The host's turn (decision V13): only into an idle session, never queued behind a person's message
        // nor steered into a turn that runs; the host asks again at its next look.
        if (inTurn !== undefined || queue.length > 0 || !started || over) return 0;
        beginTurn(text, "wake");
        return Buffer.byteLength(text);
      }
      const queued = shown === undefined ? { text } : { text, shown };
      if (inTurn === undefined && started && !over) beginTurn(text, "person", shown);
      else if (
        inTurn !== undefined &&
        !over &&
        adapter.capabilities.steer &&
        engine?.steer !== undefined
      ) {
        // The engine takes it into the turn that runs; one it did not take waits for the turn's end.
        engine.steer(text).then(
          (taken) => {
            if (taken && !over) personSaid(shown ?? text);
            if (taken || over) return;
            if (inTurn === undefined && started) beginTurn(text, "person", shown);
            else queue.push(queued);
          },
          () => {
            if (!over) queue.push(queued);
          },
        );
      } else if (!over) queue.push(queued);
      return Buffer.byteLength(text);
    },
    native: () => {
      if (adapter.capabilities.nativeAttach !== "live") {
        return {
          refused: `${adapter.engine}'s own program does not join a session beside its holder`,
        };
      }
      const launch = over || exited ? undefined : engine?.nativeAttach?.();
      return launch ?? { refused: `${adapter.engine} is not ready` };
    },
    interrupt: () => {
      if (inTurn !== undefined && engine !== undefined && !over) {
        try {
          engine.interrupt();
        } catch {
          // the engine is going
        }
      }
    },
    // Only a manager of the node shows cards; its server is a child of this holder (`findOwnManagerSession`).
    ...(sdk.wake?.kind === "children"
      ? {
          note: takeNote,
          show: (card: CardShow) => {
            if (over) return { refused: "the session is ending" };
            const scrub = (value: unknown): unknown => {
              if (typeof value === "string") return done(value).text;
              if (Array.isArray(value)) return value.map(scrub);
              if (typeof value === "object" && value !== null) {
                // A key is text the agent chose as much as a value is: a secret may be put in either.
                return Object.fromEntries(
                  Object.entries(value).map(([k, v]) => [done(k).text, scrub(v)]),
                );
              }
              return value;
            };
            const event: SessionEvent = {
              ...head(),
              type: "ui.show",
              turn,
              tool: card.tool,
              uri: card.uri,
              args: scrub(card.args) as Record<string, unknown>,
              snapshot: scrub(card.snapshot) as Record<string, unknown>,
              at: card.at,
            };
            try {
              eventLine(event);
            } catch (error) {
              // the seq it took stays unused, as a refused event of an adapter leaves it
              return { refused: `the card is refused: ${(error as Error).message}` };
            }
            out(event);
            return { seq: event.seq };
          },
        }
      : {}),
    setModel: (model) => {
      if (over || engine === undefined || !adapter.capabilities.setModel) return;
      if (engine.setModel === undefined) return;
      try {
        engine.setModel(model);
      } catch {
        return; // the engine is going
      }
      out({ ...head(), type: "session.model", model: label(model) });
    },
    setEffort: (effort) => {
      if (over || engine === undefined || !adapter.capabilities.setEffort) return;
      if (engine.setEffort === undefined) return;
      try {
        engine.setEffort(effort);
      } catch {
        return; // the engine is going
      }
      out({ ...head(), type: "session.effort", effort });
    },
  });

  // ── the end
  const cleanups: (() => void)[] = [];
  let bridge: { url: string; token: string; close(): Promise<void> } | undefined;
  // The session's hold of its area's container (TASK-M4CA), released at the end.
  let heldArea: { release(): Promise<void> } | undefined;
  const forwards: { close(): void }[] = [];
  let escalate: (() => void) | undefined;
  const timers = parts.timers ?? realAttachTimers;
  /**
   * The process groups the engine's descendants made of their own (a sandbox runs each command in a terminal session
   * of its own): listed before the first signal, while they still descend from the engine, and signalled with it, or
   * a SIGKILL of the engine's group alone leaves them running (the codex spike, killing the sandbox processes).
   */
  let ownGroups: number[] = [];
  const signalOwnGroups = (signal: NodeJS.Signals): void => {
    for (const group of ownGroups) {
      try {
        process.kill(-group, signal);
      } catch {
        // gone
      }
    }
  };
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (engine === undefined || exited) return;
    try {
      process.kill(-engine.pid, signal);
    } catch {
      try {
        process.kill(engine.pid, signal);
      } catch {
        // gone
      }
    }
    signalOwnGroups(signal);
  };
  const listOwnGroups = (): void => {
    if (engine === undefined || exited) return;
    const pid = engine.pid;
    try {
      const found = (parts.descendantGroups ?? descendantGroupsOf)(pid);
      ownGroups = [...new Set([...ownGroups, ...found])].filter(
        (group) => group > 1 && group !== pid && group !== process.pid,
      );
    } catch {
      // the table cannot be read: the engine's group is signalled all the same
    }
  };
  const stopEngine = (): void => {
    if (engine === undefined || exited) return;
    if (!over) listOwnGroups();
    over = true;
    try {
      engine.end();
    } catch {
      // going
    }
    signalGroup("SIGTERM");
    escalate ??= timers.setTimeout(() => {
      if (!exited) signalGroup("SIGKILL");
    }, parts.killGraceMs ?? KILL_GRACE_MS);
  };
  /** The holder ends the session: the run is over, or nobody would wake the agent any more. */
  const finish = (how: { code: number; error?: string }): void => {
    if (endAs !== undefined || exited) return;
    if (how.error !== undefined) out({ ...head(), type: "error", message: done(how.error).text });
    endAs = { state: "exited", exitCode: how.code };
    clearIdle();
    notesTimer?.();
    watcher?.stop();
    managerWatcher?.stop();
    stopEngine();
  };

  // The manager of the node is woken by the agents it started; no turn of its own ends it, so no `watcher` here.
  const managerWatcher =
    sdk.wake?.kind === "children"
      ? new ManagerWatcher({
          wake: sdk.wake,
          // the name of the conversation, from the record the starter wrote before this holder began
          name: (() => {
            const record = readSession(input.dir);
            return (
              (typeof record === "string" ? undefined : record.name) ?? sdk.wake.name ?? "manager"
            );
          })(),
          ...(parts.watch?.spawn ? { spawn: parts.watch.spawn } : {}),
          ...(parts.watch?.timers ? { timers: parts.watch.timers } : {}),
          now,
          busy: () => inTurn !== undefined || queue.length > 0 || !started,
          tell: (text) => beginTurn(text, "wake"),
          audit: (line) => {
            const base = sdk.wake?.env.KODEL_STATE_DIR ?? resolveBase(process.env);
            void appendAuditLine(base, line, now()).catch(() => undefined);
          },
        })
      : undefined;

  const watcher =
    sdk.wake !== undefined && sdk.wake.kind === undefined
      ? new SdkWatcher({
          wake: sdk.wake,
          ...(parts.watch?.spawn ? { spawn: parts.watch.spawn } : {}),
          ...(parts.watch?.timers ? { timers: parts.watch.timers } : {}),
          sessionStarted: input.started,
          busy: () => inTurn !== undefined || queue.length > 0 || !started,
          lastCall: () => lastCall,
          tell: (text) => beginTurn(text, "wake"),
          end: finish,
        })
      : undefined;

  // ── the socket, then the signals
  let socket: BoundSocket;
  try {
    socket = await (parts.bind ?? bindSessionSocket)(
      candidatesOf(input, parts.roots ?? {}),
      input.socket?.uid ?? -1,
    );
  } catch (error) {
    return failBoot("holder_error", `the socket could not be bound: ${(error as Error).message}`);
  }
  let left = false;
  const leave = (bye: ByeMessage): void => {
    if (left) return;
    left = true;
    server.end(bye);
    socket.close();
  };
  for (const signal of HOLDER_SIGNALS) {
    cleanups.push(
      (parts.onSignal ?? onProcessSignal)(signal, () => {
        if (exited) return;
        signalled ??= signal;
        watcher?.stop();
        managerWatcher?.stop();
        stopEngine();
      }),
    );
  }
  let readySaid = false;
  try {
    socket.onClient((stream) => server.accept(stream));
    if (signalled !== undefined) {
      leave({ reason: "killed", text: "the holder was stopped" });
      try {
        replaceRecord(
          statusPath,
          encodeRecord("status", {
            ...first,
            state: "killed",
            ...(existsSync(join(input.dir, STOP_FILE))
              ? { reason: "stopped" as const }
              : { signal: signalled }),
            since: now(),
          }),
        );
      } catch {
        // gone
      }
      boot(
        `HOLDER_BOOT_FAILED:${context.safe("the holder was stopped before the engine started")}`,
      );
      return 1;
    }

    // ── the sandbox and kodel's MCP endpoint (TASK-M4CA), both outside the engine
    let sandbox: ProcessSandbox | undefined;
    if (input.sandbox !== undefined) {
      try {
        sandbox = createSandbox(
          { settings: input.sandbox.settings, stateBase: input.sandbox.stateBase, env: {} },
          input.sandbox.homeDir === undefined ? {} : { homeDir: input.sandbox.homeDir },
        );
      } catch (error) {
        leave({ reason: "holder_error", text: "the sandbox is not available" });
        return failBoot("holder_error", (error as Error).message);
      }
    }
    const area = input.sandbox?.area ?? input.cwd;
    if (sandbox?.hold !== undefined) {
      try {
        heldArea = await sandbox.hold(area);
      } catch (error) {
        leave({ reason: "holder_error", text: "the sandbox's area could not be held" });
        return failBoot("holder_error", (error as Error).message);
      }
    }
    if (sdk.mcp !== undefined) {
      if (parts.mcpBridge === undefined) {
        leave({ reason: "holder_error", text: "kodel's MCP server could not be served" });
        return failBoot("holder_error", "this holder cannot serve kodel's MCP server");
      }
      try {
        const endpoint = (sandbox ?? noneSandbox).endpoint(area);
        bridge = await parts.mcpBridge({
          argv: sdk.mcp.argv,
          env: { ...input.env, KODEL_ENGINE: "1", ...sdk.mcp.env },
          cwd: input.cwd,
          listen: endpoint.listen,
          connect: endpoint.connect,
        });
      } catch (error) {
        leave({ reason: "holder_error", text: "kodel's MCP server could not be served" });
        return failBoot("holder_error", `kodel's MCP server: ${(error as Error).message}`);
      }
    }
    const wrap: EngineWrap | undefined =
      sandbox === undefined
        ? undefined
        : (request) => sandbox.wrap({ ...request, area, engine: sdk.engine });
    const reachOf = sandbox?.reach?.bind(sandbox);
    const reach =
      reachOf === undefined
        ? undefined
        : async (port: number) => {
            const forwarded = await reachOf(area, port);
            forwards.push(forwarded);
            return forwarded.port;
          };

    // ── the engine
    let exitInfo: { code: number | null; signal: string | null } = { code: null, signal: null };
    let resolveExit: () => void = () => {};
    const exitedPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const listener: EngineListener = {
      event: (event) => {
        if (!exited) release(event);
      },
      native: (raw) => {
        if (exited) return;
        const event = redactNativeEvent(raw, (r) => adapter.isWhole(r), rules);
        if (event !== undefined) out({ ...head(), type: "native", engine: adapter.engine, event });
      },
      permission: (request) => {
        try {
          request.refuse();
        } catch {
          // the engine went; the denial is shown all the same
        }
        out({
          ...head(),
          type: "permission.denied",
          turn,
          name: label(request.name),
          by: "holder",
          ...(request.detail !== undefined ? { detail: done(request.detail).text } : {}),
        });
      },
      unknown: (why) => {
        const text = label(why);
        if (unknownSeen.has(text) || unknownSeen.size >= UNKNOWN_LINES) return;
        unknownSeen.add(text);
        out({
          ...head(),
          type: "error",
          message: `cannot show an event of ${adapter.engine}: ${text}`,
        });
      },
      fail: (message) => {
        if (exited) return;
        finish({ code: 1, error: message });
      },
      exit: (exit) => {
        if (exited) return;
        exited = true;
        exitInfo = exit;
        escalate?.();
        // What the leader left in its group goes with it, at once: while one of them lives the number is the group's.
        if (engine !== undefined) {
          try {
            process.kill(-engine.pid, "SIGKILL");
          } catch {
            // the group is empty
          }
        }
        signalOwnGroups("SIGKILL");
        resolveExit();
      },
    };
    try {
      engine = await adapter.start(
        {
          argv,
          cwd: input.cwd,
          env: input.env,
          permissions: sdk.permissions,
          ...(sdk.model !== undefined ? { model: sdk.model } : {}),
          ...(sdk.effort !== undefined ? { effort: sdk.effort } : {}),
          ...(sdk.readOnly === true ? { readOnly: true as const } : {}),
          ...(sdk.session !== undefined ? { session: sdk.session } : {}),
          ...(sdk.resume !== undefined ? { resume: sdk.resume } : {}),
          dir: input.dir,
          ...(bridge === undefined ? {} : { mcp: { url: bridge.url, token: bridge.token } }),
          ...(wrap === undefined ? {} : { wrap }),
          ...(reach === undefined ? {} : { reach }),
        },
        listener,
      );
    } catch (error) {
      leave({ reason: "holder_error", text: "the engine could not be started" });
      return failBoot("holder_error", (error as Error).message);
    }
    const pid = engine.pid;
    const childId = processIdentity(pid);
    const withoutSock: StatusRecord = {
      ...first,
      state: "running",
      child: childId ? { pid, identity: childId } : { pid },
      since: now(),
    };
    const running: StatusRecord = { ...withoutSock, sock: socket.path };
    const current = readStatus(input.dir);
    if (typeof current === "string" || current.by !== "holder") {
      signalGroup("SIGKILL");
      leave({ reason: "holder_error", text: "the session was given up" });
      boot("HOLDER_BOOT_FAILED:tombstone");
      return 1;
    }
    try {
      replaceRecord(statusPath, encodeRecord("status", running));
    } catch {
      signalGroup("SIGKILL");
      leave({ reason: "holder_error", text: "the session was given up" });
      return 1;
    }
    boot("ready");
    readySaid = true;
    // A signal that came while the engine was starting found nothing to end: it is acted on now.
    if (signalled !== undefined) stopEngine();

    let cancelTimeout: (() => void) | undefined;
    if (input.timeoutMs !== undefined) {
      cancelTimeout = timers.setTimeout(() => {
        timedOut = true;
        watcher?.stop();
        managerWatcher?.stop();
        stopEngine();
      }, input.timeoutMs);
    }
    let lastWritten = now();
    let written = lastOutputAt;
    const tick = setInterval(() => {
      flushTail();
      if (!existsSync(input.dir)) {
        watcher?.stop();
        managerWatcher?.stop();
        stopEngine();
        return;
      }
      if (lastOutputAt !== written && now() - lastWritten >= context.statusEveryMs) {
        lastWritten = now();
        written = lastOutputAt;
        try {
          replaceRecord(
            statusPath,
            encodeRecord("status", {
              ...running,
              ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
            }),
          );
        } catch {
          // gone
        }
      }
    }, parts.watchMs ?? 1_000);
    cleanups.push(() => clearInterval(tick));

    // The conversation, then the first turn; the watcher from then on.
    engine.ready.then(
      (ready) => {
        if (exited || over) return;
        if (ready.observed) {
          try {
            recordObservedConversation(input.dir, ready.nativeId);
          } catch {
            // the folder is gone
          }
        }
        out({
          ...head(),
          type: "session.started",
          engine: adapter.engine,
          nativeId: label(ready.nativeId),
          permissions: sdk.permissions,
          ...(sdk.model !== undefined ? { model: label(sdk.model) } : {}),
          ...(sdk.effort !== undefined ? { effort: sdk.effort } : {}),
          ...(ready.engineVersion !== undefined
            ? { engineVersion: label(ready.engineVersion) }
            : {}),
          capabilities: adapter.capabilities,
          ...(ready.models !== undefined && ready.models.length > 0
            ? {
                models: ready.models.slice(0, 64).map((m) => ({
                  id: label(m.id),
                  label: label(m.label),
                  ...(m.description === undefined ? {} : { description: label(m.description) }),
                  ...(m.efforts === undefined ? {} : { efforts: m.efforts }),
                  ...(m.default === undefined ? {} : { default: m.default }),
                })),
              }
            : {}),
        });
        started = true;
        if (sdk.prompt !== "")
          beginTurn(
            sdk.prompt,
            sdk.person_first === true ? "person" : "start",
            sdk.person_first === true ? sdk.personText : undefined,
            sdk.kodelText,
          );
        else {
          const next = queue.shift();
          if (next !== undefined) beginTurn(next.text, "person", next.shown);
        }
        watcher?.start();
        managerWatcher?.start();
      },
      (error: unknown) => {
        if (exited || over) return;
        finish({ code: 1, error: `the engine did not answer: ${(error as Error).message}` });
      },
    );

    await exitedPromise;
    cancelTimeout?.();
    watcher?.stop();
    managerWatcher?.stop();
    clearInterval(tick);
    if (inTurn !== undefined) {
      for (const key of [...streams.keys()]) closeStream(key);
      out({ ...head(), type: "turn.completed", turn, status: "error" });
      inTurn = undefined;
    }
    flushTail();

    const stopped = existsSync(join(input.dir, STOP_FILE));
    const end: End = timedOut
      ? { state: "killed", reason: "timeout" }
      : stopped
        ? { state: "killed", reason: "stopped" }
        : signalled !== undefined
          ? { state: "killed", signal: signalled }
          : endAs !== undefined
            ? endAs
            : exitInfo.signal !== null
              ? { state: "killed", signal: exitInfo.signal }
              : { state: "exited", exitCode: exitInfo.code ?? 0 };
    leave(
      end.state === "exited"
        ? { reason: "exited", exitCode: end.exitCode ?? 0 }
        : { reason: "killed", ...(end.signal !== undefined ? { signal: end.signal } : {}) },
    );
    await socket.flushed(parts.flushMs ?? ATTACH_FLUSH_MS);
    const final: StatusRecord = {
      ...withoutSock,
      since: now(),
      ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
      ...end,
    };
    try {
      const check = readStatus(input.dir);
      if (typeof check !== "string" && check.by === "holder") {
        replaceRecord(statusPath, encodeRecord("status", final));
      }
    } catch {
      // gone
    }
    return 0;
  } catch (error) {
    // Nothing here is expected to throw; if something does, the engine does not run on without a holder.
    signalGroup("SIGKILL");
    try {
      const check = readStatus(input.dir);
      if (typeof check !== "string" && check.by === "holder" && check.state !== "killed") {
        const { sock: _sock, ...rest } = check;
        replaceRecord(
          statusPath,
          encodeRecord("status", {
            ...rest,
            state: "killed",
            reason: existsSync(join(input.dir, STOP_FILE)) ? "stopped" : "holder_error",
            since: now(),
          }),
        );
      }
    } catch {
      // gone
    }
    if (!readySaid) boot(`HOLDER_BOOT_FAILED:${context.safe((error as Error).message)}`);
    return 1;
  } finally {
    watcher?.stop();
    managerWatcher?.stop();
    for (const cleanup of cleanups) cleanup();
    leave({ reason: "holder_error", text: "the holder ended" });
    await bridge?.close().catch(() => {});
    for (const forwarded of forwards) forwarded.close();
    // A container lives as long as the last session that holds its area (TASK-M4CA); its files are the mounted
    // folders. A private home of `disk` stays: the engine's conversation is kept there for the next session to resume.
    await heldArea?.release().catch(() => {});
  }
}
