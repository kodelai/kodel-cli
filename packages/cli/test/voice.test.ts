/**
 * The voice of a manager conversation (`docs/voice.md`): the node's WebSocket, the OpenAI Realtime adapter against a
 * fake socket, the relay with its tools, and the Origin check that keeps another site's page from opening the voice
 * with the person's cookie.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type {
  SessionEvent,
  VoiceEngine,
  VoiceEvent,
  VoiceSession,
  VoiceSessionSpec,
} from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../src/manager-service";
import {
  openAiVoiceEngine,
  type RealtimeSocket,
  realtimeCost,
  transcriptionCost,
} from "../src/voice/openai";
import {
  askManager,
  relayVoice,
  VOICE_TOOLS,
  type VoiceTool,
  type VoiceToolContext,
  type VoiceToolPending,
  voiceInstructions,
  voiceTools,
} from "../src/voice/relay";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebRequest } from "../src/web/handler";
import {
  acceptKey,
  acceptWebSocket,
  frame,
  peerCloseCode,
  WS_MAX_MESSAGE,
  type WsConnection,
  type WsMessage,
} from "../src/web/websocket";
import { sourceOf } from "./web-source";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A client frame: masked, as a browser sends it. */
function clientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((b, i) => b ^ (mask[i % 4] ?? 0)));
  const length = payload.length;
  const head =
    length < 126
      ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | length])
      : Buffer.concat([
          Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126]),
          Buffer.from([length >> 8, length & 0xff]),
        ]);
  return Buffer.concat([head, mask, masked]);
}

function fakeSocket() {
  const written: Buffer[] = [];
  let ended = false;
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, done) {
      written.push(Buffer.from(chunk));
      done();
    },
    final(done) {
      ended = true;
      done();
    },
  });
  return { socket, written, ended: () => ended };
}

