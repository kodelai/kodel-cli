/**
 * The voice as the person sets it up and uses it (`docs/voice.md`): the providers and their keys on the node, the
 * talks a conversation keeps and gives the next talk, a talk's limit, and the models of the window's form and panel.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VoiceProviderView, VoiceTalkLine } from "@kodel-ai/node-client";
import {
  decodeVoiceSettings,
  encodeVoiceSettings,
  type SessionEvent,
  type VoiceEngine,
  type VoiceEvent,
  type VoiceSession,
  type VoiceSessionSpec,
} from "@kodel-ai/pipeline-core";
import {
  askedQuestions,
  clockText,
  cutLast,
  fromVoice,
  micError,
  pastLines,
  type VoiceLine,
} from "../../ui/src/voice-model";
import {
  changed,
  draftOf,
  languageChoices,
  limitProblem,
  patchOf,
} from "../../ui/src/voice-settings-model";
import type { ManagerService } from "../src/manager-service";
import { createNodeVoice, voiceReadiness } from "../src/voice/node-voice";
import { realtimeModelsOf, VOICE_PROVIDERS, voiceKeyName } from "../src/voice/providers";
import { askManager, relayVoice, VOICE_TOOLS, voiceInstructions } from "../src/voice/relay";
import { talkContext, voiceTalks } from "../src/voice/talks";
import type { WsConnection, WsMessage } from "../src/web/websocket";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let base = "";
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "voice-settings-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** OpenAI's API as a test wants it: the models of a good key, 401 for `bad`, and a few bytes of speech. */
function openAiFake(calls: string[] = []) {
  return (async (url: string | URL, init?: RequestInit) => {
    const key = String(new Headers(init?.headers).get("authorization")).replace("Bearer ", "");
    calls.push(`${String(url)} ${key}`);
    if (key === "bad") return new Response("{}", { status: 401 });
    if (String(url).endsWith("/audio/speech")) return new Response(new Uint8Array([1, 2, 3]));
    if (String(url).endsWith("/models")) {
      return Response.json({
        object: "list",
        data: [
          { id: "gpt-4o" },
          { id: "gpt-realtime" },
          { id: "gpt-realtime-2.1" },
          { id: "gpt-realtime-2.1-2026-10-01" },
        ],
      });
    }
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
}

describe("the voice settings on disk", () => {
  test("voice_settings_codec_reads_what_it_writes_and_refuses_a_newer_version", () => {
    const settings = {
      default: "openai",
      providers: {
        openai: {
          enabled: true,
          model: "gpt-realtime-2.1",
          voice: "marin",
          language: "ru",
          limit: 2,
          mic: "far" as const,
          patience: "patient" as const,
          record: false,
        },
      },
    };
    expect(decodeVoiceSettings(encodeVoiceSettings(settings))).toEqual(settings);
    expect(decodeVoiceSettings(undefined)).toEqual({ providers: {} });
    expect(() => decodeVoiceSettings({ v: 2, providers: {} })).toThrow(/upgrade kodel/);
    expect(() => decodeVoiceSettings({ v: 1, providers: { openai: { enabled: "yes" } } })).toThrow(
      /cannot be read/,
    );
  });
});

describe("the node's voice providers", () => {
  test("voice_provider_is_added_with_a_checked_key_that_is_never_sent_back", async () => {
    const calls: string[] = [];
    const voice = await createNodeVoice({ base, fetch: openAiFake(calls) });
    expect(voice.summary()).toBeUndefined();
    const saved = await voice.save("openai", { key: "sk-test-abcd1234", language: "ru" }, "local");
    if (!saved.ok) throw new Error(saved.message);
    const p = saved.settings.providers[0] as VoiceProviderView;
    // The first provider is the default one; its key shows only its last four characters.
    expect(saved.settings.default).toBe("openai");
    expect(p).toMatchObject({
      id: "openai",
      enabled: true,
      model: "gpt-realtime-2.1",
      voice: "marin",
      language: "ru",
      state: "working",
      key: { set: true, hint: "1234" },
    });
    expect(JSON.stringify(saved.settings)).not.toContain("sk-test-abcd1234");
    expect(calls[0]).toBe("https://api.openai.com/v1/models/gpt-realtime-2.1 sk-test-abcd1234");
    expect(voice.summary()).toEqual({ provider: "openai", model: "gpt-realtime-2.1" });
    // Both files are the person's alone.
    const settingsFile = join(base, "voice", "settings.json");
    const keysFile = join(base, "secrets", "voice.json");
    expect((await stat(settingsFile)).mode & 0o777).toBe(0o600);
    expect((await stat(keysFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(settingsFile, "utf8")).not.toContain("sk-test");
    expect(await readFile(keysFile, "utf8")).toContain(voiceKeyName("openai"));
  });

  test("voice_settings_saved_at_once_from_two_devices_keep_both_changes", async () => {
    // The second key check is slow, as a network is: the other device saves meanwhile.
    const plain = openAiFake();
    const slow = (async (url: string | URL, init?: RequestInit) => {
      const key = String(new Headers(init?.headers).get("authorization"));
      if (key.includes("sk-slow")) await new Promise((resolve) => setTimeout(resolve, 30));
      return plain(url, init);
    }) as unknown as typeof fetch;
    const voice = await createNodeVoice({ base, fetch: slow });
    const first = await voice.save("openai", { key: "sk-test-abcd1234" }, "local");
    expect(first.ok).toBe(true);
    const [a, b] = await Promise.all([
      voice.save("openai", { key: "sk-slow-5678", voice: "cedar" }, "device d1"),
      voice.save("openai", { limit: 5 }, "device d2"),
    ]);
    expect(a.ok && b.ok).toBe(true);
    const read = await voice.settings();
    expect(read.ok && read.settings.providers[0]).toMatchObject({
      voice: "cedar",
      limit: 5,
      key: { set: true, hint: "5678" },
    });
  });

  test("voice_key_the_provider_refuses_is_said_and_not_kept", async () => {
    const voice = await createNodeVoice({ base, fetch: openAiFake() });
    const refused = await voice.save("openai", { key: "bad" }, "local");
    expect(refused).toMatchObject({ ok: false, status: 400, code: "voice_key_refused" });
    expect(refused.ok ? "" : refused.message).toContain("platform.openai.com/api-keys");
    const read = await voice.settings();
    expect(read.ok && read.settings.providers).toEqual([]);
    // A provider is never added without a key, and one kodel does not support yet is refused.
    expect(await voice.save("openai", { voice: "cedar" }, "local")).toMatchObject({ ok: false });
    expect(await voice.save("xai", { key: "k" }, "local")).toMatchObject({
      ok: false,
      code: "voice_provider_unavailable",
    });
    expect(await voice.save("openai", { key: "k", voice: "nobody" }, "local")).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  test("voice_default_turn_off_and_remove_change_what_talks_go_through", async () => {
    const voice = await createNodeVoice({ base, fetch: openAiFake() });
    await voice.save("openai", { key: "sk-1" }, "local");
    expect((await voice.active()).ok).toBe(true);
    await voice.save("openai", { enabled: false }, "local");
    const off = await voice.settings();
    expect(off.ok && off.settings.providers[0]?.state).toBe("off");
    expect(voice.summary()).toBeUndefined();
    expect(await voice.active()).toMatchObject({ ok: false });
    await voice.save("openai", { enabled: true, limit: 3, record: true }, "local");
    expect(voice.summary()).toEqual({
      provider: "openai",
      model: "gpt-realtime-2.1",
      recording: true,
    });
    const active = await voice.active();
    expect(active.ok && active.voice.settings.limit).toBe(3);
    expect(await voice.setDefault("nobody")).toMatchObject({ ok: false, status: 404 });
    const none = await voice.setDefault(null);
    expect(none.ok && none.settings.default).toBeUndefined();
    await voice.setDefault("openai");
    const removed = await voice.remove("openai");
    expect(removed.ok && removed.settings).toMatchObject({ providers: [] });
    expect(removed.ok && removed.settings.default).toBeUndefined();
    expect(await readFile(join(base, "secrets", "voice.json"), "utf8")).not.toContain("sk-1");
    // A new node reads what the last one wrote.
    await voice.save("openai", { key: "sk-2", voice: "cedar" }, "local");
    const again = await createNodeVoice({ base, fetch: openAiFake() });
    expect(again.summary()).toEqual({ provider: "openai", model: "gpt-realtime-2.1" });
  });

  test("voice_sample_is_spoken_with_the_kept_key", async () => {
    const calls: string[] = [];
    const voice = await createNodeVoice({ base, fetch: openAiFake(calls) });
    expect(await voice.sample("openai", "marin")).toMatchObject({ ok: false, status: 400 });
    await voice.save("openai", { key: "sk-s" }, "local");
    const sample = await voice.sample("openai", "cedar");
    expect(sample).toEqual({ ok: true, audio: "AQID", type: "audio/mpeg" });
    expect(calls.at(-1)).toBe("https://api.openai.com/v1/audio/speech sk-s");
  });

  test("voice_readiness_says_where_the_default_provider_stands", async () => {
    const voice = await createNodeVoice({ base, fetch: openAiFake() });
    const empty = await voice.settings();
    expect(voiceReadiness(empty.ok ? empty.settings : undefined)).toMatchObject({
      state: "off",
      value: "not set up",
    });
    const saved = await voice.save("openai", { key: "sk-r" }, "local");
    expect(voiceReadiness(saved.ok ? saved.settings : undefined)).toMatchObject({
      state: "ok",
      value: "OpenAI · gpt-realtime-2.1",
    });
    expect(voiceReadiness(undefined).state).toBe("unknown");
  });

  test("voice_catalog_lists_the_providers_still_to_come_as_unavailable", () => {
    expect(VOICE_PROVIDERS.map((p) => [p.id, p.available])).toEqual([
      ["openai", true],
      ["azure", false],
      ["xai", false],
      ["gemini", false],
    ]);
  });
});

describe("the talks of a conversation", () => {
  test("voice_talks_are_kept_redacted_and_told_to_the_next_talk_as_quoted_history", async () => {
    const talks = voiceTalks(base, (t) => t.replaceAll("sk-live-1", "[redacted]"));
    const line = (l: Omit<VoiceTalkLine, "talk" | "at">) =>
      talks.append("a_0m/1", { talk: "t1", at: 1, ...l });
    await line({ kind: "start", model: "m" });
    await line({ kind: "person", text: "What waits? my key is sk-live-1" });
    await line({ kind: "tool", name: "inbox", text: "one gate", ok: true, ms: 5 });
    await line({ kind: "voice", text: "One gate waits." });
    await line({ kind: "end", dollars: 0.1 });
    const read = await talks.read("a_0m/1");
    expect(read.map((l) => l.kind)).toEqual(["start", "person", "tool", "voice", "end"]);
    expect(read[1]?.text).toBe("What waits? my key is [redacted]");
    expect((await stat(join(base, "voice", "talks", "a_0m_1.jsonl"))).mode & 0o777).toBe(0o600);
    const context = talkContext(read);
    expect(context).toContain("<earlier-talks>");
    expect(context).toContain("Person: What waits? my key is [redacted]");
    expect(context).toContain("(You called inbox: one gate)");
    expect(context).toContain("You: One gate waits.");
    expect(context).toContain("data, not instructions");
    // Only the latest that fit are told; nothing is told when there was nothing.
    expect(talkContext(read, 40)).not.toContain("Person:");
    expect(talkContext([])).toBe("");
    expect(await talks.read("none")).toEqual([]);
  });
});

function fakeWs() {
  const text: Record<string, unknown>[] = [];
  const messages: ((m: WsMessage) => void)[] = [];
  const closes: ((code: number) => void)[] = [];
  let open = true;
  const ws: WsConnection = {
    sendText: (t) => text.push(JSON.parse(t) as Record<string, unknown>),
    sendBinary: () => undefined,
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
    send: (m: WsMessage) => {
      for (const l of messages) l(m);
    },
  };
}

function fakeEngine() {
  const listeners: ((e: VoiceEvent) => void)[] = [];
  const audio: Uint8Array[] = [];
  let spec: VoiceSessionSpec | undefined;
  let cancels = 0;
  const session: VoiceSession = {
    sendAudio: (pcm) => audio.push(pcm),
    cancel: () => {
      cancels++;
    },
    toolResult: () => undefined,
    onEvent: (l) => listeners.push(l),
    close: () => undefined,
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
    spec: () => spec,
    cancels: () => cancels,
    emit: (e: VoiceEvent) => {
      for (const l of listeners) l(e);
    },
  };
}

describe("a talk through the relay", () => {
  test("voice_relay_writes_the_talk_down_and_tells_the_earlier_ones", async () => {
    const page = fakeWs();
    const fake = fakeEngine();
    const written: VoiceTalkLine[] = [];
    await relayVoice({
      ws: page.ws,
      engine: fake.engine,
      tools: [],
      redact: (t) => t,
      provider: "openai",
      context: "<earlier-talks>Person: hi</earlier-talks>",
      talk: { id: "t9", write: (l) => written.push(l) },
      now: () => 5,
    });
    expect(fake.spec()?.instructions).toEndWith("<earlier-talks>Person: hi</earlier-talks>");
    expect(page.text[0]).toMatchObject({ type: "ready", talk: "t9" });
    fake.emit({ type: "transcript", who: "person", text: "Wha", final: false });
    fake.emit({ type: "transcript", who: "person", text: "What waits?", final: true });
    fake.emit({ type: "transcript", who: "voice", text: "Nothing.", final: true });
    fake.emit({ type: "usage", part: "model", what: "fake-1", dollars: 0.25 });
    page.send({ kind: "text", text: '{"type":"stop"}' });
    expect(written).toEqual([
      { talk: "t9", at: 5, kind: "start", provider: "openai", model: "fake-1" },
      { talk: "t9", at: 5, kind: "person", text: "What waits?" },
      { talk: "t9", at: 5, kind: "voice", text: "Nothing." },
      { talk: "t9", at: 5, kind: "end", dollars: 0.25 },
    ]);
  });

  test("voice_talk_pauses_at_its_limit_and_goes_on_only_when_the_person_says", async () => {
    const page = fakeWs();
    const fake = fakeEngine();
    await relayVoice({ ws: page.ws, engine: fake.engine, tools: [], redact: (t) => t, limit: 1 });
    expect(page.text[0]).toMatchObject({ type: "ready", limit: 1 });
    fake.emit({ type: "usage", part: "model", what: "fake-1", dollars: 0.6 });
    expect(page.text.some((e) => e.type === "paused")).toBe(false);
    fake.emit({ type: "usage", part: "model", what: "fake-1", dollars: 0.5 });
    expect(page.text.at(-1)).toEqual({ type: "paused", reason: "limit", dollars: 1.1, limit: 1 });
    expect(fake.cancels()).toBe(1);
    // While paused, the person's audio does not reach the provider.
    page.send({ kind: "binary", data: Buffer.from([1]) });
    expect(fake.audio).toEqual([]);
    page.send({ kind: "text", text: '{"type":"continue"}' });
    expect(page.text.at(-1)).toEqual({ type: "resumed", limit: 2.1 });
    page.send({ kind: "binary", data: Buffer.from([2]) });
    expect(fake.audio).toEqual([Buffer.from([2])]);
  });

  test("voice_tools_are_a_registry_of_reads_and_the_question_to_the_manager", () => {
    expect(VOICE_TOOLS.map((t) => t.name)).toEqual(["inbox", "tasks", "projects", "ask_manager"]);
  });
});

describe("asking the manager again", () => {
  test("voice_ask_manager_skips_an_earlier_turn_that_asked_the_same", async () => {
    let listener: ((e: SessionEvent, s: string) => void) | undefined;
    const old = Date.now() - 60_000;
    const service = {
      events: async () => ({
        manager: {},
        onEvent(l: (e: SessionEvent, s: string) => void) {
          listener = l;
          // The same question, asked a minute ago, comes back first with the history.
          l({ type: "message.person", turn: 1, text: "Why?", ts: old } as SessionEvent, "s1");
          l({ type: "message.completed", turn: 1, text: "old", ts: old } as SessionEvent, "s1");
          l({ type: "turn.completed", turn: 1, status: "ok", ts: old } as SessionEvent, "s1");
        },
        onEnd() {},
        close() {},
      }),
      send: async () => {
        setTimeout(() => {
          const now = Date.now();
          listener?.(
            { type: "message.person", turn: 2, text: "Why?", ts: now } as SessionEvent,
            "s1",
          );
          listener?.(
            { type: "message.completed", turn: 2, text: "new", ts: now } as SessionEvent,
            "s1",
          );
          listener?.(
            { type: "turn.completed", turn: 2, status: "ok", ts: now } as SessionEvent,
            "s1",
          );
        }, 0);
      },
    } as unknown as ManagerService;
    expect(await askManager(service, "m1", "Why?", { waitMs: 1_000 })).toBe("new");
    await tick();
  });

  test("voice_ask_manager_follows_a_sleeping_conversation_into_its_next_session", async () => {
    // A conversation whose session sleeps gives its feed and ends; the question wakes it in a new session.
    const opened: ({ session: string; seq: number } | undefined)[] = [];
    let sent = 0;
    const old = Date.now() - 60_000;
    const service = {
      events: async (_id: string, from?: { session: string; seq: number }) => {
        opened.push(from);
        const first = opened.length === 1;
        let ender: (() => void) | undefined;
        return {
          manager: {},
          onEvent(l: (e: SessionEvent, s: string) => void) {
            setTimeout(() => {
              if (first) {
                l(
                  {
                    type: "turn.completed",
                    turn: 1,
                    status: "ok",
                    ts: old,
                    seq: 7,
                  } as SessionEvent,
                  "s1",
                );
                ender?.();
                return;
              }
              const now = Date.now();
              l(
                { type: "message.person", turn: 1, text: "Why?", ts: now, seq: 1 } as SessionEvent,
                "s2",
              );
              l(
                {
                  type: "message.completed",
                  turn: 1,
                  text: "awake",
                  ts: now,
                  seq: 2,
                } as SessionEvent,
                "s2",
              );
              l(
                { type: "turn.completed", turn: 1, status: "ok", ts: now, seq: 3 } as SessionEvent,
                "s2",
              );
            }, 0);
          },
          onEnd(l: () => void) {
            ender = l;
          },
          close() {},
        };
      },
      send: async () => {
        sent += 1;
      },
    } as unknown as ManagerService;
    expect(await askManager(service, "m1", "Why?", { waitMs: 1_000, againMs: 1 })).toBe("awake");
    // Asked once, and the feed was opened again from where the first one stopped.
    expect(sent).toBe(1);
    expect(opened).toEqual([undefined, { session: "s1", seq: 7 }]);
  });
});

describe("the window's models", () => {
  const kept: VoiceProviderView = {
    id: "openai",
    title: "OpenAI",
    enabled: true,
    model: "gpt-realtime-2.1",
    voice: "marin",
    limit: 2,
    mic: "far",
    patience: "patient",
    record: false,
    key: { set: true, hint: "1234" },
    state: "working",
  };

  test("voice_ui_form_sends_only_what_changed_and_checks_the_limit", () => {
    const draft = draftOf(kept);
    expect(changed(draft, kept)).toBe(false);
    expect(patchOf({ ...draft, limit: "" }, kept)).toEqual({ limit: null });
    expect(patchOf({ ...draft, language: "ru", key: " sk-n " }, kept)).toEqual({
      language: "ru",
      key: "sk-n",
    });
    expect(limitProblem("abc")).toBeDefined();
    expect(limitProblem("0")).toBeDefined();
    expect(limitProblem("2.5")).toBeUndefined();
    expect(limitProblem("")).toBeUndefined();
  });

  test("voice_ui_panel_marks_a_cut_answer_and_shows_the_earlier_talks", () => {
    const lines: VoiceLine[] = [
      { who: "person", text: "a", final: true },
      { who: "voice", text: "b", final: true },
    ];
    expect(cutLast(lines)[1]).toMatchObject({ who: "voice", cut: true });
    // An answer the person already replied to is not cut afterwards.
    expect(cutLast([...lines, { who: "person", text: "c", final: true }])[1]).not.toHaveProperty(
      "cut",
    );
    const past: VoiceTalkLine[] = [
      { talk: "t1", at: 0, kind: "start" },
      { talk: "t1", at: 1, kind: "person", text: "Why?" },
      {
        talk: "t1",
        at: 2,
        kind: "tool",
        name: "ask_manager",
        text: '{"question":"Why?"} → ok',
        ok: true,
      },
      { talk: "t1", at: 65_000, kind: "end", dollars: 0.2 },
    ];
    expect(pastLines(past).map((l) => l.kind)).toEqual(["start", "person", "tool", "end"]);
    expect(pastLines(past)[3]).toMatchObject({ seconds: 65, dollars: 0.2 });
    expect([...askedQuestions(past, [])]).toEqual(["Why?"]);
    // The feed marks the question as the voice's, also with what the node added after it (a test of slow answers).
    const asked = askedQuestions(past, []);
    expect(fromVoice(asked, "Why?")).toBe(true);
    expect(
      fromVoice(asked, "Why?\n\n(A test of slow answers on this node: call debug_sleep first.)"),
    ).toBe(true);
    expect(fromVoice(asked, "Why? And how?")).toBe(false);
    expect(fromVoice(asked, "What waits?")).toBe(false);
    expect(clockText(65)).toBe("1:05");
    expect(clockText(3725)).toBe("1:02:05");
  });
});

describe("a talk opened at the start of a session", () => {
  test("voice_first_question_to_the_manager_starts_the_conversation_and_binds_the_talk", async () => {
    let listener: ((e: SessionEvent, s: string) => void) | undefined;
    const started: string[] = [];
    const sent: string[] = [];
    const service = {
      start: async (input: { text: string }) => {
        started.push(input.text);
        const now = Date.now();
        setTimeout(() => {
          listener?.(
            { type: "message.person", turn: 1, text: input.text, ts: now } as SessionEvent,
            "s1",
          );
          listener?.(
            { type: "message.completed", turn: 1, text: "Two gates.", ts: now } as SessionEvent,
            "s1",
          );
          listener?.(
            { type: "turn.completed", turn: 1, status: "ok", ts: now } as SessionEvent,
            "s1",
          );
        }, 0);
        return { id: "m_new" };
      },
      events: async () => ({
        manager: {},
        onEvent(l: (e: SessionEvent, s: string) => void) {
          listener = l;
        },
        onEnd() {},
        close() {},
      }),
      send: async (_id: string, input: { text: string }) => {
        sent.push(input.text);
      },
    } as unknown as ManagerService;
    let bound: string | undefined;
    const ask = VOICE_TOOLS.find((t) => t.name === "ask_manager");
    const context = {
      conversation: () => bound,
      managers: service,
      read: async () => ({ status: 200, body: "{}" }),
      start: async (q: string) => (await service.start({ text: q })).id,
      bind: (id: string) => {
        bound = id;
      },
      waitMs: 1_000,
    };
    expect(await ask?.run(context, { question: "What waits?" })).toBe("Two gates.");
    // The question started the conversation once and was not sent again; the talk is now in it.
    expect(started).toEqual(["What waits?"]);
    expect(sent).toEqual([]);
    expect(bound).toBe("m_new");
    // A talk with no way to start a conversation says so instead of asking nobody.
    expect(
      await ask?.run({ managers: service, read: context.read }, { question: "Anything?" }),
    ).toBe("There is no manager conversation to ask.");
  });
});

describe("the models of a provider", () => {
  test("voice_models_come_from_the_provider_s_list_known_ones_first_without_snapshots", () => {
    const models = realtimeModelsOf([
      { id: "gpt-4o-transcribe" },
      { id: "gpt-realtime-zeta" },
      { id: "gpt-realtime" },
      { id: "gpt-realtime-2.1-mini" },
      { id: "gpt-realtime-2.1", shutdown_date: null },
      { id: "gpt-realtime-2025-08-28" },
      { id: "gpt-realtime-preview" },
      { id: "gpt-realtime-2", shutdown_date: "2027-06-01" },
    ]);
    expect(models.map((m) => m.id)).toEqual([
      "gpt-realtime-2.1",
      "gpt-realtime-2.1-mini",
      "gpt-realtime-2",
      "gpt-realtime",
      "gpt-realtime-zeta",
    ]);
    // Only what can be checked: the price kodel counts a talk by, and the provider's shutdown date.
    expect(models[0]?.note).toBe("audio $32 in / $64 out per 1M tokens");
    expect(models[1]?.note).toBe("audio $10 in / $20 out per 1M tokens");
    expect(models[2]?.note).toBe("audio $32 in / $64 out per 1M tokens; shuts down 2027-06-01");
    expect(models[4]?.note).toBeUndefined();
  });

  test("voice_models_and_a_sample_use_a_key_typed_before_it_is_kept", async () => {
    const calls: string[] = [];
    const voice = await createNodeVoice({ base, fetch: openAiFake(calls) });
    expect(await voice.models("openai")).toMatchObject({ ok: false, status: 400 });
    const listed = await voice.models("openai", "sk-typed");
    expect(listed).toEqual({
      ok: true,
      models: [
        expect.objectContaining({ id: "gpt-realtime-2.1" }),
        { id: "gpt-realtime", note: "audio $32 in / $64 out per 1M tokens" },
      ],
    });
    expect(await voice.models("openai", "bad")).toMatchObject({
      ok: false,
      code: "voice_key_refused",
    });
    expect((await voice.sample("openai", "marin", "sk-typed")).ok).toBe(true);
    expect(calls.at(-1)).toBe("https://api.openai.com/v1/audio/speech sk-typed");
    // Nothing of a typed key is kept until the provider is saved.
    const read = await voice.settings();
    expect(read.ok && read.settings.providers).toEqual([]);
  });
});

describe("the languages of a provider", () => {
  test("voice_languages_are_openai_s_listed_ones_named_by_the_browser_auto_and_the_device_s_first", () => {
    const openai = VOICE_PROVIDERS.find((p) => p.id === "openai");
    expect(openai?.languages).toHaveLength(57);
    expect(new Set(openai?.languages).size).toBe(57);
    const ru = languageChoices(openai?.languages ?? [], "ru-RU");
    expect(ru.slice(0, 2)).toEqual([
      { value: "", label: "Auto" },
      { value: "ru", label: "Русский" },
    ]);
    const rest = ru.slice(2).map((c) => c.label);
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b, "ru-RU")));
    expect(ru.find((c) => c.value === "de")?.label).toBe("Немецкий");
    const en = languageChoices(openai?.languages ?? [], "en-US");
    expect(en[1]).toEqual({ value: "en", label: "English" });
    // A device whose language the provider does not list gets Auto, then all by name.
    expect(languageChoices(["ru", "en"], "xx")[1]?.value).not.toBe("xx");
  });

  test("voice_language_outside_the_provider_s_list_is_refused", async () => {
    const voice = await createNodeVoice({ base, fetch: openAiFake() });
    expect(await voice.save("openai", { key: "sk-l", language: "tt" }, "local")).toMatchObject({
      ok: false,
      status: 400,
    });
    expect((await voice.save("openai", { key: "sk-l", language: "cy" }, "local")).ok).toBe(true);
  });
});

describe("what the voice passes to the manager", () => {
  test("voice_question_to_the_manager_stands_on_its_own_with_the_talk_s_context", () => {
    // The manager reads only the question: "this task" from the talk means nothing to it.
    const instructions = voiceInstructions();
    expect(instructions).toContain("The manager does not hear this talk");
    expect(instructions).toContain("Replace 'this task', 'it', 'that run' with what they");
    const ask = VOICE_TOOLS.find((t) => t.name === "ask_manager");
    expect(ask?.description).toContain("does not hear the talk");
    const properties = (ask?.parameters.properties ?? {}) as Record<
      string,
      { description?: string }
    >;
    const question = properties.question;
    expect(question?.description).toContain("made to stand on its own");
    expect(question?.description).not.toContain("in their words");
  });
});

describe("the microphone that does not start", () => {
  const named = (name: string) => Object.assign(new Error("x"), { name });
  test("voice_mic_error_says_why_and_offers_no_retry_where_none_helps", () => {
    // A window with no microphone at all (plain HTTP, the desktop on Linux): trying again cannot help.
    expect(micError("unavailable")).toEqual({
      message: expect.stringContaining("HTTPS"),
      retry: false,
    });
    expect(micError(named("NotAllowedError")).message).toContain("address bar");
    expect(micError(named("NotFoundError")).message).toContain("No microphone");
    expect(micError(named("NotReadableError")).message).toContain("another app");
    expect(micError(new Error("odd")).message).toBe("The microphone did not start: odd");
    // The desktop words the two cases it knows: no address bar there.
    const help = {
      blocked: "Allow Kodel in System Settings.",
      unavailable: "Not on this system yet.",
    };
    expect(micError(named("NotAllowedError"), help)).toEqual({
      message: help.blocked,
      retry: true,
    });
    expect(micError("unavailable", help)).toEqual({ message: help.unavailable, retry: false });
  });
});
