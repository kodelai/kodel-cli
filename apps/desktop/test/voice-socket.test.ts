import "./setup-window.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { VoiceMessage } from "../src/bridge.ts";
import { base64Of, bytesOf, IpcVoiceSocket, type VoiceBridge } from "../src/node/voice-socket.ts";

beforeEach(() => mockIPC(() => undefined));
afterEach(() => clearMocks());

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Delivers `message` as Rust does: through the channel's callback, with its index. */
function deliver(channel: Channel<VoiceMessage>, index: number, message: VoiceMessage) {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { runCallback(id: number, d: unknown): void } }
  ).__TAURI_INTERNALS__;
  internals?.runCallback(channel.id, { message, index });
}

/** A bridge whose open resolves when the test says, and that keeps what was sent and closed. */
function fakeBridge() {
  let channel: Channel<VoiceMessage> | undefined;
  let answer: { ok: (id: number) => void; no: (e: unknown) => void } | undefined;
  const sent: unknown[] = [];
  const closed: number[] = [];
  const calls: VoiceBridge = {
    voiceOpen: (path, c) => {
      expect(path).toBe("/v1/managers/m1/voice");
      channel = c;
      return new Promise<number>((ok, no) => {
        answer = { ok, no };
      });
    },
    voiceSend: async (id, message) => {
      sent.push({ id, ...message });
    },
    voiceClose: async (id) => {
      closed.push(id);
    },
  };
  return {
    calls,
    sent,
    closed,
    channel: () => channel as Channel<VoiceMessage>,
    open: (id: number) => answer?.ok(id),
    refuse: () => answer?.no({ code: "NODE_UNREACHABLE", message: "no voice" }),
  };
}

test("voice_desktop_socket_opens_then_delivers_text_and_audio_in_order", async () => {
  const fake = fakeBridge();
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  const seen: unknown[] = [];
  socket.onopen = () => seen.push("open");
  socket.onmessage = (e) => seen.push(e.data);
  expect(socket.readyState).toBe(0);
  // A message that comes before the open is answered waits for `onopen`, as a browser's would.
  deliver(fake.channel(), 0, { kind: "text", text: '{"type":"ready"}' });
  await tick();
  expect(seen).toEqual([]);
  fake.open(7);
  await tick();
  expect(socket.readyState).toBe(1);
  deliver(fake.channel(), 1, { kind: "audio", data: base64Of(new Uint8Array([1, 2, 3]).buffer) });
  await tick();
  expect(seen[0]).toBe("open");
  expect(seen[1]).toBe('{"type":"ready"}');
  expect(new Uint8Array(seen[2] as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
  // What the screen sends goes to its voice: text as it is, audio as base64.
  socket.send('{"type":"stop"}');
  socket.send(new Uint8Array([4, 5]).buffer);
  await tick();
  expect(fake.sent).toEqual([
    { id: 7, text: '{"type":"stop"}' },
    { id: 7, audio: base64Of(new Uint8Array([4, 5]).buffer) },
  ]);
});

test("voice_desktop_socket_closes_through_rust_and_says_the_node_s_code", async () => {
  const fake = fakeBridge();
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  let code = 0;
  socket.onclose = (e) => {
    code = e.code;
  };
  fake.open(3);
  await tick();
  socket.close();
  expect(socket.readyState).toBe(2);
  expect(fake.closed).toEqual([3]);
  // Nothing is sent once it is closing.
  socket.send("late");
  deliver(fake.channel(), 0, { kind: "closed", code: 1000 });
  await tick();
  expect(socket.readyState).toBe(3);
  expect(code).toBe(1000);
  expect(fake.sent).toEqual([]);
});

test("voice_desktop_socket_closed_before_it_opened_closes_the_voice_once_open", async () => {
  const fake = fakeBridge();
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  let opened = false;
  socket.onopen = () => {
    opened = true;
  };
  socket.close();
  fake.open(5);
  await tick();
  expect(opened).toBe(false);
  expect(fake.closed).toEqual([5]);
});

test("voice_desktop_socket_a_refused_open_is_a_close_without_an_open", async () => {
  const fake = fakeBridge();
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  let code = 0;
  let opened = false;
  socket.onopen = () => {
    opened = true;
  };
  socket.onclose = (e) => {
    code = e.code;
  };
  fake.refuse();
  await tick();
  expect(opened).toBe(false);
  // The screen reads 1006 before an open as "the node did not open the voice".
  expect(code).toBe(1006);
  expect(socket.readyState).toBe(3);
});

test("voice_desktop_base64_round_trips_long_audio", () => {
  const bytes = new Uint8Array(100_000).map((_, i) => i % 256);
  expect(new Uint8Array(bytesOf(base64Of(bytes.buffer)))).toEqual(bytes);
});