describe("the node's WebSocket", () => {
  test("voice_ws_accept_key_is_the_rfc_example", () => {
    expect(acceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });

  test("voice_ws_reads_masked_messages_joins_fragments_and_answers_a_ping", async () => {
    const { socket, written } = fakeSocket();
    const ws = acceptWebSocket(socket, "dGhlIHNhbXBsZSBub25jZQ==", Buffer.alloc(0));
    const got: WsMessage[] = [];
    ws.onMessage((m) => got.push(m));
    await tick();
    expect(String(written[0])).toContain("sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    const text = clientFrame(0x1, Buffer.from('{"type":"stop"}'));
    // A frame split over two reads is read whole.
    socket.emit("data", text.subarray(0, 3));
    socket.emit("data", text.subarray(3));
    socket.emit("data", clientFrame(0x2, Buffer.from([1, 2]), false));
    socket.emit("data", clientFrame(0x0, Buffer.alloc(300, 7)));
    socket.emit("data", clientFrame(0x9, Buffer.from("hi")));
    expect(got[0]).toEqual({ kind: "text", text: '{"type":"stop"}' });
    expect(got[1]?.kind).toBe("binary");
    expect(got[1]?.kind === "binary" ? got[1].data.length : 0).toBe(302);
    expect(written.at(-1)).toEqual(frame(0xa, Buffer.from("hi")));
  });

  test("voice_ws_closes_on_an_unmasked_frame", async () => {
    const { socket, ended } = fakeSocket();
    const ws = acceptWebSocket(socket, "dGhlIHNhbXBsZSBub25jZQ==", Buffer.alloc(0));
    let code = 0;
    ws.onClose((c) => {
      code = c;
    });
    socket.emit("data", Buffer.from([0x81, 0x01, 0x41]));
    await tick();
    expect(code).toBe(1002);
    expect(ended()).toBe(true);
    expect(ws.open).toBe(false);
  });

  test("voice_ws_answers_a_close_code_no_peer_may_send_with_a_protocol_error", async () => {
    const answer = async (payload: Buffer) => {
      const { socket, written } = fakeSocket();
      const ws = acceptWebSocket(socket, "dGhlIHNhbXBsZSBub25jZQ==", Buffer.alloc(0));
      let code = 0;
      ws.onClose((c) => {
        code = c;
      });
      await tick();
      socket.emit("data", clientFrame(0x8, payload));
      return { code, sent: written.at(-1) };
    };
    const code = (n: number) => Buffer.from([n >> 8, n & 0xff]);
    // 1006 is never sent on the wire: the node answers 1002, not the same code.
    expect((await answer(code(1006))).code).toBe(1002);
    expect((await answer(code(999))).code).toBe(1002);
    expect((await answer(code(1001))).code).toBe(1001);
    expect((await answer(code(4000))).code).toBe(4000);
    // No code at all is a plain close.
    expect((await answer(Buffer.alloc(0))).code).toBe(1000);
    expect(peerCloseCode(1015)).toBe(false);
    expect(peerCloseCode(1011)).toBe(true);
  });

  test("voice_ws_closes_a_message_past_its_limit_with_1009", async () => {
    const opened = () => {
      const { socket, written } = fakeSocket();
      const ws = acceptWebSocket(socket, "dGhlIHNhbXBsZSBub25jZQ==", Buffer.alloc(0));
      const got: WsMessage[] = [];
      let code = 0;
      ws.onMessage((m) => got.push(m));
      ws.onClose((c) => {
        code = c;
      });
      return { socket, written, got, code: () => code };
    };
    // One frame that says it is longer than a message may be: refused from its header, before its bytes come.
    const one = opened();
    await tick();
    const head = Buffer.alloc(10);
    head[0] = 0x82;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(WS_MAX_MESSAGE + 1), 2);
    one.socket.emit("data", head);
    expect(one.code()).toBe(1009);
    expect(one.written.at(-1)?.subarray(2, 4)).toEqual(Buffer.from([0x03, 0xf1]));
    // Fragments that are each small but together too long.
    const many = opened();
    await tick();
    const piece = Buffer.alloc(60_000, 1);
    many.socket.emit("data", clientFrame(0x2, piece, false));
    for (let sent = piece.length; sent <= WS_MAX_MESSAGE; sent += piece.length) {
      many.socket.emit("data", clientFrame(0x0, piece, false));
    }
    expect(many.code()).toBe(1009);
    expect(many.got).toEqual([]);
  });

  test("voice_ws_reads_nothing_after_it_closed", async () => {
    const { socket } = fakeSocket();
    const ws = acceptWebSocket(socket, "dGhlIHNhbXBsZSBub25jZQ==", Buffer.alloc(0));
    const got: WsMessage[] = [];
    ws.onMessage((m) => got.push(m));
    await tick();
    ws.close(1000);
    // A peer that keeps sending after the close is not read or kept.
    socket.emit("data", clientFrame(0x2, Buffer.alloc(100, 1)));
    socket.emit("data", clientFrame(0x1, Buffer.from("late")));
    expect(got).toEqual([]);
  });

  test("voice_ws_frames_carry_long_lengths", () => {
    expect(frame(0x2, Buffer.alloc(125)).length).toBe(127);
    expect(frame(0x2, Buffer.alloc(300)).subarray(0, 4)).toEqual(Buffer.from([0x82, 126, 1, 44]));
    expect(frame(0x2, Buffer.alloc(70_000))[1]).toBe(127);
  });
});

function fakeRealtime() {
  const sent: Record<string, unknown>[] = [];
  const on: Record<string, ((value: string) => void)[]> = {};
  let url = "";
  let headers: Record<string, string> = {};
  let closed = false;
  const socket: RealtimeSocket = {
    send: (text) => sent.push(JSON.parse(text) as Record<string, unknown>),
    close: () => {
      closed = true;
    },
    on(event: string, listener: (value: string) => void) {
      on[event] = [...(on[event] ?? []), listener];
    },
  } as RealtimeSocket;
  return {
    sent,
    socket: (u: string, h: Record<string, string>) => {
      url = u;
      headers = h;
      return socket;
    },
    fire: (event: string, value = "") => {
      for (const listener of on[event] ?? []) listener(value);
    },
    server: (event: Record<string, unknown>) => {
      for (const listener of on.message ?? []) listener(JSON.stringify(event));
    },
    url: () => url,
    headers: () => headers,
    closed: () => closed,
  };
}

const SPEC: VoiceSessionSpec = {
  instructions: "be brief",
  tools: [{ name: "inbox", description: "what waits", parameters: { type: "object" } }],
};

describe("the OpenAI Realtime adapter", () => {
  test("voice_openai_connects_with_the_key_and_sets_up_the_session_with_the_tools", async () => {
    const fake = fakeRealtime();
    const engine = openAiVoiceEngine({ apiKey: "sk-test", socket: fake.socket });
    const session = await engine.open(SPEC);
    // Audio before the connection opens is held and sent after the setup.
    session.sendAudio(new Uint8Array([1, 0, 2, 0]));
    expect(fake.sent).toEqual([]);
    fake.fire("open");
    expect(fake.url()).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1");
    expect(fake.headers()).toEqual({ authorization: "Bearer sk-test" });
    const setup = fake.sent[0] as { type: string; session: Record<string, unknown> };
    expect(setup.type).toBe("session.update");
    expect(setup.session.instructions).toBe("be brief");
    // Background noise is not a turn: the semantic detector, slow to decide, and the noise reduction of a laptop.
    expect(setup.session.audio).toMatchObject({
      input: {
        noise_reduction: { type: "far_field" },
        turn_detection: { type: "semantic_vad", eagerness: "low" },
      },
    });
    expect(setup.session.tools).toEqual([
      {
        type: "function",
        name: "inbox",
        description: "what waits",
        parameters: { type: "object" },
      },
    ]);
    expect(fake.sent[1]).toEqual({
      type: "input_audio_buffer.append",
      audio: Buffer.from([1, 0, 2, 0]).toString("base64"),
    });
  });

  test("voice_openai_turns_server_events_into_voice_events", async () => {
    const fake = fakeRealtime();
    const session = await openAiVoiceEngine({ apiKey: "k", socket: fake.socket }).open(SPEC);
    const events: VoiceEvent[] = [];
    session.onEvent((e) => events.push(e));
    fake.fire("open");
    fake.server({
      type: "response.output_audio.delta",
      delta: Buffer.from([9, 9]).toString("base64"),
    });
    fake.server({ type: "response.output_audio_transcript.delta", item_id: "i", delta: "Hel" });
    fake.server({ type: "response.output_audio_transcript.delta", item_id: "i", delta: "lo" });
    fake.server({
      type: "response.output_audio_transcript.done",
      item_id: "i",
      transcript: "Hello",
    });
    fake.server({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "What waits?",
    });
    fake.server({ type: "input_audio_buffer.speech_started" });
    fake.server({ type: "error", error: { message: "bad" } });
    expect(events).toEqual([
      { type: "audio", pcm: Buffer.from([9, 9]) },
      { type: "transcript", who: "voice", text: "Hel", final: false },
      { type: "transcript", who: "voice", text: "Hello", final: false },
      { type: "transcript", who: "voice", text: "Hello", final: true },
      { type: "transcript", who: "person", text: "What waits?", final: true },
      { type: "interrupted" },
      { type: "error", message: "bad" },
    ]);
    fake.fire("close", "1000");
    expect(events.at(-1)?.type).toBe("end");
  });

  test("voice_openai_goes_on_only_when_every_call_of_the_answer_has_its_output", async () => {
    const fake = fakeRealtime();
    const session = await openAiVoiceEngine({ apiKey: "k", socket: fake.socket }).open(SPEC);
    const tools: VoiceEvent[] = [];
    session.onEvent((e) => {
      if (e.type === "tool") tools.push(e);
    });
    fake.fire("open");
    fake.sent.length = 0;
    fake.server({ type: "response.created" });
    for (const id of ["c1", "c2"]) {
      fake.server({
        type: "response.output_item.done",
        item: { type: "function_call", call_id: id, name: "inbox", arguments: "{}" },
      });
    }
    fake.server({ type: "response.done" });
    expect(tools).toEqual([
      { type: "tool", callId: "c1", name: "inbox", args: "{}" },
      { type: "tool", callId: "c2", name: "inbox", args: "{}" },
    ]);
    session.toolResult("c1", "one");
    expect(fake.sent.map((e) => e.type)).toEqual(["conversation.item.create"]);
    // A call the model did not make is not answered.
    session.toolResult("c9", "nothing");
    session.toolResult("c2", "two");
    expect(fake.sent.map((e) => e.type)).toEqual([
      "conversation.item.create",
      "conversation.item.create",
      "response.create",
    ]);
    session.close();
    expect(fake.closed()).toBe(true);
  });
});

describe("a late answer", () => {
  test("voice_relay_holds_a_late_answer_while_the_talk_is_paused_at_its_limit", async () => {
    const page = fakeWs();
    const fake = fakeEngine();
    let settle: (text: string | undefined) => void = () => undefined;
    const tools: VoiceTool[] = [
      {
        name: "ask_manager",
        description: "d",
        parameters: { type: "object" },
        run: async () => ({
          now: "still working",
          later: new Promise<string | undefined>((resolve) => {
            settle = resolve;
          }),
          cancel: () => settle(undefined),
        }),
      },
    ];
    await relayVoice({ ws: page.ws, engine: fake.engine, tools, limit: 1, redact: (t) => t });
    fake.emit({ type: "tool", callId: "c", name: "ask_manager", args: "{}" });
    await tick();
    fake.emit({ type: "usage", part: "model", what: "fake-1", dollars: 1.5 });
    expect(page.text.at(-1)).toMatchObject({ type: "paused" });
    settle("The manager has answered: one gate.");
    await tick();
    // Paused: nothing is paid for until the person goes on.
    expect(fake.told).toEqual([]);
    page.send({ kind: "text", text: '{"type":"continue"}' });
    expect(fake.told).toEqual([["ask_manager", "The manager has answered: one gate."]]);
  });

  test("voice_ask_manager_two_first_questions_start_one_conversation", async () => {
    const started: string[] = [];
    const sent: string[] = [];
    let finishStart: (id: string) => void = () => undefined;
    const service = {
      events: async () => ({ manager: {}, onEvent() {}, onEnd() {}, close() {} }),
      send: async (_id: string, input: { text: string }) => {
        sent.push(input.text);
      },
    } as unknown as ManagerService;
    const context: VoiceToolContext = {
      managers: service,
      read: async () => ({ status: 200, body: "{}" }),
      start: (question) => {
        started.push(question);
        return new Promise<string>((resolve) => {
          finishStart = resolve;
        });
      },
      waitMs: 5,
      lateMs: 50,
    };
    const ask = VOICE_TOOLS.find((t) => t.name === "ask_manager");
    // The model asks twice in one answer, before there is a conversation.
    const first = ask?.run(context, { question: "What waits?" });
    const second = ask?.run(context, { question: "Why did r_1 fail?" });
    await tick();
    finishStart("m_new");
    const answers = await Promise.all([first, second]);
    expect(started).toEqual(["What waits?"]);
    // The second question went to the conversation the first one started.
    expect(sent).toEqual(["Why did r_1 fail?"]);
    for (const answer of answers)
      if (answer !== undefined && typeof answer !== "string") answer.cancel();
  });

  test("voice_ask_manager_opens_a_feed_that_keeps_ending_less_and_less_often", async () => {
    let opened = 0;
    const service = {
      // A conversation whose session never comes up: its feed ends at once, every time.
      events: async () => {
        opened += 1;
        return {
          manager: {},
          onEvent() {},
          onEnd(l: () => void) {
            setTimeout(l, 0);
          },
          close() {},
        };
      },
      send: async () => undefined,
    } as unknown as ManagerService;
    const answer = await askManager(service, "m1", "Anything?", { waitMs: 200, againMs: 10 });
    expect(answer).toContain("still working");
    // At a fixed 10 ms it would be about 20 openings; doubling (10, 20, 40, 80) makes about 5.
    expect(opened).toBeLessThanOrEqual(7);
    expect(opened).toBeGreaterThanOrEqual(3);
  });

  test("voice_openai_tells_a_late_answer_only_at_a_pause", async () => {
    const fake = fakeRealtime();
    const session = await openAiVoiceEngine({ apiKey: "k", socket: fake.socket }).open(SPEC);
    fake.fire("open");
    fake.sent.length = 0;
    // An answer is being given: what is told waits for its end.
    fake.server({ type: "response.created" });
    session.tell?.("ask_manager", "The manager has answered: two gates.");
    expect(fake.sent).toEqual([]);
    // The person speaks before it ends: it waits for them too.
    fake.server({ type: "input_audio_buffer.speech_started" });
    fake.server({ type: "response.done" });
    expect(fake.sent).toEqual([]);
    // The answer to what they said ends: now it is told, once, as a system message.
    fake.server({ type: "input_audio_buffer.speech_stopped" });
    fake.server({ type: "response.created" });
    fake.server({ type: "response.done" });
    // As the data of a call of its tool, never as an instruction of the session.
    expect(fake.sent).toEqual([
      {
        type: "conversation.item.create",
        item: { type: "function_call", call_id: "late_1", name: "ask_manager", arguments: "{}" },
      },
      {
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: "late_1",
          output: "The manager has answered: two gates.",
        },
      },
      { type: "response.create" },
    ]);
    expect(JSON.stringify(fake.sent)).not.toContain('"system"');
    session.close();
  });

  test("voice_openai_a_refused_answer_request_does_not_hold_later_answers", async () => {
    const fake = fakeRealtime();
    const session = await openAiVoiceEngine({ apiKey: "k", socket: fake.socket }).open(SPEC);
    fake.fire("open");
    fake.sent.length = 0;
    session.tell?.("ask_manager", "first");
    expect(fake.sent.at(-1)).toEqual({ type: "response.create" });
    // The request is refused (another answer was being made): nothing is left to wait for.
    fake.server({ type: "error", error: { message: "conversation_already_has_active_response" } });
    // A cancel now asks nothing of the API: no answer is being given.
    fake.sent.length = 0;
    session.cancel?.();
    expect(fake.sent.map((e) => e.type)).toEqual(["input_audio_buffer.clear"]);
    // The next late answer is told at once instead of waiting for an answer that never comes.
    fake.sent.length = 0;
    session.tell?.("ask_manager", "second");
    expect(fake.sent.map((e) => e.type)).toEqual([
      "conversation.item.create",
      "conversation.item.create",
      "response.create",
    ]);
    session.close();
  });

  test("voice_ask_manager_goes_on_with_the_talk_and_tells_the_answer_when_it_comes", async () => {
    // Each question watches the conversation with its own stream.
    const listeners: ((e: SessionEvent, s: string) => void)[] = [];
    const sent: string[] = [];
    const service = {
      events: async () => ({
        manager: {},
        onEvent(l: (e: SessionEvent, s: string) => void) {
          listeners.push(l);
        },
        onEnd() {},
        close() {},
      }),
      send: async (_id: string, input: { text: string }) => {
        sent.push(input.text);
      },
    } as unknown as ManagerService;
    const answer = (question: string, turn: number, text: string) => {
      const ts = Date.now();
      for (const l of listeners) {
        l({ type: "message.person", turn, text: question, ts } as SessionEvent, "s1");
        l({ type: "message.completed", turn, text, ts } as SessionEvent, "s1");
        l({ type: "turn.completed", turn, status: "ok", ts } as SessionEvent, "s1");
      }
    };
    const context: VoiceToolContext = {
      manager: "m1",
      managers: service,
      read: async () => ({ status: 200, body: "{}" }),
      waitMs: 5,
      lateMs: 1_000,
    };
    const ask = VOICE_TOOLS.find((t) => t.name === "ask_manager");
    const first = (await ask?.run(context, { question: "Why did r_1 fail?" })) as VoiceToolPending;
    expect(first.now).toContain("still working");
    // The same question again is not sent again; another one waits behind it.
    expect(await ask?.run(context, { question: "Why did r_1 fail?" })).toContain(
      "Do not ask it again",
    );
    const second = (await ask?.run(context, { question: "What waits?" })) as VoiceToolPending;
    expect(second.now).toContain("waits its turn");
    expect(sent).toEqual(["Why did r_1 fail?", "What waits?"]);
    answer("Why did r_1 fail?", 2, "Tests failed.");
    expect(await first.later).toBe(
      'The manager has answered the question "Why did r_1 fail?": Tests failed.',
    );
    answer("What waits?", 3, "One gate.");
    expect(await second.later).toContain("One gate.");
    // Answered: the question may be asked again.
    const again = await ask?.run(context, { question: "Why did r_1 fail?" });
    expect(typeof again === "string" ? again : again?.now).toContain("still working");
    if (typeof again !== "string") again?.cancel();
  });

  test("voice_relay_shows_a_call_waiting_and_tells_its_late_answer", async () => {
    const page = fakeWs();
    const fake = fakeEngine();
    let settle: (text: string | undefined) => void = () => undefined;
    const tools: VoiceTool[] = [
      {
        name: "ask_manager",
        description: "d",
        parameters: { type: "object" },
        run: async () => ({
          now: "still working",
          later: new Promise<string | undefined>((resolve) => {
            settle = resolve;
          }),
          cancel: () => settle(undefined),
        }),
      },
    ];
    await relayVoice({
      ws: page.ws,
      engine: fake.engine,
      tools,
      redact: (t) => t.replace(/sk-live-\d+/g, "[redacted]"),
    });
    fake.emit({ type: "tool", callId: "c", name: "ask_manager", args: "{}" });
    await tick();
    expect(fake.results).toEqual([["c", "still working"]]);
    expect(page.text.filter((e) => e.type === "tool").at(-1)).toMatchObject({ state: "waiting" });
    settle("The manager has answered: key sk-live-1.");
    await tick();
    expect(fake.told).toEqual([["ask_manager", "The manager has answered: key [redacted]."]]);
    expect(page.text.filter((e) => e.type === "tool").at(-1)).toMatchObject({
      id: "c",
      state: "done",
      late: true,
      result: "The manager has answered: key [redacted].",
    });
  });
});

