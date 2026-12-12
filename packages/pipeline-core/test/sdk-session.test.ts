/**
 * The core of the structured worker mode (`worker: sdk`, TASK-FHXB): the records of an sdk session, the events of
 * its feed (`events.jsonl`) and their codec, the capabilities, the native channel and the frames of its socket.
 * The holder, the adapter and the engines are tested where they live.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ATTACH_PROTOCOL_VERSION,
  CLIENT_FRAMES,
  capEventsLog,
  createFrameDecoder,
  decodeEvent,
  decodeEvents,
  decodeRecord,
  EVENTS_LOG_LIMIT,
  encodeEvent,
  encodeEventFrame,
  encodeFrame,
  encodeHello,
  encodeInterrupt,
  encodeNative,
  encodeNativeAsk,
  encodeRecord,
  encodeSdkHello,
  encodeSdkWelcome,
  eventLine,
  FEED_EVENT_TYPES,
  FRAME,
  type Frame,
  HOLDER_FRAMES,
  isFeedEvent,
  NATIVE_EVENT_LIMIT,
  parseEventFrame,
  parseHello,
  parseNative,
  parseSdkWelcome,
  type RecordKind,
  redactNativeEvent,
  SDK_CAPABILITY_KEYS,
  SDK_TERMINAL_HELLO_BYE,
  SESSION_EVENT_TYPES,
  SESSION_EVENT_VERSION,
  SESSION_FORMAT_VERSION,
  SESSION_RECORD_CAPABILITIES,
  type SessionEvent,
  sdkCapabilities,
  validateSpec,
} from "../src";

const v1 = join(import.meta.dir, "../../../fixtures/session-formats/v2");
/** The goldens of an sdk session, taken from a real holder with the scripted engine (`scripts/take-session-fixtures.mjs`). */
const sdkDir = v1;
const loadSdk = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(sdkDir, file), "utf8"));
const sdkRecords: [string, RecordKind][] = [
  ["session-sdk.json", "session"],
  ["session-with-parent-sdk.json", "session"],
  ["status-running-sdk.json", "status"],
  ["status-exited-sdk.json", "status"],
  ["status-stopped-sdk.json", "status"],
];
const SECRET = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");

