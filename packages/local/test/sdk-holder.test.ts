/**
 * The holder of an sdk session (TASK-FHXB), run in this process with the scripted engine adapter and a socket
 * that binds nothing: its clients are in-memory streams. The engine's program is a real `sleep`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type ByeMessage,
  createFrameDecoder,
  decodeEvents,
  encodeEventFrame,
  encodeFrame,
  encodeHello,
  encodeInterrupt,
  encodeSdkHello,
  encodeSend,
  encodeSetEffort,
  encodeSetModel,
  eventLine,
  FRAME,
  type Frame,
  parseBye,
  parseEventFrame,
  parseSdkWelcome,
  parseSent,
  SDK_CAPABILITY_KEYS,
  SDK_TERMINAL_HELLO_BYE,
  type SdkWelcome,
  type SessionEvent,
} from "@kodel-ai/pipeline-core";
import { idleSinceOf } from "@kodel-ai/pipeline-core/serve";
import { FakeEngineAdapter, type FakeEngineScript } from "../../testkit/src/fake-engine-adapter";
import { AttachServer } from "../src/attach-server";
import { type HolderInput, runHolder } from "../src/session-holder";
import { readStatus } from "../src/session-records";
import { FEED_FILE, FeedFollower, SdkServer } from "../src/session-sdk";
import type { BoundSocket, SocketBinder } from "../src/session-socket";
import { FakeChild, ManualTimers, type MemoryEnd, memoryPair } from "./helpers/attach-fakes";
import { shortDir, uid } from "./helpers/socket-env";

const EID = "00000000-0000-7000-8000-000000000000";

const ID = "a_000000000_0000";
const SECRET = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const HALF_A = SECRET.slice(0, 20);
const HALF_B = SECRET.slice(20);

let base: string;
let dir: string;
beforeEach(() => {
  base = shortDir("kd-sdk-");
  dir = join(base, "session");
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(base, "run"), { mode: 0o700 });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const eventually = async (check: () => boolean, ms = 8_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not reached");
};

/** A client of the socket, as a test drives it. */
class SdkClient {
  frames: Frame[] = [];
  closed = false;
  private readonly decoder = createFrameDecoder();
  constructor(readonly end: MemoryEnd) {
    end.onClose(() => {
      this.closed = true;
    });
    end.onData((bytes) => this.frames.push(...this.decoder.push(bytes).frames));
  }
  write(bytes: Uint8Array): void {
    try {
      this.end.write(bytes);
    } catch {
      // closed
    }
  }
  get events(): SessionEvent[] {
    return this.frames.flatMap((f) => {
      if (f.type !== FRAME.EVENT) return [];
      const read = parseEventFrame(f.payload);
      return read.ok ? [read.event] : [];
    });
  }
  get welcome(): SdkWelcome | undefined {
    const frame = this.frames.find((f) => f.type === FRAME.WELCOME);
    return frame ? parseSdkWelcome(frame.payload) : undefined;
  }
  get bye(): ByeMessage | undefined {
    const frame = this.frames.find((f) => f.type === FRAME.BYE);
    return frame ? parseBye(frame.payload) : undefined;
  }
  get sent(): { bytes: number }[] {
    return this.frames.flatMap((f) =>
      f.type === FRAME.SENT ? [parseSent(f.payload) ?? { bytes: -1 }] : [],
    );
  }
  /** Every byte of every frame, as text: a secret must be in none. */
  get raw(): string {
    return this.frames.map((f) => Buffer.from(f.payload).toString("utf8")).join("\n");
  }
}

interface World {
  lines: string[];
  adapter: FakeEngineAdapter;
  done: Promise<number>;
  connect(hello?: Uint8Array): SdkClient;
  /** The holder is told to end, as by SIGTERM. */
  signal(): void;
  feed(): SessionEvent[];
  feedText(): string;
  tail(): string;
}

const start = (
  script: FakeEngineScript,
  opts: {
    prompt?: string;
    limit?: number;
    env?: Record<string, string>;
    input?: Partial<HolderInput>;
    sdk?: Partial<NonNullable<HolderInput["sdk"]>>;
    timers?: ManualTimers;
  } = {},
): World => {
  const lines: string[] = [];
  const adapter = new FakeEngineAdapter("fake", script);
  let accept: (stream: MemoryEnd) => void = () => {};
  const signals: (() => void)[] = [];
  const bind: SocketBinder = async (list) => {
    const first = list[0] as { path: string; kind: BoundSocket["kind"] };
    return {
      path: first.path,
      kind: first.kind,
      onClient(listener) {
        accept = listener as (stream: MemoryEnd) => void;
      },
      close() {},
      flushed: async () => {},
    };
  };
  const input: HolderInput = {
    v: 2,
    dir,
    argv: ["sleep", "600"],
    cwd: base,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...opts.env },
    graceMs: 30_000,
    started: Date.now(),
    mode: "sdk",
    sdk: { engine: "fake", permissions: "dontAsk", prompt: opts.prompt ?? "go", ...opts.sdk },
    socket: { runDir: join(base, "run"), uid, checkoutKey: "abcdef012345", id: ID },
    timeoutMs: 60_000,
    ...opts.input,
  };
  const done = runHolder({
    input,
    boot: (line) => lines.push(line),
    sdk: {
      engines: { fake: () => adapter },
      bind,
      watchMs: 10,
      flushMs: 1,
      killGraceMs: 500,
      ...(opts.limit !== undefined ? { eventsLimit: opts.limit } : {}),
      ...(opts.timers !== undefined ? { timers: opts.timers } : {}),
      onSignal: (_signal, listener) => {
        signals.push(listener);
        return () => {};
      },
    },
  });
  const feedText = () => {
    try {
      return readFileSync(join(dir, FEED_FILE), "utf8");
    } catch {
      return "";
    }
  };
  return {
    lines,
    adapter,
    done,
    connect(hello = encodeSdkHello({})) {
      const pair = memoryPair();
      accept(pair.holder);
      const client = new SdkClient(pair.client);
      client.write(hello);
      return client;
    },
    signal: () => {
      for (const listener of signals) listener();
    },
    feed: () => {
      const read = decodeEvents(feedText());
      return read.events;
    },
    feedText,
    tail: () => {
      try {
        return readFileSync(join(dir, "tail.txt"), "utf8");
      } catch {
        return "";
      }
    },
  };
};