function fakeWs() {
  const text: Record<string, unknown>[] = [];
  const binary: Uint8Array[] = [];
  const messages: ((m: WsMessage) => void)[] = [];
  const closes: ((code: number) => void)[] = [];
  let open = true;
  const ws: WsConnection = {
    sendText: (t) => text.push(JSON.parse(t) as Record<string, unknown>),
    sendBinary: (d) => binary.push(d),
    close(code = 1000) {
      if (!open) return;
      open = false;
      for (const c of closes) c(code);
    },
    onMessage: (l) => messages.push(l),
    onClose: (l) => closes.push(l),
    get open() {
      return open;
    },
  };
  return {
    ws,
    text,
    binary,
    send: (m: WsMessage) => {
      for (const l of messages) l(m);
    },
  };
}

function fakeEngine() {
  const listeners: ((e: VoiceEvent) => void)[] = [];
  const audio: Uint8Array[] = [];
  const results: [string, string][] = [];
  const told: [string, string][] = [];
  let spec: VoiceSessionSpec | undefined;
  let closed = false;
  const session: VoiceSession = {
    sendAudio: (pcm) => audio.push(pcm),
    toolResult: (id, out) => results.push([id, out]),
    tell: (tool, text) => told.push([tool, text]),
    onEvent: (l) => listeners.push(l),
    close: () => {
      closed = true;
    },
  };
  const engine: VoiceEngine = {
    id: "fake",
    model: "fake-1",
    open: async (s) => {
      spec = s;
      return session;
    },
  };
  return {
    engine,
    audio,
    results,
    told,
    spec: () => spec,
    closed: () => closed,
    emit: (e: VoiceEvent) => {
      for (const l of listeners) l(e);
    },
  };
}