describe("sdk session records and feed (TASK-FHXB)", () => {
  test("fhxb_sdk_record_and_events_round_trip", () => {
    expect(
      readdirSync(sdkDir)
        .filter((f) => f.includes("-sdk"))
        .sort(),
    ).toEqual(["events-sdk.jsonl", ...sdkRecords.map(([file]) => file).sort()]);
    // the agent record an engine that names its conversation leaves: replaced once by the holder
    const observed = JSON.parse(readFileSync(join(v1, "agent-observed.json"), "utf8"));
    expect(observed).toMatchObject({ source: "observed" });
    const readObserved = decodeRecord("agent", observed);
    expect(readObserved.ok).toBe(true);
    if (readObserved.ok) {
      expect(JSON.parse(encodeRecord("agent", readObserved.record))).toEqual(observed);
    }
    for (const [file, kind] of sdkRecords) {
      const raw = loadSdk(file);
      const decoded = decodeRecord(kind, raw);
      expect(decoded.ok, file).toBe(true);
      if (!decoded.ok) continue;
      expect(JSON.parse(encodeRecord(kind, decoded.record as never)), file).toEqual(raw);
      expect(decodeRecord(kind, { ...raw, v: SESSION_FORMAT_VERSION + 1 }), file).toMatchObject({
        ok: false,
        code: "NEWER_FORMAT",
      });
    }
    expect(loadSdk("session-sdk.json")).toMatchObject({ mode: "sdk", spec: { mode: "sdk" } });
    expect("engine" in (loadSdk("session-sdk.json").spec as object)).toBe(false);
    expect(loadSdk("status-running-sdk.json").sock).toBeDefined();
    expect("sock" in loadSdk("status-exited-sdk.json")).toBe(false);
    expect(SESSION_RECORD_CAPABILITIES[2].sdk).toBe(true);
    expect(SESSION_RECORD_CAPABILITIES[2].events).toBe(true);
    expect(SESSION_FORMAT_VERSION).toBe(2);

    // the feed: every line is read and written back byte for byte
    const text = readFileSync(join(sdkDir, "events-sdk.jsonl"), "utf8").replace(/\r\n/g, "\n");
    const read = decodeEvents(text);
    expect(read).toMatchObject({ ok: true, skipped: 0, torn: false });
    if (!read.ok) return;
    expect(read.events.map(eventLine).join("")).toBe(text);
    for (const event of read.events) expect(isFeedEvent(event)).toBe(true);
    // every type the feed holds is in the golden
    expect(new Set(read.events.map((e) => e.type))).toEqual(
      new Set([...FEED_EVENT_TYPES].filter((t) => t !== "log.truncated")),
    );
    // a newer line stops the reading, with what came before it
    const lines = text.split("\n");
    const newer = [lines[0], JSON.stringify({ ...JSON.parse(lines[1] as string), v: 3 }), lines[2]];
    const stopped = decodeEvents(`${newer.join("\n")}\n`);
    expect(stopped).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    if (!stopped.ok) {
      expect(stopped.why).toContain("written by a newer kodel");
      expect(stopped.why).toContain("upgrade kodel");
      expect(stopped.events.length).toBe(1);
    }
  });

  test("fhxb_sdk_record_and_events_round_trip: the codec is tolerant on read, strict on write", () => {
    const started = decodeEvents(
      `${readFileSync(join(sdkDir, "events-sdk.jsonl"), "utf8").split("\n")[0]}\n`,
    );
    if (!started.ok) throw new Error("golden");
    const event = started.events[0] as SessionEvent;
    // an unknown key is dropped, at the top and inside
    const raw = JSON.parse(encodeEvent(event)) as Record<string, unknown>;
    const future = {
      ...raw,
      futureKey: 1,
      capabilities: { ...(raw.capabilities as object), teleport: true },
    };
    const tolerated = decodeEvent(future);
    expect(tolerated).toMatchObject({ ok: true });
    if (tolerated.ok) expect(encodeEvent(tolerated.event)).toBe(encodeEvent(event));
    // an unknown type and a broken line are skipped, not fatal
    const mixed = [
      JSON.stringify({
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 1,
        ts: 1,
        type: "session.status",
        status: "idle",
      }),
      JSON.stringify({
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 2,
        ts: 1,
        type: "turn.teleported",
        turn: 1,
      }),
      "{ not json",
      JSON.stringify({
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 3,
        ts: 1,
        type: "turn.completed",
        turn: "one",
        status: "ok",
      }),
      JSON.stringify({ seq: 4, ts: 1, type: "session.status", status: "idle" }),
      JSON.stringify({
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 5,
        ts: 1,
        type: "error",
        message: "boom",
      }),
    ];
    const read = decodeEvents(`${mixed.join("\n")}\n`);
    expect(read).toMatchObject({ ok: true, skipped: 4, torn: false });
    if (read.ok) expect(read.events.map((e) => e.seq)).toEqual([1, 5]);
    // strict on write: an unknown key or a missing one is refused
    expect(() => encodeEvent({ ...event, extra: 1 } as never)).toThrow();
    expect(() =>
      encodeEvent({
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 1,
        ts: 1,
        type: "message.completed",
        turn: 1,
      } as never),
    ).toThrow();
    expect(() =>
      encodeEvent({ v: 2, seq: 1, ts: 1, type: "error", message: "x" } as never),
    ).toThrow();
    expect(SESSION_EVENT_VERSION).toBe(2);
  });

  test("fhxb_older_session_goldens_are_unchanged", () => {
    // The goldens of the pipes and terminal sessions, and the print worker from before T-47: the sdk mode left
    // every byte of them as it was.
    const pinned: Record<string, string> = {
      "agent-chosen.json": "e73b71aad284c9b0ce0442dc8e7a8b8c58597d33e37db5633ba53051721836b9",
      "agent-resumed.json": "dc7a7e3549e360f878b338eb5cfd8a5c92d0753a35dee8c37e3186361b37c5e8",
      "name.json": "6aa96d41e5c913e2698d972eea5919745c67af9cf1dbefd4670c801f60ce38bc",
      "session-pty.json": "470c57c671930c1c845a17e58a38e27dee4ccf59b9133e6a9c05acfe653b30ca",
      "session-started.json": "fee640a26a589f35add113564a63844236fcc4ba75911ebbfc57f2902a4917e7",
      "session.json": "2cb3ae56a650f5acf8005b6091f11edd1e84123b134c2ac18697474e1359bc92",
      "status-exited-pty.json": "eaec92647954c555ff5eb82941fcde408d5f9bd934e411c44993f520c7feb9af",
      "status-exited.json": "eaec92647954c555ff5eb82941fcde408d5f9bd934e411c44993f520c7feb9af",
      "status-killed-pty.json": "5bbdedcce067419880a4b71767944dd4c9ab2e02413dd517c20c069bb82f256a",
      "status-killed.json": "e8abef96ba6024d32a48f83b16c3bdef6c4cf7bd74a988566f79ae73a748098e",
      "status-lost.json": "c347d56ff9b077f5786d28006e5f2af741c1a47b6c11ebf23dab633c62fbb8b9",
      "status-running-pty.json": "56875b3da85a584e4cf601060eec1f021341be4fc673f999ffd2a18ce842a88c",
      "status-running.json": "a75869117bd7f555c0ca7243bbe6b20349512c602b4c3bc6c01070b008ccdd3c",
      "status-stopped-pty.json": "e8abef96ba6024d32a48f83b16c3bdef6c4cf7bd74a988566f79ae73a748098e",
      "stop-manager.json": "aaeb68f6e5c1135a19b8dc9631ccb5bc3f125bfd57b8e032e79e6de36f48f1a5",
      "stop.json": "540ae1adde67750639c7e138ab95b39c0dd32c5a885f9fadb3f2332125d06d06",
      "worker.json": "1318aaea68a252cc95eff7bfffc02fea426b549d4a19adbe324377293dc2019f",
      "worker-print-before-t47/session.json":
        "f20be12a107b79ed05375bc96a530da0a189a97fe53b6f574f5163ef6c3b13d9",
      "worker-print-before-t47/status.json":
        "eaec92647954c555ff5eb82941fcde408d5f9bd934e411c44993f520c7feb9af",
    };
    const older = readdirSync(v1).filter(
      (f) => f.endsWith(".json") && !f.includes("-sdk") && f !== "agent-observed.json",
    );
    expect(older.length).toBe(17);
    expect(older.every((f) => f in pinned)).toBe(true);
    for (const [file, hash] of Object.entries(pinned)) {
      const text = readFileSync(join(v1, file), "utf8").replace(/\r\n/g, "\n");
      expect(createHash("sha256").update(text).digest("hex"), file).toBe(hash);
    }
  });

  test("fhxb_events_log_cap_and_cursor: the codec part", () => {
    const line = (seq: number) =>
      eventLine({
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq,
        ts: 1_700_000_000_000 + seq,
        type: "message.completed",
        turn: 1,
        text: "x".repeat(200),
      });
    let text = "";
    let seq = 0;
    // the lines are ASCII: their length is their size in bytes
    while (text.length <= EVENTS_LOG_LIMIT) text += line(++seq);
    expect(EVENTS_LOG_LIMIT).toBe(4 * 1024 * 1024);
    // under the limit nothing is cut
    expect(
      capEventsLog(line(1), { id: "00000000-0000-7000-8000-000000000000", seq: 2, ts: 5 }),
    ).toBeUndefined();
    const cut = capEventsLog(text, {
      id: "00000000-0000-7000-8000-000000000000",
      seq: seq + 1,
      ts: 9,
    });
    if (cut === undefined) throw new Error("not cut");
    expect(new TextEncoder().encode(cut.text).length).toBeLessThanOrEqual(
      EVENTS_LOG_LIMIT / 2 + 512,
    );
    const read = decodeEvents(cut.text);
    if (!read.ok) throw new Error("cannot read the cut log");
    const [first, ...rest] = read.events;
    // the first line says how much went, under the next seq: seq is never reset
    expect(first).toEqual({
      v: 2,
      id: expect.any(String),
      seq: seq + 1,
      ts: 9,
      type: "log.truncated",
      dropped: cut.dropped,
    });
    expect(cut.dropped).toBe(seq - rest.length);
    expect(rest.map((e) => e.seq)).toEqual(
      Array.from({ length: rest.length }, (_, i) => seq - rest.length + 1 + i),
    );
    // the newer half is kept as it was, byte for byte
    expect(text.endsWith(cut.text.slice(cut.text.indexOf("\n") + 1))).toBe(true);
    // a second cut counts what the first one dropped
    let again = cut.text;
    let next = seq + 1;
    while (again.length <= EVENTS_LOG_LIMIT) again += line(++next);
    const second = capEventsLog(again, {
      id: "00000000-0000-7000-8000-000000000000",
      seq: next + 1,
      ts: 10,
    });
    if (second === undefined) throw new Error("not cut");
    const reread = decodeEvents(second.text);
    if (!reread.ok) throw new Error("cannot read");
    const kept = reread.events.slice(1);
    // every event from 1 to `next` is either kept or counted as dropped (the first marker is not an event)
    expect(second.dropped + kept.length).toBe(next - 1);
    expect(reread.events[0]).toMatchObject({ type: "log.truncated", seq: next + 1 });

    // a torn last line is skipped; the next read, after it was finished, sees it
    const whole = line(1) + line(2);
    const torn = decodeEvents(whole.slice(0, -20));
    expect(torn).toMatchObject({ ok: true, torn: true, skipped: 0 });
    if (torn.ok) expect(torn.events.map((e) => e.seq)).toEqual([1]);
    const finished = decodeEvents(whole);
    if (finished.ok) expect(finished.events.map((e) => e.seq)).toEqual([1, 2]);
    // a line of v 3 stops the reading: what came before is given, with the newer-format answer
    const newer = `${line(1)}${JSON.stringify({ v: 3, seq: 2, ts: 1, type: "session.status", status: "idle" })}\n${line(3)}`;
    expect(decodeEvents(newer)).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    // the file replacement and a reader that reopens the new file belong to the holder: tested there
  });

  test("fhxb_capabilities_are_complete_and_native_channel_is_redacted: the core part", () => {
    const keys: string[] = [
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
    ];
    expect([...SDK_CAPABILITY_KEYS] as string[]).toEqual(keys);
    // whatever an engine declares, all ten keys are there; what it does not declare is off
    for (const declared of [
      {},
      { interrupt: true },
      { usageLimits: true, nativeAttach: "live" as const },
    ]) {
      const caps = sdkCapabilities(declared);
      expect(Object.keys(caps)).toEqual(keys);
      expect(caps).toMatchObject(declared);
    }
    expect(sdkCapabilities({})).toEqual({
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
    });
    // a session.started without one of the keys is not written; one read without it says off
    const started = {
      v: 2,
      id: "00000000-0000-7000-8000-000000000000",
      seq: 1,
      ts: 1,
      type: "session.started",
      engine: "claude",
      nativeId: "abc",
      permissions: "dontAsk",
      capabilities: sdkCapabilities({ interrupt: true }),
    } as const;
    expect(() => encodeEvent(started)).not.toThrow();
    const { steer: _steer, ...nine } = started.capabilities;
    expect(() => encodeEvent({ ...started, capabilities: nine } as never)).toThrow();
    const read = decodeEvent({ ...started, capabilities: nine });
    expect(read.ok && read.event.type === "session.started" && read.event.capabilities.steer).toBe(
      false,
    );

    // the native channel: only the kinds the engine adapter calls whole, every string redacted whole
    const isWhole = (raw: Record<string, unknown>) => raw.type === "assistant";
    const whole = {
      type: "assistant",
      message: { content: [{ type: "text", text: `key ${SECRET} ok` }] },
    };
    const out = redactNativeEvent(whole, isWhole);
    expect(out).toBeDefined();
    expect(JSON.stringify(out)).not.toContain(SECRET.slice(0, 8));
    expect(JSON.stringify(out)).toContain("[REDACTED:github-token]");
    // a key that holds a secret is redacted too
    expect(
      JSON.stringify(redactNativeEvent({ type: "assistant", [SECRET]: 1 }, isWhole)),
    ).not.toContain(SECRET.slice(0, 8));
    // split across two raw events: those are partial kinds, and neither is released
    const half = SECRET.length / 2;
    const partial = [
      { type: "stream_event", delta: { text: `key ${SECRET.slice(0, half)}` } },
      { type: "stream_event", delta: { text: `${SECRET.slice(half)} ok` } },
    ];
    for (const raw of partial) expect(redactNativeEvent(raw, isWhole)).toBeUndefined();
    // an unknown kind (a newer engine) is not released at all
    expect(redactNativeEvent({ type: "brand_new", text: "hello" }, isWhole)).toBeUndefined();
    expect(redactNativeEvent("assistant", isWhole as never)).toBeUndefined();
    expect(redactNativeEvent([whole], isWhole as never)).toBeUndefined();
    // an event over 32 KiB is not released
    const big = { type: "assistant", text: "a ".repeat(NATIVE_EVENT_LIMIT) };
    expect(redactNativeEvent(big, isWhole)).toBeUndefined();
    expect(NATIVE_EVENT_LIMIT).toBe(32 * 1024);
    // what goes to the socket is the redacted event
    const frame = encodeEventFrame({
      v: 2,
      id: "00000000-0000-7000-8000-000000000000",
      seq: 4,
      ts: 1,
      type: "native",
      engine: "claude",
      event: out as Record<string, unknown>,
    });
    expect(new TextDecoder().decode(frame)).not.toContain(SECRET.slice(0, 8));
    // the native channel never goes to the feed, and neither does a delta
    expect(isFeedEvent("native")).toBe(false);
    expect(isFeedEvent("message.delta")).toBe(false);
    expect(isFeedEvent("tool.output.delta")).toBe(false);
    expect([...SESSION_EVENT_TYPES].filter((t) => !isFeedEvent(t)).sort()).toEqual([
      "message.delta",
      "native",
      "tool.output.delta",
    ]);
  });

  test("fhxb_sdk_mode_in_the_spec_and_the_record", () => {
    const sdk = { engine: "claude", permissions: "dontAsk" as const, prompt: "go" };
    expect(validateSpec({ argv: ["claude"], cwd: "/x", mode: "sdk", sdk })).toBeUndefined();
    expect(
      validateSpec({ argv: ["claude"], cwd: "/x", mode: "sdk", sdk, size: { cols: 80, rows: 24 } }),
    ).toBe("size needs mode pty");
    // what drives an sdk session comes with it, and only with it
    expect(validateSpec({ argv: ["claude"], cwd: "/x", mode: "sdk" })).toBe("mode sdk needs sdk");
    expect(validateSpec({ argv: ["claude"], cwd: "/x", mode: "pty", sdk })).toBe(
      "sdk needs mode sdk",
    );
    expect(validateSpec({ command: "claude", cwd: "/x", mode: "sdk", sdk })).toBe(
      "mode sdk needs argv",
    );
    expect(validateSpec({ argv: ["claude"], cwd: "/x", mode: "sdk", sdk, input: true })).toBe(
      "mode sdk takes no input: messages go over its socket",
    );
    expect(
      validateSpec({
        argv: ["x"],
        cwd: "/x",
        mode: "sdk",
        sdk: { ...sdk, permissions: "ask" as never },
      }),
    ).toBe("sdk.permissions is not valid");
    expect(
      validateSpec({
        argv: ["x"],
        cwd: "/x",
        mode: "sdk",
        sdk: { ...sdk, session: "a", resume: "b" },
      }),
    ).toBe("give at most one of sdk.session or sdk.resume");
    expect(
      validateSpec({ argv: ["x"], cwd: "/x", mode: "sdk", sdk, agent: { engine: "codex" } }),
    ).toBe("sdk.engine is not agent.engine");
    expect(
      validateSpec({
        argv: ["x"],
        cwd: "/x",
        mode: "sdk",
        sdk: { ...sdk, wake: { argv: [], env: {} } },
      }),
    ).toBe("sdk.wake.argv is not valid");
    expect(
      validateSpec({ argv: ["x"], cwd: "/x", mode: "sdk", sdk: { ...sdk, extra: 1 } as never }),
    ).toBe("sdk.extra is not known");
    expect(validateSpec({ argv: ["claude"], cwd: "/x", mode: "tty" as never })).toBe(
      "mode is not valid",
    );
    // a mode this build does not know is a record it cannot read, never a guess
    const session = loadSdk("session-sdk.json");
    expect(decodeRecord("session", { ...session, mode: "future" })).toMatchObject({
      ok: false,
      code: "CANNOT_READ",
    });
  });
});

