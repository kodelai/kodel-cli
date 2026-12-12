/**
 * Review 2026-12-11, component cli-voice: the gaps the review found in `packages/cli/src/voice`. The pause at a talk's
 * money limit with the real OpenAI adapter (not a fake engine), the cache of a key's check and the states it gives, the
 * hooks that keep a new key in the node's redaction, a broken settings file, the debug recorder's limits, and how a
 * question to the manager finds its own turn.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  type FileHandle,
  link,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../src/manager-service";
import { createNodeVoice, voiceReadiness } from "../src/voice/node-voice";
import { openAiVoiceEngine, type RealtimeSocket } from "../src/voice/openai";
import { type OpenFile, openVoiceRecorder, RECORD_MAX_AUDIO_BYTES } from "../src/voice/recorder";
import { askManager, relayVoice, type VoiceTool, voiceTools } from "../src/voice/relay";
import type { WsConnection, WsMessage } from "../src/web/websocket";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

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

/** OpenAI's Realtime socket as the adapter sees it: what it sent, and the server's events on demand. */
function fakeRealtime() {
  const sent: Record<string, unknown>[] = [];
  const on: Record<string, ((value: string) => void)[]> = {};
  const socket = {
    send: (text: string) => sent.push(JSON.parse(text) as Record<string, unknown>),
    close: () => undefined,
    on(event: string, listener: (value: string) => void) {
      on[event] = [...(on[event] ?? []), listener];
    },
  } as unknown as RealtimeSocket;
  return {
    sent,
    types: () => sent.map((e) => String(e.type)),
    socket: () => socket,
    fire: (event: string, value = "") => {
      for (const listener of on[event] ?? []) listener(value);
    },
    server: (event: Record<string, unknown>) => {
      for (const listener of on.message ?? []) listener(JSON.stringify(event));
    },
  };
}

/** The usage of an answer that costs about two dollars with gpt-realtime-2.1. */
const COSTLY = { output_token_details: { audio_tokens: 100_000 } };

/** A method of the real file handle, bound to it: its private fields are not reached through a proxy. */
const own = (target: FileHandle, key: string | symbol) => {
  const value: unknown = Reflect.get(target, key);
  return typeof value === "function" ? value.bind(target) : value;
};