describe("what a talk costs", () => {
  test("voice_cost_prices_audio_text_and_cache_apart_and_takes_a_snapshot_s_model", () => {
    // gpt-realtime: audio 32 / cached 0.4 / out 64, text 4 / cached 0.4 / out 16, per million.
    const dollars = realtimeCost("gpt-realtime-2025-08-28", {
      input_token_details: {
        text_tokens: 1_000,
        audio_tokens: 2_000,
        cached_tokens_details: { text_tokens: 500, audio_tokens: 1_000 },
      },
      output_token_details: { text_tokens: 100, audio_tokens: 1_000 },
    });
    const expected = (500 * 4 + 500 * 0.4 + 1_000 * 32 + 1_000 * 0.4 + 100 * 16 + 1_000 * 64) / 1e6;
    expect(dollars).toBeCloseTo(expected, 10);
    // The mini of 2.1 is its own entry, not the price of 2.1.
    expect(
      realtimeCost("gpt-realtime-2.1-mini", { output_token_details: { audio_tokens: 1e6 } }),
    ).toBe(20);
    expect(realtimeCost("gpt-realtime-mini", {})).toBeUndefined();
    expect(
      transcriptionCost("gpt-4o-mini-transcribe", {
        type: "tokens",
        input_tokens: 1e6,
        output_tokens: 0,
      }),
    ).toBe(1.25);
    expect(transcriptionCost("gpt-transcribe", { type: "duration", seconds: 120 })).toBeCloseTo(
      0.009,
      10,
    );
  });

  test("voice_cost_comes_from_each_answer_and_transcription_and_is_summed_for_the_page", async () => {
    const fake = fakeRealtime();
    const engine = openAiVoiceEngine({
      apiKey: "k",
      socket: fake.socket,
      model: "gpt-realtime-2.1-mini",
    });
    const page = fakeWs();
    await relayVoice({ ws: page.ws, engine, tools: [], redact: (t) => t });
    fake.fire("open");
    fake.server({
      type: "response.done",
      response: { usage: { output_token_details: { audio_tokens: 1e6 } } },
    });
    fake.server({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "hi",
      usage: { type: "tokens", input_tokens: 1e6, output_tokens: 0 },
    });
    const costs = page.text.filter((e) => e.type === "cost");
    expect(costs.at(0)).toEqual({ type: "cost", dollars: 20, unpriced: [] });
    expect(costs.at(-1)).toEqual({ type: "cost", dollars: 21.25, unpriced: [] });
  });
});