describe("sdk socket frames (TASK-FHXB)", () => {
  test("fhxb_native_attach_frames_codec", () => {
    expect(FRAME.NATIVE_ASK).toBe(0x06);
    expect(FRAME.NATIVE).toBe(0x15);
    expect(CLIENT_FRAMES.has(FRAME.NATIVE_ASK)).toBe(true);
    expect(HOLDER_FRAMES.has(FRAME.NATIVE)).toBe(true);
    const launch = {
      argv: ["--server", "http://127.0.0.1:4096", "--session", "ses_x"],
      env: { OPENCODE_SERVER_PASSWORD: "pw" },
    };
    const { frames } = createFrameDecoder().push(
      new Uint8Array([
        ...encodeNativeAsk(),
        ...encodeNative(launch),
        ...encodeNative({ refused: "no" }),
      ]),
    );
    const [ask, answer, refused] = frames as Frame[];
    expect(ask?.type).toBe(FRAME.NATIVE_ASK);
    expect(parseNative((answer as Frame).payload)).toEqual(launch);
    expect(parseNative((refused as Frame).payload)).toEqual({ refused: "no" });
    const bad = (value: unknown) => parseNative(new TextEncoder().encode(JSON.stringify(value)));
    expect(bad({ argv: [1], env: {} })).toBeUndefined();
    expect(bad({ argv: [], env: { "A B": "x" } })).toBeUndefined();
    expect(bad({ argv: [], env: { A: 1 } })).toBeUndefined();
  });

  test("fhxb_sdk_socket_frames_codec", () => {
    expect(FRAME.INTERRUPT).toBe(0x05);
    expect(FRAME.EVENT).toBe(0x14);
    expect(CLIENT_FRAMES.has(FRAME.INTERRUPT)).toBe(true);
    expect(HOLDER_FRAMES.has(FRAME.EVENT)).toBe(true);
    for (const type of Object.values(FRAME)) {
      expect(CLIENT_FRAMES.has(type) !== HOLDER_FRAMES.has(type)).toBe(true);
    }
    // the frames of a terminal session are as they were, byte for byte
    expect([...encodeHello({ cols: 80, rows: 24 })]).toEqual([
      ...encodeFrame(FRAME.HELLO, new TextEncoder().encode('{"v":1,"cols":80,"rows":24}')),
    ]);
    expect([...encodeHello(undefined)]).toEqual([
      ...encodeFrame(FRAME.HELLO, new TextEncoder().encode('{"v":1}')),
    ]);

    const caps = sdkCapabilities({ interrupt: true, usageLimits: true });
    const event: SessionEvent = {
      v: 2,
      id: "00000000-0000-7000-8000-000000000000",
      seq: 7,
      ts: 1,
      type: "message.delta",
      turn: 2,
      text: "he",
    };
    const all = [
      encodeSdkHello({ from: 6, native: true }),
      encodeSdkHello({}),
      encodeInterrupt(),
      encodeSdkWelcome({ seq: 7, capabilities: caps }),
      encodeEventFrame(event),
    ];
    const { frames, problem } = createFrameDecoder().push(
      new Uint8Array(all.flatMap((f) => [...f])),
    );
    expect(problem).toBeUndefined();
    const [hello, plain, interrupt, welcome, carried] = frames as Frame[];
    expect(hello?.type).toBe(FRAME.HELLO);
    expect(new TextDecoder().decode(hello?.payload)).toBe(
      '{"v":1,"mode":"sdk","from":6,"native":true}',
    );
    expect(parseHello((hello as Frame).payload)).toEqual({
      v: ATTACH_PROTOCOL_VERSION,
      mode: "sdk",
      from: 6,
      native: true,
    });
    expect(parseHello((plain as Frame).payload)).toEqual({ v: 1, mode: "sdk" });
    expect(interrupt?.type).toBe(FRAME.INTERRUPT);
    expect(new TextDecoder().decode(interrupt?.payload)).toBe("{}");
    expect(welcome?.type).toBe(FRAME.WELCOME);
    expect(parseSdkWelcome((welcome as Frame).payload)).toEqual({
      v: 1,
      mode: "sdk",
      seq: 7,
      capabilities: caps,
    });
    // a terminal's welcome is not an sdk welcome
    expect(
      parseSdkWelcome(new TextEncoder().encode('{"v":1,"cols":80,"rows":24}')),
    ).toBeUndefined();
    expect(carried?.type).toBe(FRAME.EVENT);
    expect(parseEventFrame((carried as Frame).payload)).toEqual({ ok: true, event });
    // a hostile hello is refused: a terminal size with sdk, an unknown mode, a bad cursor
    for (const junk of [
      '{"v":1,"mode":"sdk","cols":80,"rows":24}',
      '{"v":1,"mode":"tty"}',
      '{"v":1,"mode":"sdk","from":-1}',
      '{"v":1,"mode":"sdk","from":1.5}',
      '{"v":1,"mode":"sdk","native":"yes"}',
    ]) {
      expect(parseHello(new TextEncoder().encode(junk)), junk).toBeUndefined();
    }
    // what a terminal client is told by an sdk holder
    expect(SDK_TERMINAL_HELLO_BYE).toEqual({
      reason: "protocol",
      text: "this session has no terminal (mode sdk)",
    });
  });
});