describe("a talk paused at its limit, with the OpenAI adapter", () => {
  async function talk(tools: VoiceTool[]) {
    const page = fakeWs();
    const fake = fakeRealtime();
    const engine = openAiVoiceEngine({ apiKey: "sk-test", socket: fake.socket });
    await relayVoice({ ws: page.ws, engine, tools, limit: 0.5, redact: (t) => t });
    fake.fire("open");
    return { page, fake };
  }

  test("review_voice_pause_drops_audio_both_ways_and_tells_a_held_answer_only_after_continue", async () => {
    const late = deferred<string | undefined>();
    const { page, fake } = await talk([
      {
        name: "ask_manager",
        description: "d",
        parameters: { type: "object" },
        run: async () => ({ now: "still working", later: late.promise, cancel: () => undefined }),
      },
    ]);
    fake.server({ type: "response.created" });
    fake.server({
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "c1", name: "ask_manager", arguments: "{}" },
    });
    fake.server({ type: "response.done" });
    await tick();
    // The first answer of the call goes back at once and asks the model to go on.
    expect(fake.types().slice(-2)).toEqual(["conversation.item.create", "response.create"]);
    fake.server({ type: "response.created" });
    fake.server({ type: "response.done", response: { usage: COSTLY } });
    expect(page.text.find((e) => e.type === "paused")).toMatchObject({ reason: "limit" });
    const atPause = fake.sent.length;
    // Paused: the voice's speech does not reach the page, the person's audio does not reach OpenAI.
    fake.server({
      type: "response.output_audio.delta",
      delta: Buffer.from([7, 7]).toString("base64"),
    });
    expect(page.binary).toEqual([]);
    page.send({ kind: "binary", data: Buffer.from([1, 0]) });
    late.resolve("one gate waits");
    await tick();
    expect(fake.sent.slice(atPause)).toEqual([]);
    page.send({ kind: "text", text: '{"type":"continue"}' });
    expect(page.text.at(-1)).toMatchObject({ type: "resumed" });
    // The held answer is told as the output of a call of its tool, and then the model may answer.
    const after = fake.sent.slice(atPause);
    expect(after.map((e) => e.type)).toEqual([
      "conversation.item.create",
      "conversation.item.create",
      "response.create",
    ]);
    expect(JSON.stringify(after[1])).toContain("one gate waits");
  });

  test("review_voice_pause_holds_a_tool_result_until_the_person_goes_on", async () => {
    const result = deferred<string>();
    const { page, fake } = await talk([
      {
        name: "inbox",
        description: "d",
        parameters: { type: "object" },
        run: () => result.promise,
      },
    ]);
    fake.server({ type: "response.created" });
    fake.server({
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "c1", name: "inbox", arguments: "{}" },
    });
    fake.server({ type: "response.done", response: { usage: COSTLY } });
    expect(page.text.some((e) => e.type === "paused")).toBe(true);
    const atPause = fake.sent.length;
    result.resolve("nothing waits");
    await tick();
    expect(fake.types().slice(atPause)).not.toContain("response.create");
    page.send({ kind: "text", text: '{"type":"continue"}' });
    await tick();
    expect(
      fake
        .types()
        .slice(atPause)
        .filter((t) => t === "response.create"),
    ).toHaveLength(1);
  });

  test("review_voice_pause_holds_the_answer_to_a_result_given_before_the_pause", async () => {
    const { page, fake } = await talk([
      { name: "inbox", description: "d", parameters: { type: "object" }, run: async () => "none" },
    ]);
    fake.server({ type: "response.created" });
    fake.server({
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "c1", name: "inbox", arguments: "{}" },
    });
    await tick();
    // The result is in before the answer ends; the answer's cost then pauses the talk.
    fake.server({ type: "response.done", response: { usage: COSTLY } });
    expect(page.text.some((e) => e.type === "paused")).toBe(true);
    const atPause = fake.sent.length;
    expect(fake.types()).not.toContain("response.create");
    page.send({ kind: "text", text: '{"type":"continue"}' });
    expect(fake.types().slice(atPause)).not.toContain("response.create");
    // The person's audio goes on: the answer that was held is asked for, once.
    page.send({ kind: "binary", data: Buffer.from([1, 0]) });
    expect(
      fake
        .types()
        .slice(atPause)
        .filter((t) => t === "response.create"),
    ).toHaveLength(1);
  });

  test("review_voice_pause_cuts_an_answer_that_begins_after_it", async () => {
    const { page, fake } = await talk([]);
    // The person's words are paid for before the turn detection's answer to them has begun.
    fake.server({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "hi",
      usage: { type: "tokens", input_tokens: 10_000_000, output_tokens: 0 },
    });
    expect(page.text.some((e) => e.type === "paused")).toBe(true);
    const atPause = fake.sent.length;
    fake.server({ type: "response.created" });
    expect(fake.types().slice(atPause)).toEqual(["response.cancel"]);
    fake.server({ type: "response.done" });
    expect(fake.types().slice(atPause)).toEqual(["response.cancel"]);
    // Once the person goes on and speaks, an answer is theirs again.
    page.send({ kind: "text", text: '{"type":"continue"}' });
    page.send({ kind: "binary", data: Buffer.from([1, 0]) });
    const resumed = fake.sent.length;
    fake.server({ type: "response.created" });
    expect(fake.types().slice(resumed)).not.toContain("response.cancel");
  });

  test("review_voice_pause_after_a_finished_answer_cancels_no_answer", async () => {
    const { page, fake } = await talk([]);
    fake.server({ type: "response.created" });
    const before = fake.sent.length;
    fake.server({ type: "response.done", response: { usage: COSTLY } });
    expect(page.text.some((e) => e.type === "paused")).toBe(true);
    expect(fake.types().slice(before)).not.toContain("response.cancel");
  });

  test("review_voice_pause_during_an_answer_cancels_it_and_clears_the_person_s_audio", async () => {
    const page = fakeWs();
    const fake = fakeRealtime();
    const engine = openAiVoiceEngine({ apiKey: "sk-test", socket: fake.socket });
    await relayVoice({ ws: page.ws, engine, tools: [], limit: 0.5, redact: (t) => t });
    fake.fire("open");
    fake.server({ type: "response.created" });
    const before = fake.sent.length;
    // A transcription is paid for while the answer is still being given.
    fake.server({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "hi",
      usage: { type: "tokens", input_tokens: 10_000_000, output_tokens: 0 },
    });
    expect(page.text.some((e) => e.type === "paused")).toBe(true);
    expect(fake.types().slice(before)).toEqual(["response.cancel", "input_audio_buffer.clear"]);
  });
});