describe("the relay", () => {
  test("voice_relay_passes_audio_both_ways_runs_tools_redacted_and_stops_on_the_page_s_word", async () => {
    const page = fakeWs();
    const fake = fakeEngine();
    const tools: VoiceTool[] = [
      {
        name: "inbox",
        description: "d",
        parameters: { type: "object" },
        run: async () => "a gate waits; token sk-live-123",
      },
    ];
    await relayVoice({
      ws: page.ws,
      engine: fake.engine,
      tools,
      redact: (t) => t.replace(/sk-live-\d+/g, "[redacted]"),
    });
    expect(fake.spec()?.tools.map((t) => t.name)).toEqual(["inbox"]);
    // With no language set on the node, the voice follows the person's last sentence.
    expect(fake.spec()?.instructions).toContain("in the language of the person's last sentence");
    expect(fake.spec()?.language).toBeUndefined();
    expect(page.text[0]).toEqual({
      type: "ready",
      engine: "fake",
      model: "fake-1",
      recording: false,
    });
    page.send({ kind: "binary", data: Buffer.from([1, 2]) });
    expect(fake.audio).toEqual([Buffer.from([1, 2])]);
    fake.emit({ type: "audio", pcm: new Uint8Array([3]) });
    expect(page.binary).toEqual([new Uint8Array([3])]);
    fake.emit({ type: "tool", callId: "c", name: "inbox", args: "{}" });
    await tick();
    expect(fake.results).toEqual([["c", "a gate waits; token [redacted]"]]);
    // The page is shown each call: what with, and the start of what came back, redacted as the engine got it.
    const calls = page.text.filter((e) => e.type === "tool");
    expect(calls[0]).toEqual({ type: "tool", id: "c", name: "inbox", state: "started", args: "" });
    expect(calls[1]).toMatchObject({
      type: "tool",
      id: "c",
      name: "inbox",
      state: "done",
      ok: true,
      result: "a gate waits; token [redacted]",
      chars: 30,
    });
    expect(typeof calls[1]?.ms).toBe("number");
    fake.emit({ type: "tool", callId: "d", name: "approve_gate", args: "{}" });
    await tick();
    expect(fake.results.at(-1)).toEqual(["d", "There is no tool approve_gate."]);
    expect(page.text.filter((e) => e.type === "tool").at(-1)).toMatchObject({ id: "d", ok: false });
    page.send({ kind: "text", text: '{"type":"stop"}' });
    expect(page.ws.open).toBe(false);
    expect(fake.closed()).toBe(true);
  });

  test("voice_tools_read_as_the_device_and_offer_no_decision", async () => {
    const read: string[] = [];
    const answers: Record<string, string> = {
      "/v1/inbox": JSON.stringify({
        ok: true,
        entries: [
          { project: "etude", kind: "node_serving", since: 1, title: "the node starts tasks here" },
          {
            project: "etude",
            kind: "gate",
            run_id: "r_1",
            task: "TASK-A",
            node_slug: "review",
            title: "Add --json",
          },
          { project: "etude", kind: "task_approval", key: "TASK-B", title: "Fix the wait" },
        ],
      }),
      "/v1/projects": JSON.stringify({ ok: true, projects: [{ id: "etude" }, { id: "box" }] }),
      "/v1/projects/etude/tasks": JSON.stringify({
        ok: true,
        tasks: {
          status: "ready",
          rows: [
            {
              key: "TASK-A",
              title: "Add --json",
              state: "progress",
              status: "In progress",
              runCount: 1,
            },
            { key: "TASK-C", title: "Old", state: "done", status: "Done", runCount: 2 },
          ],
          todo: [
            {
              key: "TASK-B",
              title: "Fix the wait",
              state: "todo",
              status: "Todo",
              runCount: 0,
              waitsForApproval: true,
            },
            {
              key: "TASK-A",
              title: "Add --json",
              state: "progress",
              status: "In progress",
              runCount: 1,
            },
          ],
          more: false,
          problems: 0,
          todoCut: false,
        },
      }),
      "/v1/projects/box/tasks": JSON.stringify({
        ok: true,
        tasks: { status: "error", message: "no tracker" },
      }),
    };
    const tools = voiceTools({
      manager: "m1",
      managers: {} as ManagerService,
      read: async (path) => {
        read.push(path);
        return { status: 200, body: answers[path] ?? "{}" };
      },
    });
    expect(tools.map((t) => t.name)).toEqual(["inbox", "tasks", "projects", "ask_manager"]);
    const inbox = await tools[0]?.run({});
    // How the node stands is not something that waits; the rest is said in words, not JSON.
    expect(inbox).not.toContain("starts tasks here");
    expect(inbox).toContain("2 thing(s) wait");
    expect(inbox).toContain(
      'etude: task TASK-A, run r_1, step review "Add --json": waits for your decision at a gate.',
    );
    expect(inbox).toContain(
      'task TASK-B "Fix the wait": an agent made or changed the task; it waits for your approval.',
    );

    const open = await tools[1]?.run({});
    expect(open).toContain("2 open task(s)");
    expect(open).toContain("etude TASK-B [Todo] Fix the wait (waits for your approval)");
    expect(open).toContain("etude TASK-A [In progress] Add --json");
    expect(open).not.toContain("TASK-C");
    expect(open).toContain("box: tasks cannot be read (no tracker).");
    expect(await tools[1]?.run({ project: "etude", state: "done" })).toContain(
      "etude TASK-C [Done] Old",
    );
    expect(await tools[1]?.run({ project: "nope" })).toContain("There is no project nope");
    expect(read).toContain("/v1/projects/etude/tasks");
  });

  test("voice_inbox_says_when_nothing_waits", async () => {
    const { inboxText } = await import("../src/voice/tool-text");
    expect(inboxText(JSON.stringify({ entries: [{ project: "a", kind: "node_serving" }] }))).toBe(
      "Nothing waits for the person right now.",
    );
    expect(inboxText("not json")).toBe("The inbox could not be read.");
  });
});

