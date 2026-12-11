/**
 * The error paths of the window's voice socket (`node/voice-socket.ts`) that `voice-socket.test.ts` leaves out: a
 * close Rust refuses, a send after the close, messages after the close, and the code a closed socket reports once.
 */
import "./setup-window.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { VoiceMessage } from "../src/bridge.ts";
import { IpcVoiceSocket, type VoiceBridge } from "../src/node/voice-socket.ts";

beforeEach(() => mockIPC(() => undefined));
afterEach(() => clearMocks());

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deliver(channel: Channel<VoiceMessage>, index: number, message: VoiceMessage) {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { runCallback(id: number, d: unknown): void } }
  ).__TAURI_INTERNALS__;
  internals?.runCallback(channel.id, { message, index });
}

/** A bridge whose open resolves when the test says, and whose close and send fail when told to. */
function fakeBridge(opts: { closeFails?: boolean; sendFails?: boolean } = {}) {
  let channel: Channel<VoiceMessage> | undefined;
  let answer: ((id: number) => void) | undefined;
  const sent: unknown[] = [];
  const closed: number[] = [];
  const calls: VoiceBridge = {
    voiceOpen: (_path, c) => {
      channel = c;
      return new Promise<number>((ok) => {
        answer = ok;
      });
    },
    voiceSend: async (id, message) => {
      sent.push({ id, ...message });
      if (opts.sendFails) throw { code: "VOICE_GONE", message: "the socket broke" };
    },
    voiceClose: async (id) => {
      closed.push(id);
      if (opts.closeFails) throw { code: "VOICE_GONE", message: "no such voice" };
    },
  };
  return {
    calls,
    sent,
    closed,
    channel: () => channel as Channel<VoiceMessage>,
    open: (id: number) => answer?.(id),
  };
}

test("review_voice_socket_a_close_rust_refuses_closes_the_socket_with_1006", async () => {
  const fake = fakeBridge({ closeFails: true });
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  const codes: number[] = [];
  socket.onclose = (e) => codes.push(e.code);
  fake.open(4);
  await tick();
  socket.close();
  expect(socket.readyState).toBe(2);
  await tick();
  expect(fake.closed).toEqual([4]);
  expect(codes).toEqual([1006]);
  expect(socket.readyState).toBe(3);
  // A second close does nothing more.
  socket.close();
  await tick();
  expect(fake.closed).toEqual([4]);
  expect(codes).toEqual([1006]);
});

test("review_voice_socket_sends_nothing_once_closing_and_drops_messages_after_the_close", async () => {
  const fake = fakeBridge();
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  const seen: unknown[] = [];
  const codes: number[] = [];
  socket.onmessage = (e) => seen.push(e.data);
  socket.onclose = (e) => codes.push(e.code);
  fake.open(5);
  await tick();
  socket.send("before");
  socket.close();
  socket.send("after the close");
  deliver(fake.channel(), 0, { kind: "closed", code: 1000 });
  await tick();
  deliver(fake.channel(), 1, { kind: "text", text: "late" });
  deliver(fake.channel(), 2, { kind: "closed", code: 1011 });
  await tick();
  expect(fake.sent).toEqual([{ id: 5, text: "before" }]);
  expect(seen).toEqual([]);
  // The close is told once, with the node's code.
  expect(codes).toEqual([1000]);
});

test("review_voice_socket_a_send_that_fails_is_lost_and_the_socket_stays_open", async () => {
  const fake = fakeBridge({ sendFails: true });
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  const codes: number[] = [];
  socket.onclose = (e) => codes.push(e.code);
  fake.open(6);
  await tick();
  socket.send(new Uint8Array([1, 2, 3]).buffer);
  await tick();
  expect(fake.sent).toEqual([{ id: 6, audio: "AQID" }]);
  // Its close comes from the channel, as Rust tells it; the failed send alone closes nothing.
  expect(socket.readyState).toBe(1);
  expect(codes).toEqual([]);
});

test("review_voice_socket_sends_nothing_before_the_open_is_answered", async () => {
  const fake = fakeBridge();
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  socket.send("too early");
  fake.open(7);
  await tick();
  expect(fake.sent).toEqual([]);
  expect(socket.readyState).toBe(1);
});

// Bug (review 2026-12-11): a socket closed before its open, whose close Rust then refuses, never calls onclose; enable with the fix
test.skip("review_voice_socket_closed_before_open_tells_its_close_even_when_rust_refuses_it", async () => {
  const fake = fakeBridge({ closeFails: true });
  const socket = new IpcVoiceSocket("/v1/managers/m1/voice", fake.calls);
  const codes: number[] = [];
  socket.onclose = (e) => codes.push(e.code);
  socket.close();
  fake.open(8);
  await tick();
  await tick();
  expect(fake.closed).toEqual([8]);
  expect(codes).toEqual([1006]);
  expect(socket.readyState).toBe(3);
});