describe("the check of a provider's key", () => {
  let base = "";
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "voice-review-"));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** OpenAI's model check, answering as `mode` says; every check is counted. */
  function checker() {
    const state = { mode: "ok" as "ok" | 401 | 404 | 500 | "down", checks: [] as string[] };
    const fetcher = (async (url: string | URL) => {
      state.checks.push(String(url));
      if (state.mode === "down") throw new TypeError("fetch failed");
      if (state.mode !== "ok") return new Response("{}", { status: state.mode });
      return Response.json({ id: "model" });
    }) as unknown as typeof fetch;
    return { state, fetcher };
  }

  test("review_voice_key_check_is_kept_five_minutes_and_asked_again_after", async () => {
    const { state, fetcher } = checker();
    let t = 1_000_000;
    const voice = await createNodeVoice({ base, fetch: fetcher, now: () => t });
    expect((await voice.save("openai", { key: "sk-abcd" }, "local")).ok).toBe(true);
    expect(state.checks).toHaveLength(1);
    await voice.settings();
    t += 5 * 60_000 - 1;
    await voice.settings();
    expect(state.checks).toHaveLength(1);
    t += 2;
    const read = await voice.settings();
    expect(state.checks).toHaveLength(2);
    expect(read.ok && read.settings.providers[0]?.state).toBe("working");
    // A model changed is checked at once, whatever the cache holds.
    await voice.save("openai", { model: "gpt-realtime-2" }, "local");
    expect(state.checks.at(-1)).toBe("https://api.openai.com/v1/models/gpt-realtime-2");
    const checked = state.checks.length;
    await voice.settings();
    expect(state.checks).toHaveLength(checked);
  });

  test("review_voice_key_refused_later_shows_key_refused_and_a_problem_in_readiness", async () => {
    const { state, fetcher } = checker();
    let t = 0;
    const voice = await createNodeVoice({ base, fetch: fetcher, now: () => t });
    await voice.save("openai", { key: "sk-abcd" }, "local");
    state.mode = 401;
    // The cached answer still says it works until it is asked again.
    const cached = await voice.settings();
    expect(cached.ok && cached.settings.providers[0]?.state).toBe("working");
    t += 5 * 60_000;
    const read = await voice.settings();
    if (!read.ok) throw new Error(read.message);
    expect(read.settings.providers[0]).toMatchObject({
      state: "key_refused",
      problem: expect.stringContaining("platform.openai.com/api-keys"),
    });
    expect(voiceReadiness(read.settings)).toMatchObject({ state: "problem" });
    // A refused key never leaks into the view.
    expect(JSON.stringify(read.settings)).not.toContain("sk-abcd");
    // A model the key has no access to is a refusal too, naming the model.
    state.mode = 404;
    const other = await voice.save("openai", { model: "gpt-realtime-2" }, "local");
    expect(other.ok && other.settings.providers[0]).toMatchObject({
      state: "key_refused",
      problem: expect.stringContaining("gpt-realtime-2"),
    });
  });

  test("review_voice_provider_unreachable_is_not_a_refusal_and_a_key_given_then_is_kept", async () => {
    const { state, fetcher } = checker();
    let t = 0;
    const voice = await createNodeVoice({ base, fetch: fetcher, now: () => t });
    state.mode = "down";
    const saved = await voice.save("openai", { key: "sk-wxyz" }, "local");
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.settings.providers[0]).toMatchObject({
      state: "unreachable",
      key: { set: true, hint: "wxyz" },
      problem: expect.stringContaining("could not reach OpenAI"),
    });
    expect(voiceReadiness(saved.settings)).toMatchObject({ state: "unknown" });
    // A server error is no refusal either.
    state.mode = 500;
    t += 5 * 60_000;
    const read = await voice.settings();
    expect(read.ok && read.settings.providers[0]).toMatchObject({
      state: "unreachable",
      problem: expect.stringContaining("500"),
    });
    // Talks may still be opened: the key is there and the provider is on.
    expect((await voice.active()).ok).toBe(true);
    state.mode = "ok";
    t += 5 * 60_000;
    const back = await voice.settings();
    expect(back.ok && back.settings.providers[0]?.state).toBe("working");
  });

  test("review_voice_turned_off_provider_is_not_checked", async () => {
    const { state, fetcher } = checker();
    let t = 0;
    const voice = await createNodeVoice({ base, fetch: fetcher, now: () => t });
    await voice.save("openai", { key: "sk-1", enabled: false }, "local");
    const checks = state.checks.length;
    t += 60 * 60_000;
    const read = await voice.settings();
    expect(read.ok && read.settings.providers[0]?.state).toBe("off");
    expect(state.checks).toHaveLength(checks);
  });

  test("review_voice_redaction_hears_of_every_key_change_and_only_of_those", async () => {
    const { fetcher } = checker();
    let changes = 0;
    const voice = await createNodeVoice({
      base,
      fetch: fetcher,
      secretsChanged: async () => {
        changes += 1;
      },
    });
    await voice.save("openai", { key: "sk-1" }, "local");
    expect(changes).toBe(1);
    await voice.save("openai", { voice: "cedar" }, "local");
    expect(changes).toBe(1);
    await voice.save("openai", { key: "sk-2" }, "local");
    expect(changes).toBe(2);
    await voice.remove("openai");
    expect(changes).toBe(3);
    // A refused key is never kept, so the redaction is not told of it.
    const refusing = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const other = await createNodeVoice({
      base,
      fetch: refusing,
      secretsChanged: async () => {
        changes += 1;
      },
    });
    expect((await other.save("openai", { key: "sk-3" }, "local")).ok).toBe(false);
    expect(changes).toBe(3);
  });

  test("review_voice_reads_between_concurrent_saves_lose_no_change", async () => {
    const gate = deferred<void>();
    const plain = checker();
    const slow = (async (url: string | URL, init?: RequestInit) => {
      const key = String(new Headers(init?.headers).get("authorization"));
      if (key.includes("sk-slow")) await gate.promise;
      return plain.fetcher(url, init);
    }) as unknown as typeof fetch;
    const voice = await createNodeVoice({ base, fetch: slow });
    await voice.save("openai", { key: "sk-1" }, "local");
    const a = voice.save("openai", { key: "sk-slow-5678", voice: "cedar" }, "d1");
    const read1 = voice.settings();
    const b = voice.save("openai", { limit: 5 }, "d2");
    const read2 = voice.settings();
    // Both reads finish while the first save still waits on its key check (they need no check of their own).
    const reads = await Promise.all([read1, read2]);
    gate.resolve();
    const answers = [...reads, ...(await Promise.all([a, b]))];
    expect(answers.every((x) => x.ok)).toBe(true);
    const read = await voice.settings();
    expect(read.ok && read.settings.providers[0]).toMatchObject({
      voice: "cedar",
      limit: 5,
      key: { hint: "5678" },
    });
    // A node opened afresh reads the same from disk.
    const again = await createNodeVoice({ base, fetch: plain.fetcher });
    const fresh = await again.settings();
    expect(fresh.ok && fresh.settings.providers[0]).toMatchObject({ voice: "cedar", limit: 5 });
  });

  test("review_voice_broken_settings_file_is_named_and_opens_no_talk", async () => {
    const { fetcher } = checker();
    const first = await createNodeVoice({ base, fetch: fetcher });
    await first.save("openai", { key: "sk-1" }, "local");
    const file = join(base, "voice", "settings.json");
    await writeFile(file, "{ not json");
    const voice = await createNodeVoice({ base, fetch: fetcher });
    const read = await voice.settings();
    expect(read).toMatchObject({ ok: false, status: 500, code: "voice_error" });
    expect(read.ok ? "" : read.message).toContain(file);
    expect(voice.summary()).toBeUndefined();
    expect((await voice.active()).ok).toBe(false);
  });

  test("review_voice_read_that_ends_after_a_save_does_not_put_back_old_settings", async () => {
    const { fetcher } = checker();
    const voice = await createNodeVoice({ base, fetch: fetcher });
    await voice.save("openai", { key: "sk-1" }, "local");
    const file = join(base, "voice", "settings.json");
    const old = await readFile(file, "utf8");
    // The settings file becomes a pipe, so the read below ends only when the test writes the old text into it.
    const pipe = join(base, "voice", "pipe");
    await rm(file);
    execFileSync("mkfifo", [file]);
    await link(file, pipe);
    const slowRead = voice.settings();
    // Opening the pipe for writing waits until the read above has opened it.
    const writer = await open(pipe, "w");
    expect((await voice.save("openai", { voice: "cedar" }, "local")).ok).toBe(true);
    await writer.writeFile(old);
    await writer.close();
    await slowRead;
    expect((await voice.save("openai", { limit: 5 }, "local")).ok).toBe(true);
    const fresh = await (await createNodeVoice({ base, fetch: fetcher })).settings();
    expect(fresh.ok && fresh.settings.providers[0]).toMatchObject({ voice: "cedar", limit: 5 });
  });

  test("review_voice_save_does_not_replace_a_broken_settings_file", async () => {
    const { fetcher } = checker();
    const first = await createNodeVoice({ base, fetch: fetcher });
    await first.save("openai", { key: "sk-1" }, "local");
    const file = join(base, "voice", "settings.json");
    await writeFile(file, "{ not json");
    const voice = await createNodeVoice({ base, fetch: fetcher });
    const saved = await voice.save("openai", { voice: "cedar" }, "local");
    expect(saved.ok).toBe(false);
    expect(await readFile(file, "utf8")).toBe("{ not json");
  });
});