function fakeManagers(script: (text: string) => [SessionEvent, string][]) {
  const sent: string[] = [];
  let listener: ((e: SessionEvent, s: string) => void) | undefined;
  let closed = false;
  const old: [SessionEvent, string][] = [
    [{ type: "message.person", turn: 1, text: "earlier" } as SessionEvent, "s1"],
    [{ type: "message.completed", turn: 1, text: "old answer" } as SessionEvent, "s1"],
    [{ type: "turn.completed", turn: 1, status: "ok" } as SessionEvent, "s1"],
  ];
  const service = {
    events: async () => ({
      manager: {},
      onEvent(l: (e: SessionEvent, s: string) => void) {
        listener = l;
        for (const [e, s] of old) l(e, s);
      },
      onEnd() {},
      close() {
        closed = true;
      },
    }),
    send: async (_id: string, input: { text: string }) => {
      sent.push(input.text);
      setTimeout(() => {
        for (const [e, s] of script(input.text)) listener?.(e, s);
      }, 0);
    },
  } as unknown as ManagerService;
  return { service, sent, closed: () => closed };
}

describe("asking the manager", () => {
  test("voice_ask_manager_answers_with_the_reply_of_the_turn_the_question_started", async () => {
    const fake = fakeManagers((text) => [
      [{ type: "message.person", turn: 2, text: `A note first.\n\n${text}` } as SessionEvent, "s1"],
      [
        { type: "message.completed", turn: 2, text: "Run r_1 failed on tests." } as SessionEvent,
        "s1",
      ],
      [{ type: "turn.completed", turn: 2, status: "ok" } as SessionEvent, "s1"],
    ]);
    const answer = await askManager(fake.service, "m1", "Why did r_1 fail?", { waitMs: 1_000 });
    expect(answer).toBe("Run r_1 failed on tests.");
    expect(fake.sent).toEqual(["Why did r_1 fail?"]);
    expect(fake.closed()).toBe(true);
  });

  test("voice_ask_manager_says_the_answer_will_be_on_the_screen_after_the_wait", async () => {
    const fake = fakeManagers(() => []);
    const answer = await askManager(fake.service, "m1", "Anything?", { waitMs: 20 });
    expect(answer).toContain("still working");
  });
});