const ofType = <K extends SessionEvent["type"]>(events: SessionEvent[], type: K) =>
  events.filter((e): e is Extract<SessionEvent, { type: K }> => e.type === type);

describe("the sdk holder in this process (TASK-FHXB)", () => {
  test("fhxb_sdk_secret_split_across_deltas_never_reaches_a_sink", async () => {
    const before = `${"word ".repeat(300)}${HALF_A}`;
    const after = `${HALF_B} ${"tail ".repeat(300)}`;
    const world = start({
      turns: [
        {
          steps: [
            { kind: "wait", ms: 100 },
            { kind: "delta", text: before },
            { kind: "delta", text: after },
            { kind: "message", text: before + after },
            {
              kind: "tool",
              name: `Bash ${SECRET}`,
              summary: `ran with ${SECRET}`,
              output: `out ${SECRET} more`,
            },
            { kind: "error", message: `failed: ${SECRET}` },
            { kind: "kodel" },
          ],
        },
      ],
    });
    await eventually(() => world.lines.includes("ready"));
    const client = world.connect(encodeSdkHello({ native: true }));
    await eventually(() => world.feed().some((e) => e.type === "turn.completed"));
    const deltas = ofType(client.events, "message.delta");
    // some of the text went out before the end of the stream, and all of it in the end
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((d) => d.text).join("")).toBe(
      `${"word ".repeat(300)}[REDACTED:github-token] ${"tail ".repeat(300)}`,
    );
    const completed = ofType(world.feed(), "message.completed")[0];
    expect(completed?.text).toContain("[REDACTED:github-token]");
    await eventually(() => world.tail().includes("[REDACTED:github-token]"));
    for (const [sink, text] of [
      ["feed", world.feedText()],
      ["tail", world.tail()],
      ["socket", client.raw],
    ] as const) {
      expect(text.includes(SECRET), sink).toBe(false);
      expect(text.includes(HALF_A), sink).toBe(false);
      expect(text.includes(HALF_B), sink).toBe(false);
    }
    world.signal();
    expect(await world.done).toBe(0);
  });

  test("fhxb_sdk_secret_split_across_deltas_never_reaches_a_sink: at 32 KiB and past 64 KiB", async () => {
    // a secret across the 32 KiB cut of a completed text: redacted whole, then cut (the redacted text fits)
    const long = `${"a ".repeat(16_370)}${SECRET} end`;
    expect(Buffer.byteLength(long)).toBeGreaterThan(32 * 1024);
    // a stream with an open private key header and no whitespace: it is held, and past 64 KiB nothing more goes
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${"K".repeat(70_000)}`;
    const world = start({
      turns: [
        {
          steps: [
            { kind: "wait", ms: 100 },
            { kind: "message", text: long },
            { kind: "delta", text: `${"intro ".repeat(400)}${key}` },
            { kind: "delta", text: "\n-----END RSA PRIVATE KEY----- after" },
            { kind: "message", text: `${key}\n-----END RSA PRIVATE KEY----- after` },
            { kind: "kodel" },
          ],
        },
      ],
    });
    await eventually(() => world.lines.includes("ready"));
    const client = world.connect();
    await eventually(() => world.feed().some((e) => e.type === "turn.completed"));
    const [first, second] = ofType(world.feed(), "message.completed");
    expect(first?.text).toContain("[REDACTED:github-token]");
    expect(first?.text.includes("ghp_")).toBe(false);
    expect(Buffer.byteLength(first?.text ?? "")).toBeLessThanOrEqual(32 * 1024);
    expect(second?.text).toBe("[REDACTED:private-key] after");
    // the stream stopped: no delta carries the key's body
    const deltas = ofType(client.events, "message.delta").filter((d) => d.turn === 1);
    expect(deltas.some((d) => d.text.includes("KKKK"))).toBe(false);
    expect(client.raw.includes("KKKKKKKK")).toBe(false);
    expect(world.feedText().includes("KKKKKKKK")).toBe(false);
    world.signal();
    await world.done;
  });

  test("fhxb_capabilities_are_complete_and_native_channel_is_redacted", async () => {
    const world = start({
      capabilities: { usageLimits: true },
      turns: [
        {
          steps: [
            { kind: "wait", ms: 100 },
            { kind: "native", event: { whole: true, kind: "item", text: `key ${SECRET}` } },
            // a secret split between two raw events of a partial kind: neither goes out
            { kind: "native", event: { whole: false, kind: "delta", text: HALF_A } },
            { kind: "native", event: { whole: false, kind: "delta", text: HALF_B } },
            // an event of a kind the adapter does not know: not released
            { kind: "native", event: { kind: "from-a-newer-engine", text: "x" } },
            // too long
            { kind: "native", event: { whole: true, kind: "big", text: "b ".repeat(20_000) } },
            { kind: "kodel" },
          ],
        },
      ],
    });
    await eventually(() => world.lines.includes("ready"));
    const native = world.connect(encodeSdkHello({ native: true }));
    const plain = world.connect(encodeSdkHello({}));
    await eventually(() => world.feed().some((e) => e.type === "turn.completed"));
    await eventually(() => native.events.some((e) => e.type === "turn.completed"));
    // ten keys, in the welcome and in session.started
    expect(Object.keys(native.welcome?.capabilities ?? {}).sort()).toEqual(
      [...SDK_CAPABILITY_KEYS].sort(),
    );
    const started = ofType(world.feed(), "session.started")[0];
    expect(Object.keys(started?.capabilities ?? {}).sort()).toEqual(
      [...SDK_CAPABILITY_KEYS].sort(),
    );
    expect(started?.capabilities).toMatchObject({
      interrupt: true,
      usageLimits: true,
      steer: false,
    });
    // only the whole one, redacted, and only to the client that asked
    const released = ofType(native.events, "native");
    expect(released.map((e) => e.event)).toEqual([
      { whole: true, kind: "item", text: "key [REDACTED:github-token]" },
    ]);
    expect(ofType(plain.events, "native")).toEqual([]);
    for (const text of [native.raw, plain.raw, world.feedText()]) {
      expect(text.includes(HALF_A)).toBe(false);
      expect(text.includes(HALF_B)).toBe(false);
    }
    // never in the feed
    expect(world.feedText().includes('"type":"native"')).toBe(false);
    world.signal();
    await world.done;
  });

  test("fhxb_sdk_person_message_in_a_running_turn", async () => {
    // The engine takes a message into the turn that runs: one message.person, of that turn, redacted.
    const taking = start({
      capabilities: { steer: true },
      steer: "take",
      turns: [{ steps: [{ kind: "hang" }] }],
    });
    await eventually(() => taking.feed().some((e) => e.type === "turn.started"));
    const client = taking.connect();
    await eventually(() => client.welcome !== undefined);
    client.write(encodeSend({ text: `look at ${SECRET}` }));
    await eventually(() => ofType(taking.feed(), "message.person").length === 1);
    expect(ofType(taking.feed(), "message.person")).toEqual([
      expect.objectContaining({ turn: 1, text: "look at [REDACTED:github-token]" }),
    ]);
    expect(taking.adapter.calls.filter((c) => c.kind === "steer")).toEqual([
      { kind: "steer", text: `look at ${SECRET}`, taken: true },
    ]);
    // no turn of its own, and nothing given to the engine twice
    expect(ofType(taking.feed(), "turn.started")).toHaveLength(1);
    expect(taking.adapter.calls.filter((c) => c.kind === "send")).toHaveLength(1);
    expect(taking.feedText().includes(SECRET)).toBe(false);
    taking.signal();
    await taking.done;
  });

  test("fhxb_sdk_person_message_the_engine_did_not_take", async () => {
    // The engine refuses it: the message waits for the turn's end and is written once, with the turn it begins.
    const refusing = start({
      capabilities: { steer: true },
      steer: "refuse",
      turns: [{ steps: [{ kind: "hang" }] }],
    });
    await eventually(() => refusing.feed().some((e) => e.type === "turn.started"));
    const other = refusing.connect();
    await eventually(() => other.welcome !== undefined);
    other.write(encodeSend({ text: "later" }));
    await eventually(() => refusing.adapter.calls.some((c) => c.kind === "steer"));
    expect(ofType(refusing.feed(), "message.person")).toHaveLength(0);
    other.write(encodeInterrupt());
    await eventually(() => ofType(refusing.feed(), "turn.started").length === 2);
    await eventually(() => ofType(refusing.feed(), "message.person").length === 1);
    expect(ofType(refusing.feed(), "message.person")).toEqual([
      expect.objectContaining({ turn: 2, text: "later" }),
    ]);
    refusing.signal();
    await refusing.done;
  });

  test("v13_the_hosts_turn_is_taken_only_by_an_idle_session_and_is_not_a_persons", async () => {
    const world = start({ turns: [{ steps: [{ kind: "hang" }] }, { steps: [{ kind: "kodel" }] }] });
    await eventually(() => world.feed().some((e) => e.type === "turn.started"));
    const client = world.connect();
    await eventually(() => client.welcome !== undefined);
    // A turn runs: the host's turn is refused, not queued, and the engine is given nothing.
    client.write(encodeSend({ text: "step b", host: true }));
    await eventually(() => client.sent.length === 1);
    expect(client.sent).toEqual([{ bytes: 0 }]);
    client.write(encodeInterrupt());
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    expect(ofType(world.feed(), "turn.started")).toHaveLength(1);
    // Idle: the host's turn begins as kodel's own turn, with no message of a person in the feed.
    client.write(encodeSend({ text: "step b", host: true }));
    await eventually(() => client.sent.length === 2);
    expect(client.sent[1]?.bytes).toBeGreaterThan(0);
    await eventually(() => ofType(world.feed(), "turn.started").length === 2);
    expect(ofType(world.feed(), "turn.started")[1]).toMatchObject({ turn: 2, origin: "wake" });
    expect(ofType(world.feed(), "message.person")).toHaveLength(0);
    expect(world.adapter.calls.filter((c) => c.kind === "send").map((c) => c.text)).toEqual([
      "go",
      "step b",
    ]);
    world.signal();
    await world.done;
  });

  test("fhxb_sdk_socket_frames", async () => {
    const world = start({
      turns: [{ steps: [{ kind: "hang" }] }],
      rest: { steps: [{ kind: "kodel" }, { kind: "message", text: "second" }] },
      echo: true,
    });
    await eventually(() => world.lines.includes("ready"));
    await eventually(() => world.feed().some((e) => e.type === "turn.started"));
    const client = world.connect();
    await eventually(() => client.welcome !== undefined);
    // a message during a turn: taken (SENT) and queued, not given to the engine yet (steer false)
    client.write(encodeSend({ text: `later please ${SECRET}` }));
    await eventually(() => client.sent.length === 1);
    expect(client.sent[0]).toEqual({ bytes: Buffer.byteLength(`later please ${SECRET}`) });
    expect(world.adapter.calls.filter((c) => c.kind === "send").length).toBe(1);
    // the interrupt ends the turn; the queued message is the next turn's, a person's
    client.write(encodeInterrupt());
    await eventually(() => ofType(world.feed(), "turn.started").length === 2);
    const turns = ofType(world.feed(), "turn.completed");
    expect(turns[0]).toMatchObject({ turn: 1, status: "interrupted" });
    expect(ofType(world.feed(), "turn.started").map((t) => t.origin)).toEqual(["start", "person"]);
    expect(
      world.adapter.calls.filter((c) => c.kind === "send").map((c) => (c as { text: string }).text),
    ).toEqual(["go", `later please ${SECRET}`]);
    // the person's message is in the feed, with its turn, redacted like every other text; the prompt is not
    const said = ofType(world.feed(), "message.person");
    expect(said).toEqual([
      expect.objectContaining({ turn: 2, text: "later please [REDACTED:github-token]" }),
    ]);
    expect(world.feedText().includes(SECRET)).toBe(false);
    await eventually(() => ofType(world.feed(), "turn.completed").length === 2);
    // an interrupt with no turn running does nothing
    client.write(encodeInterrupt());
    // a terminal's hello is refused with the contract's text
    const terminal = world.connect(encodeHello({ cols: 80, rows: 24 }));
    await eventually(() => terminal.bye !== undefined);
    expect(terminal.bye).toEqual(SDK_TERMINAL_HELLO_BYE);
    // a frame only the holder may send ends that client only
    const rude = world.connect();
    await eventually(() => rude.welcome !== undefined);
    rude.write(encodeEventFrame({ v: 2, id: EID, seq: 1, ts: 1, type: "error", message: "x" }));
    await eventually(() => rude.bye !== undefined);
    expect(rude.bye?.reason).toBe("protocol");
    expect(world.adapter.calls.filter((c) => c.kind === "interrupt").length).toBe(1);
    // a late reader gets the feed after `from` first
    const late = world.connect(encodeSdkHello({ from: 3 }));
    await eventually(() => late.events.length > 0);
    expect(late.events[0]?.seq).toBeGreaterThan(3);
    world.signal();
    await world.done;
    expect(client.bye?.reason).toBe("killed");
  });

  test("fhxb_sdk_socket_frames: a terminal holder refuses an sdk hello", () => {
    const server = new AttachServer({ timers: new ManualTimers() });
    server.setChild(new FakeChild());
    const pair = memoryPair();
    server.accept(pair.holder);
    const frames: Frame[] = [];
    const decoder = createFrameDecoder();
    pair.client.onData((b) => frames.push(...decoder.push(b).frames));
    pair.client.write(encodeSdkHello({ native: true }));
    const bye = frames.find((f) => f.type === FRAME.BYE);
    expect(bye && parseBye(bye.payload)?.reason).toBe("protocol");
    expect(frames.some((f) => f.type === FRAME.WELCOME)).toBe(false);
  });

  test("fhxb_sdk_socket_frames: the server alone", () => {
    const timers = new ManualTimers();
    let interrupts = 0;
    const server = new SdkServer({
      timers,
      maxClients: 1,
      welcome: () => ({ seq: 7, capabilities: new FakeEngineAdapter().capabilities }),
      replay: () => [],
      send: (text) => text.length,
      interrupt: () => {
        interrupts++;
      },
    });
    const one = memoryPair();
    server.accept(one.holder);
    const frames: Frame[] = [];
    const decoder = createFrameDecoder();
    one.client.onData((b) => frames.push(...decoder.push(b).frames));
    // nothing said in time: dropped
    timers.advance(5_000);
    expect(frames.map((f) => f.type)).toEqual([FRAME.BYE]);
    // a client past the limit is refused
    const a = memoryPair();
    server.accept(a.holder);
    a.client.write(encodeSdkHello({}));
    const b = memoryPair();
    const bFrames: Frame[] = [];
    const bDecoder = createFrameDecoder();
    b.client.onData((bytes) => bFrames.push(...bDecoder.push(bytes).frames));
    server.accept(b.holder);
    expect(bFrames.map((f) => parseBye(f.payload)?.reason)).toEqual(["full"]);
    a.client.write(encodeInterrupt());
    expect(interrupts).toBe(1);
    // an unknown frame type ends the client
    const aFrames: Frame[] = [];
    const aDecoder = createFrameDecoder();
    a.client.onData((bytes) => aFrames.push(...aDecoder.push(bytes).frames));
    a.client.write(encodeFrame(FRAME.RESIZE, new TextEncoder().encode('{"cols":1,"rows":1}')));
    expect(aFrames.some((f) => f.type === FRAME.BYE)).toBe(true);
  });

  test("fhxb_events_log_cap_and_cursor", async () => {
    const turn = {
      steps: [
        { kind: "kodel" as const },
        ...Array.from({ length: 6 }, (_, i) => ({
          kind: "message" as const,
          text: `${"x".repeat(250)} ${i}`,
        })),
      ],
    };
    const world = start({ rest: turn }, { limit: 4_096 });
    await eventually(() => world.lines.includes("ready"));
    const follower = new FeedFollower(join(dir, FEED_FILE));
    const seen: SessionEvent[] = [];
    const client = world.connect();
    for (let i = 0; i < 12; i++) {
      await eventually(() => ofType(world.feed(), "turn.completed").some((t) => t.turn === i + 1));
      seen.push(...follower.read());
      client.write(encodeSend({ text: `turn ${i + 2}` }));
    }
    await eventually(() => ofType(world.feed(), "turn.completed").some((t) => t.turn === 13));
    seen.push(...follower.read());
    follower.close();
    const feed = world.feed();
    // the file was cut: a log.truncated comes first, the seq goes on growing, the file stays within the limit
    expect(feed[0]?.type).toBe("log.truncated");
    expect(Buffer.byteLength(world.feedText())).toBeLessThanOrEqual(4_096 + 1_024);
    // the marker takes the next seq at the cut; the lines it kept are older, the ones after it newer
    const seqs = feed.slice(1).map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(new Set([...seqs, feed[0]?.seq]).size).toBe(feed.length);
    expect(feed[0]?.seq).toBeGreaterThan(seqs[0] ?? 0);
    // the file was replaced whole: never a temporary file left, never a broken line
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(decodeEvents(world.feedText())).toMatchObject({ ok: true, skipped: 0, torn: false });
    // the reader that held the old file lost no line and got none twice (nor a cut it did not suffer)
    const followed = seen.map((e) => e.seq);
    expect(new Set(followed).size).toBe(followed.length);
    expect([...followed].sort((a, b) => a - b)).toEqual(followed);
    expect(seen.some((e) => e.type === "log.truncated")).toBe(false);
    const lastTurn = ofType(seen, "turn.completed").map((t) => t.turn);
    expect(lastTurn).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    // the cut is shown to live readers and in the tail
    expect(client.events.some((e) => e.type === "log.truncated")).toBe(true);
    await eventually(() => world.tail().includes("earlier events were dropped"));
    world.signal();
    await world.done;
  });

  test("fhxb_events_log_cap_and_cursor: a reader of a replaced file", () => {
    const path = join(dir, FEED_FILE);
    const line = (seq: number) =>
      eventLine({ v: 2, id: EID, seq, ts: 1, type: "error", message: `m${seq}` });
    writeFileSync(path, line(1) + line(2));
    const follower = new FeedFollower(path);
    expect(follower.read().map((e) => e.seq)).toEqual([1, 2]);
    // more lines, a torn one at the end
    appendFileSync(path, line(3) + line(4).slice(0, 10));
    expect(follower.read().map((e) => e.seq)).toEqual([3]);
    appendFileSync(path, line(4).slice(10));
    // the cap: a new file with the marker and the last lines, put in place by one rename; then a new line
    appendFileSync(path, line(5));
    writeFileSync(
      `${path}.tmp`,
      eventLine({ v: 2, id: EID, seq: 6, ts: 1, type: "log.truncated", dropped: 3 }) +
        line(4) +
        line(5),
    );
    renameSync(`${path}.tmp`, path);
    appendFileSync(path, line(7));
    expect(follower.read().map((e) => e.seq)).toEqual([4, 5, 7]);
    appendFileSync(
      path,
      `${JSON.stringify({ v: 3, seq: 8, ts: 1, type: "error", message: "x" })}\n`,
    );
    expect(follower.read()).toEqual([]);
    expect(follower.newer).toContain("upgrade kodel");
    follower.close();
    expect(existsSync(path)).toBe(true);
  });

  test("fhxb_unknown_engine_event_is_skipped_not_fatal: in this process", async () => {
    const world = start({
      turns: [
        {
          steps: [
            { kind: "unknown", why: "type thread/teleported" },
            { kind: "unknown", why: "type thread/teleported" },
            { kind: "kodel" },
            { kind: "message", text: "still here" },
          ],
        },
      ],
    });
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    const lines = ofType(world.feed(), "error").filter((e) => e.message.startsWith("cannot show"));
    expect(lines.map((e) => e.message)).toEqual([
      "cannot show an event of fake: type thread/teleported",
    ]);
    expect(ofType(world.feed(), "message.completed").at(-1)?.text).toBe("still here");
    expect((readStatus(dir) as { state: string }).state).toBe("running");
    world.signal();
    await world.done;
  });

  const enginePid = (): number => {
    const status = readStatus(dir);
    if (typeof status === "string" || !status.child) throw new Error("no child");
    return status.child.pid;
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** What `kodel agent stop` does: the stop record, then the engine's group is signalled. */
  const stopLikeAPerson = (): void => {
    writeFileSync(join(dir, "stop.json"), JSON.stringify({ v: 2, by: "stop", at: 1, epoch: 1 }));
    process.kill(-enginePid(), "SIGTERM");
  };

  test("fhxb_sdk_session_survives_turns_and_ends_on_stop: in this process", async () => {
    // no echo: what the engine says is its own to show; what drives it must not reach a file by itself
    const world = start(
      {},
      {
        prompt: "PROMPT-TEXT-1234",
        env: { MY_VALUE: "ENV-VALUE-5678" },
        sdk: {
          wake: {
            argv: [process.execPath, "-e", "setTimeout(() => {}, 600000)", "WAKE-ARGV-9999"],
            env: { WATCH: "WAKE-ENV-4321" },
          },
        },
      },
    );
    await eventually(() => world.lines.includes("ready"));
    const client = world.connect();
    for (const [n, text] of [
      [1, ""],
      [2, "second"],
      [3, "third"],
    ] as const) {
      if (text !== "") client.write(encodeSend({ text }));
      await eventually(() => ofType(world.feed(), "turn.completed").length === n);
      expect((readStatus(dir) as { state: string }).state).toBe("running");
    }
    expect(world.adapter.calls.filter((c) => c.kind === "send").length).toBe(3);
    stopLikeAPerson();
    expect(await world.done).toBe(0);
    expect(readStatus(dir)).toMatchObject({ state: "killed", reason: "stopped" });
    expect("sock" in (readStatus(dir) as object)).toBe(false);
    const files = readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
    for (const secret of [
      "PROMPT-TEXT-1234",
      "ENV-VALUE-5678",
      "WAKE-ARGV-9999",
      "WAKE-ENV-4321",
    ]) {
      expect(files.includes(secret), secret).toBe(false);
    }
    expect(world.tail()).toContain("[turn 3] ok");
    expect(client.bye?.reason).toBe("killed");
  });

  test("model_a_person_sets_reaches_the_engine_and_the_feed", async () => {
    const world = start({
      capabilities: { setModel: true },
      models: [
        { id: "sonnet", label: "Sonnet", description: "Efficient" },
        { id: "opus", label: "Opus" },
      ],
    });
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    const started = ofType(world.feed(), "session.started")[0];
    expect(started?.models).toEqual([
      { id: "sonnet", label: "Sonnet", description: "Efficient" },
      { id: "opus", label: "Opus" },
    ]);
    const client = world.connect();
    client.write(encodeSetModel("opus"));
    await eventually(() => ofType(world.feed(), "session.model").length === 1);
    expect(ofType(world.feed(), "session.model")[0]?.model).toBe("opus");
    expect(world.adapter.calls.filter((c) => c.kind === "model")).toEqual([
      { kind: "model", model: "opus" },
    ]);
    world.signal();
    await world.done;
  });

  test("mgro_effort_a_person_sets_reaches_the_engine_and_the_feed_and_the_models_keep_theirs", async () => {
    const world = start({
      capabilities: { setEffort: true },
      models: [{ id: "opus", label: "Opus", efforts: ["low", "high"], default: true }],
    });
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    expect(ofType(world.feed(), "session.started")[0]?.models).toEqual([
      { id: "opus", label: "Opus", efforts: ["low", "high"], default: true },
    ]);
    const client = world.connect();
    client.write(encodeSetEffort("high"));
    await eventually(() => ofType(world.feed(), "session.effort").length === 1);
    expect(ofType(world.feed(), "session.effort")[0]?.effort).toBe("high");
    expect(world.adapter.calls.filter((c) => c.kind === "effort")).toEqual([
      { kind: "effort", effort: "high" },
    ]);
    world.signal();
    await world.done;
  });

  test("mgro_effort_is_not_set_on_an_engine_that_does_not_declare_it", async () => {
    const world = start({});
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    const client = world.connect();
    client.write(encodeSetEffort("high"));
    client.write(encodeSend({ text: "after" }));
    await eventually(() => ofType(world.feed(), "turn.completed").length === 2);
    expect(ofType(world.feed(), "session.effort")).toEqual([]);
    expect(world.adapter.calls.some((c) => c.kind === "effort")).toBe(false);
    world.signal();
    await world.done;
  });

  test("model_is_not_set_on_an_engine_that_does_not_declare_it", async () => {
    const world = start({});
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    const client = world.connect();
    client.write(encodeSetModel("opus"));
    client.write(encodeSend({ text: "after" }));
    await eventually(() => ofType(world.feed(), "turn.completed").length === 2);
    expect(ofType(world.feed(), "session.model")).toEqual([]);
    expect(world.adapter.calls.some((c) => c.kind === "model")).toBe(false);
    world.signal();
    await world.done;
  });

  test("idle_session_ends_itself_after_its_idle_time_and_a_turn_puts_it_off", async () => {
    const timers = new ManualTimers();
    const world = start(
      {},
      { timers, sdk: { idle_stop_ms: 60_000 }, input: { timeoutMs: 3_600_000 } },
    );
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    // a message before the time: a turn, and the time counts again from its end
    timers.advance(59_000);
    const client = world.connect();
    client.write(encodeSend({ text: "more" }));
    await eventually(() => ofType(world.feed(), "turn.completed").length === 2);
    timers.advance(59_000);
    expect((readStatus(dir) as { state: string }).state).toBe("running");
    timers.advance(1_000);
    expect(await world.done).toBe(0);
    // ended by its holder: exited with 0, and no stop record (nobody asked for a stop)
    expect(readStatus(dir)).toMatchObject({ state: "exited", exitCode: 0 });
    expect(existsSync(join(dir, "stop.json"))).toBe(false);
  });

  test("background_work_keeps_the_session_and_the_engines_own_turn_is_a_turn", async () => {
    // claude: the turn ends while a background subagent works; when it ends, claude begins a turn by itself.
    const timers = new ManualTimers();
    const world = start(
      {
        turns: [
          {
            steps: [
              { kind: "event", event: { type: "turn.begun" } },
              {
                kind: "event",
                event: {
                  type: "task.started",
                  task: "t1",
                  kind: "local_agent",
                  description: "critic",
                },
              },
              { kind: "message", text: "The critic works; I wait for it." },
              { kind: "event", event: { type: "turn.completed", status: "ok" } },
              { kind: "wait", ms: 30 },
              { kind: "event", event: { type: "task.completed", task: "t1", status: "completed" } },
              { kind: "event", event: { type: "turn.begun" } },
              { kind: "message", text: "The critic is done." },
            ],
          },
        ],
      },
      { timers, sdk: { idle_stop_ms: 60_000 }, input: { timeoutMs: 3_600_000 } },
    );
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    // Idle by its turns, but the background work holds it: its idle time does not end it.
    expect(idleSinceOf(world.feed())).toBeUndefined();
    timers.advance(61_000);
    expect((readStatus(dir) as { state: string }).state).toBe("running");
    // The holder writes its feed on its timers: they go on while the engine works.
    await eventually(() => {
      timers.advance(10);
      return ofType(world.feed(), "turn.completed").length === 2;
    });
    const feed = world.feed();
    expect(ofType(feed, "turn.started").map((e) => [e.turn, e.origin])).toEqual([
      [1, "start"],
      [2, "engine"],
    ]);
    expect(ofType(feed, "turn.completed").map((e) => e.turn)).toEqual([1, 2]);
    expect(ofType(feed, "message.completed").at(-1)).toMatchObject({
      turn: 2,
      text: "The critic is done.",
    });
    expect(ofType(feed, "task.completed")).toMatchObject([{ task: "t1", status: "completed" }]);
    expect(idleSinceOf(feed)).toBe(ofType(feed, "turn.completed")[1]?.ts);
    world.signal();
    await world.done;
  });

  test("fhxb_sdk_permission_request_is_refused_not_awaited: in this process", async () => {
    const at = Date.now();
    const world = start({
      turns: [
        {
          steps: [
            { kind: "permission", name: "Bash", detail: "kodel gate approve" },
            { kind: "kodel" },
          ],
        },
      ],
    });
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(ofType(world.feed(), "permission.denied")[0]).toMatchObject({
      turn: 1,
      name: "Bash",
      by: "holder",
      detail: "kodel gate approve",
    });
    expect(ofType(world.feed(), "turn.completed")[0]?.status).toBe("ok");
    world.signal();
    await world.done;
  });

  test("fhxb_sdk_stopped_session_resumes_the_same_conversation: in this process", async () => {
    const world = start({}, { sdk: { resume: "conv-0001" } });
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    expect(world.adapter.calls[0]).toEqual({
      kind: "start",
      resume: "conv-0001",
      permissions: "dontAsk",
    });
    expect(ofType(world.feed(), "session.started")[0]?.nativeId).toBe("conv-0001");
    world.signal();
    await world.done;
  });

  test("fhxb_engine_does_not_outlive_its_holder_unseen: in this process", async () => {
    // the engine leaves a process in its group and ends: the holder ends the group with it
    const pidFile = join(base, "grandchild.pid");
    const world = start(
      {
        turns: [
          {
            steps: [
              { kind: "wait", ms: 200 },
              { kind: "exit", code: 3 },
            ],
          },
        ],
      },
      { input: { argv: ["sh", "-c", `sleep 600 & echo $! > ${pidFile}; wait`] } },
    );
    expect(await world.done).toBe(0);
    expect(readStatus(dir)).toMatchObject({ state: "exited", exitCode: 3 });
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    await eventually(() => !alive(grandchild), 3_000);
    // a turn that was open when the engine went ends in an error
    expect(ofType(world.feed(), "turn.completed").at(-1)?.status).toBe("error");

    // the holder told to end (a signal): the engine's group is ended, and the record names the signal
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    const second = start(
      { turns: [{ steps: [{ kind: "hang" }] }] },
      {
        input: { argv: ["sh", "-c", `sleep 600 & echo $! > ${pidFile}; wait`] },
      },
    );
    await eventually(() => second.lines.includes("ready") && existsSync(pidFile));
    await eventually(() => readFileSync(pidFile, "utf8").trim() !== String(grandchild));
    const other = Number(readFileSync(pidFile, "utf8").trim());
    const engine = enginePid();
    second.signal();
    expect(await second.done).toBe(0);
    expect(readStatus(dir)).toMatchObject({ state: "killed", signal: "SIGTERM" });
    await eventually(() => !alive(other) && !alive(engine), 3_000);
  });

  /** A watcher program: the first look prints `first` after a second, every later one waits (as at a gate). */
  const watcherScript = (first: object): string[] => {
    const seen = join(base, "watch.seen");
    const script = join(base, "watch.js");
    writeFileSync(
      script,
      `const fs = require("node:fs");
if (!fs.existsSync(${JSON.stringify(seen)})) {
  fs.writeFileSync(${JSON.stringify(seen)}, "1");
  const line = ${JSON.stringify(first)};
  setTimeout(() => { if (line.last_decision) line.last_decision.at = Date.now(); console.log(JSON.stringify(line)); }, 1000);
} else setTimeout(() => {}, 600000);`,
    );
    return [process.execPath, script];
  };
  const RUN = "r_000000000_0000";

  test("fhxb_holder_tells_the_agent_once_per_decision: through the holder", async () => {
    const world = start(
      {},
      {
        sdk: {
          wake: {
            argv: watcherScript({
              run: RUN,
              outcome: "decided",
              run_over: false,
              last_decision: { seq: 41, at: 0, what: 'approved at "plan"' },
            }),
            env: { PATH: process.env.PATH ?? "" },
          },
        },
      },
    );
    await eventually(() => ofType(world.feed(), "turn.completed").length === 2);
    await new Promise((r) => setTimeout(r, 300));
    const sends = world.adapter.calls.flatMap((c) => (c.kind === "send" ? [c.text] : []));
    expect(sends).toEqual([
      "go",
      `Kodel run ${RUN}: approved at "plan". Call pipeline_next_step with run_id ${RUN} and go on from its answer; never call pipeline_start.`,
    ]);
    expect(ofType(world.feed(), "turn.started").map((t) => t.origin)).toEqual(["start", "wake"]);
    world.signal();
    await world.done;
  });

  test("fhxb_idle_holder_turn_or_watcher_failure_ends_the_session: through the holder", async () => {
    // the turn the watcher's message began ends without a call of kodel: the session ends, nobody would wake it
    const world = start(
      {
        turns: [{ steps: [{ kind: "kodel" }] }],
        rest: { steps: [{ kind: "message", text: "idle" }] },
      },
      {
        sdk: {
          wake: {
            argv: watcherScript({
              run: RUN,
              outcome: "decided",
              run_over: false,
              last_decision: { seq: 41, at: 0, what: 'rejected at "plan"' },
            }),
            env: { PATH: process.env.PATH ?? "" },
          },
        },
      },
    );
    expect(await world.done).toBe(0);
    expect(readStatus(dir)).toMatchObject({ state: "exited", exitCode: 1 });
    expect(ofType(world.feed(), "error").map((e) => e.message)).toEqual([
      "the turn ended without a call of kodel; the agent is not left waiting",
    ]);

    // the run is over: the session ends with 0
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(base, "watch.seen"), { force: true });
    mkdirSync(dir, { mode: 0o700 });
    const over = start(
      {},
      {
        sdk: {
          wake: {
            argv: watcherScript({ run: RUN, outcome: "not_waiting", run_over: true }),
            env: { PATH: process.env.PATH ?? "" },
          },
        },
      },
    );
    expect(await over.done).toBe(0);
    expect(readStatus(dir)).toMatchObject({ state: "exited", exitCode: 0 });
  });

  /** A watcher that never answers: the run waits at its gate for the whole test. */
  const quietWatcher = () => ({
    argv: [process.execPath, "-e", "setTimeout(() => {}, 600000)"],
    env: { PATH: process.env.PATH ?? "" },
  });
  const QUESTION = "Why round in applyDiscount?";
  const WRAPPED = `Kodel run ${RUN}: this is the person's question at the gate "review". ${QUESTION}`;

  test("t_gate_question_a_live_agent_answers_and_stays_at_the_gate", async () => {
    // The agent reached the gate (its first turn called kodel); the question is a person's turn, answered in words.
    const world = start(
      {
        turns: [
          { steps: [{ kind: "kodel" }] },
          { steps: [{ kind: "message", text: "To keep the total in cents." }] },
        ],
      },
      { sdk: { wake: quietWatcher() } },
    );
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    const client = world.connect();
    await eventually(() => client.welcome !== undefined);
    client.write(encodeSend({ text: WRAPPED, shown: QUESTION }));
    await eventually(() => ofType(world.feed(), "turn.completed").length === 2);
    await new Promise((r) => setTimeout(r, 200));
    // The engine got the question with its rules; the feed shows the person's words and the answer.
    expect(world.adapter.calls.flatMap((c) => (c.kind === "send" ? [c.text] : []))).toEqual([
      "go",
      WRAPPED,
    ]);
    expect(ofType(world.feed(), "message.person").map((m) => m.text)).toEqual([QUESTION]);
    expect(ofType(world.feed(), "turn.started").map((t) => t.origin)).toEqual(["start", "person"]);
    expect(world.feedText()).toContain("To keep the total in cents.");
    // A turn without a call of kodel did not end the session: the agent still waits at the gate.
    expect(readStatus(dir)).toMatchObject({ state: "running" });
    expect(ofType(world.feed(), "error")).toHaveLength(0);
    // And it can be asked again.
    client.write(encodeSend({ text: WRAPPED, shown: "And the tests?" }));
    await eventually(() => ofType(world.feed(), "turn.completed").length === 3);
    expect(ofType(world.feed(), "message.person").map((m) => m.text)).toEqual([
      QUESTION,
      "And the tests?",
    ]);
    expect(readStatus(dir)).toMatchObject({ state: "running" });
    world.signal();
    await world.done;
  });

  test("t_gate_question_a_session_continued_for_a_question_answers_and_stays", async () => {
    // The session had ended at the gate (a run the host drives): its conversation is continued with the question as
    // a person's first turn; it answers, calls no kodel tool, and is not ended for it.
    const world = start(
      { turns: [{ steps: [{ kind: "message", text: "To keep the total in cents." }] }] },
      {
        prompt: WRAPPED,
        sdk: { person_first: true, personText: QUESTION, resume: EID, wake: quietWatcher() },
      },
    );
    await eventually(() => ofType(world.feed(), "turn.completed").length === 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(world.adapter.calls[0]).toMatchObject({ kind: "start", resume: EID });
    expect(ofType(world.feed(), "message.person").map((m) => m.text)).toEqual([QUESTION]);
    expect(ofType(world.feed(), "turn.started").map((t) => t.origin)).toEqual(["person"]);
    expect(readStatus(dir)).toMatchObject({ state: "running" });
    world.signal();
    await world.done;
  });

  test("fhxb_observed_conversation_id_is_written_once_by_the_holder: in this process", async () => {
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ v: 2, engine: "codex" }));
    const world = start(
      { observed: true, nativeId: "thread-0001", readyMs: 300 },
      { sdk: { engine: "fake" } },
    );
    await eventually(() => world.lines.includes("ready"));
    const read = () => JSON.parse(readFileSync(join(dir, "agent.json"), "utf8")) as object;
    expect(read()).toEqual({ v: 2, engine: "codex" });
    await eventually(() => "session" in read());
    expect(read()).toEqual({ v: 2, engine: "codex", session: "thread-0001", source: "observed" });
    expect(ofType(world.feed(), "session.started")[0]?.nativeId).toBe("thread-0001");
    world.signal();
    await world.done;
  });
});