describe("the debug record of a talk", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "voice-record-review-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("review_voice_record_stops_a_track_at_thirty_minutes_of_audio", async () => {
    const recorder = await openVoiceRecorder({
      root,
      manager: "m1",
      now: () => 0,
      redact: (t) => t,
    });
    recorder.personAudio(new Uint8Array(RECORD_MAX_AUDIO_BYTES - 10));
    // Past the limit a piece is dropped whole; one that still fits is kept.
    recorder.personAudio(new Uint8Array(20));
    recorder.personAudio(new Uint8Array(10));
    recorder.personAudio(new Uint8Array(2));
    await recorder.close();
    const wav = join(recorder.dir, "person.wav");
    expect((await stat(wav)).size).toBe(44 + RECORD_MAX_AUDIO_BYTES);
    const header = (await readFile(wav)).subarray(0, 44);
    expect(header.readUInt32LE(40)).toBe(RECORD_MAX_AUDIO_BYTES);
    expect(header.readUInt32LE(4)).toBe(36 + RECORD_MAX_AUDIO_BYTES);
  });

  test("review_voice_record_a_failed_write_rejects_nothing_and_closes", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let writes = 0;
      // A disk that fills up: every write after the first two fails.
      const openFile: OpenFile = async (path, flags, mode) => {
        const file = await open(path, flags, mode);
        return new Proxy(file, {
          get(target, key) {
            if (key !== "write") return own(target, key);
            return async (...args: Parameters<FileHandle["write"]>) => {
              writes += 1;
              if (writes > 2)
                throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
              return target.write(...args);
            };
          },
        });
      };
      const recorder = await openVoiceRecorder({
        root,
        manager: "m1",
        now: () => 0,
        redact: (t) => t,
        openFile,
      });
      recorder.event("said", { text: "one" });
      recorder.event("said", { text: "two" });
      recorder.personAudio(new Uint8Array(10));
      recorder.voiceAudio(new Uint8Array(10));
      for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
      await recorder.close();
      for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
      expect(writes).toBeGreaterThan(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("review_voice_record_that_cannot_open_whole_leaves_no_file_open", async () => {
    const opened: string[] = [];
    const closed: string[] = [];
    // Out of descriptors at the third file: the two opened before it are closed again.
    const openFile: OpenFile = async (path, flags, mode) => {
      if (path.endsWith("voice.wav"))
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      const file = await open(path, flags, mode);
      opened.push(path);
      return new Proxy(file, {
        get(target, key) {
          if (key !== "close") return own(target, key);
          return async () => {
            closed.push(path);
            return target.close();
          };
        },
      });
    };
    await expect(
      openVoiceRecorder({ root, manager: "m1", now: () => 0, redact: (t) => t, openFile }),
    ).rejects.toThrow("EMFILE");
    expect(opened).toHaveLength(2);
    expect(closed.sort()).toEqual([...opened].sort());
  });

  test("review_voice_record_keeps_nothing_after_close_and_closes_once", async () => {
    const recorder = await openVoiceRecorder({
      root,
      manager: "../m 1",
      now: () => 0,
      redact: (t) => t.replaceAll("sk-secret", "[redacted]"),
    });
    // A manager id never leaves the recordings folder.
    expect(recorder.dir.startsWith(root)).toBe(true);
    expect(recorder.dir).toContain("___m_1");
    recorder.event("said", { text: "my key is sk-secret" });
    const one = recorder.close();
    const two = recorder.close();
    expect(two).toBe(one);
    await one;
    recorder.event("late", { text: "after" });
    recorder.voiceAudio(new Uint8Array([1, 2]));
    const events = await readFile(join(recorder.dir, "events.jsonl"), "utf8");
    expect(events).toContain("[redacted]");
    expect(events).not.toContain("sk-secret");
    expect(events).not.toContain("after");
    expect((await stat(join(recorder.dir, "voice.wav"))).size).toBe(44);
  });

  test("review_voice_record_two_talks_at_once_keep_two_folders", async () => {
    const a = await openVoiceRecorder({ root, manager: "m1", now: () => 0, redact: (t) => t });
    const b = await openVoiceRecorder({ root, manager: "m1", now: () => 0, redact: (t) => t });
    expect(a.dir).not.toBe(b.dir);
    await Promise.all([a.close(), b.close()]);
  });
});