describe("who may open the voice", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kodel-voice-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("voice_upgrade_is_refused_to_another_site_s_page_with_the_cookie", async () => {
    const HOST = "node.example:4317";
    const devices = new DeviceStore(join(dir, "web"));
    const handler = createHandler({
      source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
      devices,
      assets: { html: "<html></html>", js: "app()", css: "body{}" },
      secureCookie: true,
      audit: () => undefined,
    });
    const paired = await devices.redeemPairing((await devices.createPairing()).code, "laptop");
    if (!paired) throw new Error("the pairing failed");
    const req = (headers: Record<string, string>): WebRequest => ({
      method: "GET",
      path: "/v1/managers/m1/voice",
      query: new URLSearchParams(),
      headers: { host: HOST, cookie: `${COOKIE}=${paired.credential}`, ...headers },
      ip: "203.0.113.7",
      peer: "203.0.113.7",
    });
    const foreign = await handler.gate(req({ origin: "https://evil.example" }));
    expect(foreign.ok ? 200 : foreign.response.status).toBe(403);
    // A page with no Origin and a cookie is no client either.
    const none = await handler.gate(req({}));
    expect(none.ok ? 200 : none.response.status).toBe(403);
    const own = await handler.gate(req({ origin: `https://${HOST}` }));
    expect(own.ok).toBe(true);
    // The page may use the microphone; only the page.
    const page = await handler.handle({ ...req({}), path: "/" });
    expect(page.headers["permissions-policy"]).toBe("camera=(), microphone=(self), geolocation=()");
    // The route is never answered as plain HTTP by the handler.
    const plain = await handler.handle(req({ origin: `https://${HOST}` }));
    expect(plain.status).toBe(400);
  });
});

describe("the lines of the voice bar", () => {
  test("voice_ui_a_call_s_end_replaces_its_start_and_speech_keeps_its_partial_rule", async () => {
    const { addLine } = await import("../../ui/src/voice-model");
    let lines = addLine([], { who: "voice", text: "Let me", final: false });
    lines = addLine(lines, { who: "voice", text: "Let me check", final: true });
    lines = addLine(lines, { who: "tool", id: "c1", name: "inbox", args: "", state: "running" });
    lines = addLine(lines, { who: "voice", text: "One", final: false });
    lines = addLine(lines, {
      who: "tool",
      id: "c1",
      name: "inbox",
      args: "",
      state: "done",
      ms: 120,
      result: "{}",
      chars: 2,
    });
    expect(lines.map((l) => (l.who === "tool" ? `tool:${l.state}` : `${l.who}:${l.text}`))).toEqual(
      ["voice:Let me check", "tool:done", "voice:One"],
    );
  });
});

describe("the debug record", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kodel-voice-rec-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("voice_record_keeps_events_redacted_audio_as_sizes_and_both_tracks_as_wav", async () => {
    const { openVoiceRecorder } = await import("../src/voice/recorder");
    let t = 1_000;
    const recorder = await openVoiceRecorder({
      root: dir,
      manager: "a_1/../x",
      now: () => t,
      redact: (text) => text.replace(/sk-live-\d+/g, "[redacted]"),
    });
    const fake = fakeRealtime();
    const engine = openAiVoiceEngine({ apiKey: "k", socket: fake.socket });
    const page = fakeWs();
    const tools: VoiceTool[] = [
      {
        name: "inbox",
        description: "d",
        parameters: { type: "object" },
        run: async () => "sk-live-1 waits",
      },
    ];
    await relayVoice({ ws: page.ws, engine, tools, redact: (x) => x, recorder });
    fake.fire("open");
    t = 1_250;
    page.send({ kind: "binary", data: Buffer.from([1, 0, 2, 0]) });
    fake.server({
      type: "response.output_audio.delta",
      delta: Buffer.from([7, 0, 8, 0, 9, 0]).toString("base64"),
    });
    fake.server({
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "c", name: "inbox", arguments: "{}" },
    });
    await tick();
    page.send({ kind: "text", text: '{"type":"stop"}' });
    await recorder.close();

    // The folder's name keeps no path of the manager's id.
    expect(recorder.dir.startsWith(dir)).toBe(true);
    expect(recorder.dir).not.toContain("..");
    const lines = (await readFile(join(recorder.dir, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const kinds = new Set(lines.map((l) => l.kind));
    for (const kind of [
      "provider-out",
      "provider-in",
      "to-page",
      "from-page",
      "tool-output",
      "closed",
    ]) {
      expect(kinds.has(kind)).toBe(true);
    }
    const append = lines.find(
      (l) => l.kind === "provider-out" && l.type === "input_audio_buffer.append",
    );
    expect(append).toMatchObject({ t: 250, audio_bytes: 4 });
    expect(append).not.toHaveProperty("audio");
    const delta = lines.find((l) => l.type === "response.output_audio.delta");
    expect(delta).toMatchObject({ delta_bytes: 6 });
    const output = lines.find((l) => l.kind === "tool-output");
    expect(output?.output).toBe("[redacted] waits");

    const person = await readFile(join(recorder.dir, "person.wav"));
    const voice = await readFile(join(recorder.dir, "voice.wav"));
    expect(person.subarray(0, 4).toString()).toBe("RIFF");
    expect(person.readUInt32LE(24)).toBe(24_000);
    expect(person.readUInt32LE(40)).toBe(4);
    expect([...person.subarray(44)]).toEqual([1, 0, 2, 0]);
    expect(voice.readUInt32LE(40)).toBe(6);
    // Only the node's user reads a record: the audio is not redacted.
    for (const name of ["events.jsonl", "person.wav", "voice.wav"]) {
      expect((await stat(join(recorder.dir, name))).mode & 0o777).toBe(0o600);
    }
    expect([...voice.subarray(44)]).toEqual([7, 0, 8, 0, 9, 0]);
  });
});

describe("the language and the noise", () => {
  test("voice_instructions_name_the_language_and_forbid_answering_noise", () => {
    const ru = voiceInstructions("ru");
    expect(ru).toContain("Always speak Russian");
    expect(ru).toContain("is not a question: say nothing at all");
    expect(ru).toContain("never speak first");
    expect(voiceInstructions("zz")).toContain("Always speak zz");
  });

  test("voice_language_goes_to_the_instructions_and_the_transcription", async () => {
    const fake = fakeRealtime();
    const engine = openAiVoiceEngine({ apiKey: "k", socket: fake.socket });
    await relayVoice({ ws: fakeWs().ws, engine, tools: [], redact: (t) => t, language: "ru" });
    fake.fire("open");
    const setup = fake.sent[0] as {
      session: { instructions: string; audio: Record<string, unknown> };
    };
    expect(setup.session.instructions).toContain("Always speak Russian");
    expect(setup.session.audio).toMatchObject({ input: { transcription: { language: "ru" } } });
  });
});