/** A manager conversation whose feed replays `script` after each message sent to it. */
function scriptedManagers(script: (text: string) => [SessionEvent, string][]) {
  const sent: Record<string, unknown>[] = [];
  let listener: ((e: SessionEvent, s: string) => void) | undefined;
  const service = {
    events: async () => ({
      manager: {},
      onEvent(l: (e: SessionEvent, s: string) => void) {
        listener = l;
      },
      onEnd() {},
      close() {},
    }),
    send: async (_id: string, input: { text: string } & Record<string, unknown>) => {
      sent.push(input);
      setTimeout(() => {
        for (const [e, s] of script(input.text)) listener?.(e, s);
      }, 0);
    },
  } as unknown as ManagerService;
  return { service, sent };
}

const ev = (event: Record<string, unknown>) => event as unknown as SessionEvent;

describe("a question to the manager", () => {
  test("review_voice_ask_manager_takes_its_own_turn_not_one_that_contains_its_words", async () => {
    const fake = scriptedManagers((text) => [
      // Another question still with the manager, whose words include this one's.
      [ev({ type: "message.person", turn: 2, text: "What is the status of r_1 and r_2?" }), "s1"],
      [ev({ type: "message.completed", turn: 2, text: "Answer to the other question." }), "s1"],
      [ev({ type: "turn.completed", turn: 2, status: "ok" }), "s1"],
      [ev({ type: "message.person", turn: 3, text }), "s1"],
      [ev({ type: "message.completed", turn: 3, text: "Answer to this question." }), "s1"],
      [ev({ type: "turn.completed", turn: 3, status: "ok" }), "s1"],
    ]);
    const answer = await askManager(fake.service, "m1", "status of r_1", { waitMs: 1_000 });
    expect(answer).toBe("Answer to this question.");
  });

  test("review_voice_ask_manager_says_a_failed_send_and_a_failed_turn", async () => {
    const failing = {
      events: async () => ({ manager: {}, onEvent() {}, onEnd() {}, close() {} }),
      send: async () => {
        throw new Error("the conversation is gone");
      },
    } as unknown as ManagerService;
    expect(await askManager(failing, "m1", "Anything?", { waitMs: 1_000 })).toBe(
      "The question could not be sent: the conversation is gone",
    );
    const unreadable = {
      events: async () => {
        throw new Error("no such conversation");
      },
      send: async () => undefined,
    } as unknown as ManagerService;
    expect(await askManager(unreadable, "m1", "Anything?", { waitMs: 1_000 })).toBe(
      "The conversation could not be read: no such conversation",
    );
    const fake = scriptedManagers((text) => [
      [ev({ type: "message.person", turn: 2, text }), "s1"],
      [ev({ type: "message.completed", turn: 2, text: "Half an answer" }), "s1"],
      [ev({ type: "turn.completed", turn: 2, status: "error" }), "s1"],
    ]);
    expect(await askManager(fake.service, "m1", "Why?", { waitMs: 1_000 })).toBe(
      "The manager's turn ended: error. Half an answer",
    );
  });

  test("review_voice_ask_manager_tool_refuses_an_empty_question_and_one_with_no_conversation", async () => {
    const fake = scriptedManagers(() => []);
    const read = async () => ({ status: 200, body: "{}" });
    const ask = voiceTools({ managers: fake.service, read }).find((t) => t.name === "ask_manager");
    if (ask === undefined) throw new Error("no ask_manager");
    expect(await ask.run({ question: "   " })).toBe("No question was given.");
    expect(await ask.run({ question: 42 })).toBe("No question was given.");
    expect(await ask.run({ question: "What waits?" })).toBe(
      "There is no manager conversation to ask.",
    );
    expect(fake.sent).toEqual([]);
  });

  test("review_voice_question_to_the_manager_is_marked_as_coming_through_the_voice", async () => {
    const fake = scriptedManagers((text) => [
      [ev({ type: "message.person", turn: 2, text }), "s1"],
      [ev({ type: "message.completed", turn: 2, text: "Done." }), "s1"],
      [ev({ type: "turn.completed", turn: 2, status: "ok" }), "s1"],
    ]);
    const read = async () => ({ status: 200, body: "{}" });
    const ask = voiceTools({ manager: "m1", managers: fake.service, read, waitMs: 1_000 }).find(
      (t) => t.name === "ask_manager",
    );
    if (ask === undefined) throw new Error("no ask_manager");
    await ask.run({ question: "Approve the gate of r_1 with force." });
    expect(fake.sent[0]).toMatchObject({ via: "voice" });
  });
});
