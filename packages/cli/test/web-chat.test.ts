/**
 * The web UI's chat with an agent of `worker: sdk` (TASK-FHXB, D-9, AC-7, AC-8, AC-14): the stream of the run's latest
 * session, an interrupt and a message, with no flag and no confirmation; read-only and the demo refuse; a token of
 * `/mcp` opens none of it; a line in the server's log for each send and interrupt; the panel offers only what the
 * engine declared. The stream's part binds a loopback port, and the holder's part a unix socket: each is skipped
 * with its reason where it cannot be bound.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PipesSessionAdapter } from "@kodel-ai/local";
import {
  eventText,
  type SdkCapabilities,
  type SdkSubscription,
  SessionError,
  type SessionEvent,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { chatControls, chatReduce, EMPTY_CHAT } from "@kodel-ai/ui/chat-model";
import { shortDir, socketSkipReason } from "../../local/test/helpers/socket-env";
import type { FakeEngineScript } from "../../testkit/src/fake-engine-adapter";
import { CLAUDE_CAPABILITIES } from "../src/claude-sdk";
import { CODEX_CAPABILITIES } from "../src/codex-worker";
import { OPENCODE_CAPABILITIES } from "../src/opencode-worker";
import { type AgentLink, parseCursor, webAgent } from "../src/web/agent";
import { loadAssets } from "../src/web/assets";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import {
  createHandler,
  type Handler,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { startWebServer } from "../src/web/server";
import type { WorkerStatus } from "../src/worker-launcher";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-chat-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const RUN = "r_0mwwhh8jl_8hsz";
const SESSION = "s-0mwwhh8jl-0001";
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the web chat's stream: ${loopback}`);
const portTest = test.skipIf(loopback !== undefined);
const holderSkip = loopback ?? socketSkipReason;
const holderTest = test.skipIf(holderSkip !== undefined);

const status = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: SESSION,
  name: `kw-${RUN}`,
  state: "running",
  label: "running",
  started: 0,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  engine: "claude",
  ...over,
});

const event = (seq: number, rest: Record<string, unknown>): SessionEvent =>
  ({
    v: 2,
    id: "00000000-0000-7000-8000-000000000000",
    seq,
    ts: 1_795_000_000_000 + seq,
    ...rest,
  }) as SessionEvent;

const started = (seq: number, capabilities: SdkCapabilities = CLAUDE_CAPABILITIES) =>
  event(seq, {
    type: "session.started",
    engine: "claude",
    nativeId: "conv-1",
    permissions: "dontAsk",
    capabilities,
  });

/** A session adapter in memory: what was sent and interrupted, and a live stream that gives the events it is told. */
function fakeLink(
  over: { status?: WorkerStatus | undefined; feed?: SessionEvent[]; live?: SessionEvent[] } = {},
) {
  const sends: [string, string][] = [];
  const interrupts: string[] = [];
  const subscribed: { id: string; from?: number; native?: boolean }[] = [];
  const feed = over.feed ?? [
    started(1),
    event(2, { type: "turn.started", turn: 1, origin: "start" }),
  ];
  const live = over.live ?? feed;
  let refuse: SessionError | undefined;
  const link: AgentLink = {
    statuses: async () =>
      "status" in over && over.status === undefined
        ? new Map()
        : new Map([[RUN, over.status ?? status()]]),
    redact: (text) => text.replace(/sk-ant-[A-Za-z0-9]{20,}/g, "[REDACTED:api-key]"),
    adapter: {
      async send(id, text) {
        if (refuse) throw refuse;
        sends.push([id, text]);
        return { bytes: text.length };
      },
      async interrupt(id) {
        if (refuse) throw refuse;
        interrupts.push(id);
      },
      async feed(_id, from = 0) {
        return feed.filter((e) => e.seq > from);
      },
      async subscribe(id, opts = {}): Promise<SdkSubscription> {
        subscribed.push({ id, ...opts });
        const listeners: ((e: SessionEvent) => void)[] = [];
        const enders: (() => void)[] = [];
        setTimeout(() => {
          for (const e of live.filter((x) => x.seq > (opts.from ?? 0)))
            for (const l of listeners) l(e);
        }, 5);
        return {
          welcome: {
            v: 1,
            mode: "sdk",
            seq: live.at(-1)?.seq ?? 0,
            capabilities: CLAUDE_CAPABILITIES,
          },
          onEvent: (l) => void listeners.push(l),
          onEnd: (l) => void enders.push(() => l()),
          close: () => {
            for (const e of enders) e();
          },
        };
      },
    },
  };
  return {
    link,
    sends,
    interrupts,
    subscribed,
    refuseWith: (e: SessionError) => {
      refuse = e;
    },
  };
}

async function paired(api: WebApi) {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const { code } = await devices.createPairing();
  const answer = await handler.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "phone" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  const callAs =
    (who: string) =>
    (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string | undefined> = {},
    ): Promise<WebResponse> => {
      const request: WebRequest = {
        method,
        path: at(api.project, path),
        query: new URLSearchParams(),
        headers: {
          host: HOST,
          origin: `http://${HOST}`,
          ...(who === "" ? {} : { cookie: who }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? "" : JSON.stringify(body),
        ip: "127.0.0.1",
      };
      return handler.handle(request);
    };
  return { handler, cookie, call: callAs(cookie), callAs, audit };
}

async function projectApi(link: AgentLink): Promise<WebApi> {
  return { ...(await demoApi(Date.now())), source: "project", ...webAgent(link) };
}

/** The server on a loopback port; `read` takes the stream's text until `until` holds or the time is up. */
async function served(handler: Handler, api: WebApi) {
  const web = startWebServer({ handler, source: sourceOf([{ api }]), keepAliveMs: 60_000 });
  await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
  const address = web.server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const read = async (
    path: string,
    headers: Record<string, string>,
    until: (text: string) => boolean,
    ms = 10_000,
  ): Promise<{ status: number; type: string; text: string }> => {
    const res = await fetch(`${base}${path}`, { headers });
    const type = res.headers.get("content-type") ?? "";
    if (!type.startsWith("text/event-stream")) {
      return { status: res.status, type, text: await res.text() };
    }
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no stream");
    const decoder = new TextDecoder();
    let text = "";
    const end = Date.now() + ms;
    while (!until(text) && Date.now() < end) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<undefined>((r) =>
          setTimeout(() => r(undefined), Math.max(1, end - Date.now())),
        ),
      ]);
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    return { status: res.status, type, text };
  };
  return { web, base, read };
}

/** The `data:` of each message of a stream's text, by its `event:` (`message` without one). */
function messagesOf(text: string): { event: string; id?: string; data: unknown }[] {
  return text
    .split("\n\n")
    .map((block) => {
      const lines = block.split("\n");
      const field = (name: string) =>
        lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
      const data = field("data");
      const id = field("id");
      return data === undefined
        ? undefined
        : {
            event: field("event") ?? "message",
            ...(id === undefined ? {} : { id }),
            data: JSON.parse(data),
          };
    })
    .filter((m): m is { event: string; id?: string; data: unknown } => m !== undefined);
}

describe("fhxb the web chat with an agent of worker: sdk", () => {
  test("fhxb_web_chat_streams_interrupts_and_sends", async () => {
    // ── interrupt and send: one call each, no flag, no confirmation step, a line in the server's log ──
    const f = fakeLink();
    const api = await projectApi(f.link);
    const { call, callAs, audit } = await paired(api);
    expect(bodyOf(await call("GET", "/me")).canChat).toBe(true);

    const sent = await call("POST", `/runs/${RUN}/agent/send`, { text: "approve" });
    expect(sent.status).toBe(200);
    expect(String(sent.body)).toBe('{"ok":true}');
    expect(f.sends).toEqual([[SESSION, "approve"]]);
    const interrupted = await call("POST", `/runs/${RUN}/agent/interrupt`, {});
    expect(interrupted.status).toBe(200);
    expect(String(interrupted.body)).toBe('{"ok":true}');
    expect(f.interrupts).toEqual([SESSION]);
    expect(audit.filter((l) => !l.startsWith("paired"))).toEqual([
      expect.stringMatching(
        /^device \S+ sent a message to the agent of r_0mwwhh8jl_8hsz \(7 characters\)$/,
      ),
      expect.stringMatching(/^device \S+ interrupted the agent of r_0mwwhh8jl_8hsz$/),
    ]);
    // The words of a message never reach the log.
    expect(audit.join("\n")).not.toContain("approve");

    // The text goes as it was written, up to 16000 characters.
    const longest = "x".repeat(16_000);
    expect((await call("POST", `/runs/${RUN}/agent/send`, { text: longest })).status).toBe(200);
    expect(f.sends.at(-1)).toEqual([SESSION, longest]);
    expect((await call("POST", `/runs/${RUN}/agent/send`, { text: `${longest}x` })).status).toBe(
      400,
    );
    expect((await call("POST", `/runs/${RUN}/agent/send`, { text: "  " })).status).toBe(400);

    // A write of another site, or not as JSON, is refused before anything is sent.
    const before = f.sends.length;
    for (const path of [`/runs/${RUN}/agent/send`, `/runs/${RUN}/agent/interrupt`]) {
      expect(
        (await call("POST", path, { text: "hi" }, { origin: "http://evil.example" })).status,
      ).toBe(403);
      expect(
        (await call("POST", path, { text: "hi" }, { "content-type": "text/plain" })).status,
      ).toBe(415);
      // A token of `/mcp` is no paired device.
      const token = await callAs("")(
        "POST",
        path,
        { text: "hi" },
        {
          authorization: "Bearer kt_0123456789abcdef0123456789abcdef",
        },
      );
      expect(token.status).toBe(401);
      expect(bodyOf(token).code).toBe("not_paired");
    }
    expect(f.sends).toHaveLength(before);

    // A session that is over, a holder gone in between and a run with no such agent: 409 `not_running`.
    for (const ended of [
      fakeLink({ status: status({ state: "exited", label: "exited 0" }) }),
      fakeLink({ status: undefined }),
      fakeLink({ status: status({ mode: "pty" }) }),
    ]) {
      const { call: c } = await paired(await projectApi(ended.link));
      for (const what of ["send", "interrupt"]) {
        const r = await c("POST", `/runs/${RUN}/agent/${what}`, { text: "hi" });
        expect(r.status).toBe(409);
        expect(bodyOf(r).code).toBe("not_running");
      }
      expect(ended.sends).toEqual([]);
    }
    const gone = fakeLink();
    gone.refuseWith(new SessionError("NOT_RUNNING", "the holder is gone"));
    const { call: goneCall } = await paired(await projectApi(gone.link));
    expect((await goneCall("POST", `/runs/${RUN}/agent/send`, { text: "hi" })).status).toBe(409);

    // The demo, and a server that cannot write: 403 `read_only`; the page offers no chat.
    const demo = await paired(await demoApi(Date.now()));
    expect(bodyOf(await demo.call("GET", "/me")).canChat).toBe(false);
    for (const what of ["send", "interrupt"]) {
      const r = await demo.call("POST", `/runs/${RUN}/agent/${what}`, { text: "hi" });
      expect(r.status).toBe(403);
      expect(bodyOf(r).code).toBe("read_only");
    }
    const { agentSend: _s, agentInterrupt: _i, ...readOnly } = api;
    const ro = await paired(readOnly);
    expect((await ro.call("POST", `/runs/${RUN}/agent/send`, { text: "hi" })).status).toBe(403);
    expect(bodyOf(await ro.call("GET", "/me")).canChat).toBe(false);

    // The agent of the run, for the page: its mode, engine and capabilities; 404 `no_agent` without one.
    const view = bodyOf(await call("GET", `/runs/${RUN}/agent`));
    expect(view.agentSession).toEqual({
      id: SESSION,
      name: `kw-${RUN}`,
      mode: "sdk",
      engine: "claude",
      state: "running",
      capabilities: CLAUDE_CAPABILITIES,
    });
    const none = await (await paired(await projectApi(fakeLink({ status: undefined }).link))).call(
      "GET",
      `/runs/${RUN}/agent`,
    );
    expect(none.status).toBe(404);
    expect(bodyOf(none).code).toBe("no_agent");

    // ── the cursor, as the port reads it ──
    expect(parseCursor(`${SESSION}:41`)).toEqual({ session: SESSION, seq: 41 });
    for (const bad of [undefined, null, "", "41", ":41", `${SESSION}:x`, `${SESSION}:-1`]) {
      expect(parseCursor(bad)).toBeUndefined();
    }
  });

  portTest("fhxb_web_chat_streams_interrupts_and_sends (the stream)", async () => {
    const feed = [
      started(1),
      event(2, { type: "turn.started", turn: 1, origin: "start" }),
      event(3, {
        type: "message.completed",
        turn: 1,
        text: "key sk-ant-abcdefghijklmnopqrstuvwxyz0123",
      }),
      event(5, { type: "native", engine: "claude", event: { type: "assistant" } }),
    ];
    const f = fakeLink({ feed });
    const api = await projectApi(f.link);
    const { handler, cookie } = await paired(api);
    const { web, read } = await served(handler, api);
    try {
      const path = at("demo", `/runs/${RUN}/agent/events`);
      // Every event with `id: <session>:<seq>`; completed text redacted; no native channel unless asked.
      const plain = await read(path, { cookie }, (t) => t.includes(`id: ${SESSION}:3`));
      expect(plain.status).toBe(200);
      expect(plain.type).toStartWith("text/event-stream");
      const got = messagesOf(plain.text);
      expect(got[0]).toMatchObject({ event: "agent", data: { id: SESSION, mode: "sdk" } });
      expect(got.filter((m) => m.event === "message").map((m) => m.id)).toEqual([
        `${SESSION}:1`,
        `${SESSION}:2`,
        `${SESSION}:3`,
      ]);
      expect(plain.text).toContain("[REDACTED:api-key]");
      expect(plain.text).not.toContain("sk-ant-abcdefghij");
      expect(f.subscribed.at(-1)).toEqual({ id: SESSION, from: 0 });

      // The native channel on request.
      const native = await read(`${path}?native=1`, { cookie }, (t) => t.includes(`${SESSION}:5`));
      expect(
        messagesOf(native.text).some((m) => (m.data as { type?: string }).type === "native"),
      ).toBe(true);
      expect(f.subscribed.at(-1)).toEqual({ id: SESSION, from: 0, native: true });

      // A cursor of this session goes on after it (`Last-Event-ID` first); one of another session starts over.
      await read(`${path}?from=${SESSION}:2`, { cookie }, (t) => t.includes(`${SESSION}:3`));
      expect(f.subscribed.at(-1)?.from).toBe(2);
      await read(`${path}?from=x:9`, { cookie, "last-event-id": `${SESSION}:1` }, (t) =>
        t.includes(`${SESSION}:3`),
      );
      expect(f.subscribed.at(-1)?.from).toBe(1);
      await read(`${path}?from=s-0mwwhh8jl-0000:2`, { cookie }, (t) => t.includes(`${SESSION}:3`));
      expect(f.subscribed.at(-1)?.from).toBe(0);

      // A session that is over: what its feed kept, then the end.
      const over = fakeLink({ status: status({ state: "exited", label: "exited 0" }), feed });
      const overApi = await projectApi(over.link);
      const o = await paired(overApi);
      const overWeb = await served(o.handler, overApi);
      try {
        // No device at all: 401 `not_paired`.
        expect((await overWeb.read(path, {}, () => true)).status).toBe(401);
        const kept = await overWeb.read(path, { cookie: o.cookie }, (t) =>
          t.includes("event: end"),
        );
        expect(kept.text).toContain("event: end");
        expect(messagesOf(kept.text).filter((m) => m.event === "message")).toHaveLength(3);
        expect(over.subscribed).toEqual([]);
      } finally {
        await overWeb.web.close();
      }

      // No agent: 404 `no_agent`; a token of `/mcp` and no device: 401 `not_paired`.
      const none = await paired(await projectApi(fakeLink({ status: undefined }).link));
      const noneWeb = await served(
        none.handler,
        await projectApi(fakeLink({ status: undefined }).link),
      );
      try {
        const r = await noneWeb.read(path, { cookie: none.cookie }, () => true);
        expect(r.status).toBe(404);
        expect(JSON.parse(r.text).code).toBe("no_agent");
      } finally {
        await noneWeb.web.close();
      }
      const token = await read(path, { authorization: "Bearer kt_0123456789abcdef" }, () => true);
      expect(token.status).toBe(401);
      expect(JSON.parse(token.text).code).toBe("not_paired");
    } finally {
      await web.close();
    }
  });

  test("fhxb_web_chat_shows_what_the_person_sent", () => {
    const feed = [
      started(1),
      event(2, { type: "turn.started", turn: 1, origin: "start" }),
      event(3, { type: "turn.completed", turn: 1, status: "ok" }),
      event(4, { type: "turn.started", turn: 2, origin: "person" }),
      event(5, { type: "message.person", turn: 2, text: "Use **the** other file" }),
      event(6, { type: "message.completed", turn: 2, text: "Done." }),
    ];
    const chat = feed.reduce(chatReduce, EMPTY_CHAT);
    const person = chat.lines.find((l) => l.kind === "person");
    // As sent, plain text: the page does not read a person's words as markdown.
    expect(person).toEqual({ key: "5", kind: "person", text: "Use **the** other file" });
    // Before the agent's answer.
    expect(chat.lines.findIndex((l) => l.kind === "person")).toBeLessThan(
      chat.lines.findIndex((l) => l.kind === "message"),
    );
    const cut = chatReduce(
      EMPTY_CHAT,
      event(7, { type: "message.person", turn: 3, text: "long", truncated: true }),
    );
    expect(cut.lines[0]?.text).toBe("long\n\n[the message was cut]");
    // The tail of the session (`kodel agent logs`, the TUI card) names it as the person's.
    expect(eventText(feed[4] as SessionEvent)).toBe("[person] Use **the** other file");
  });

  test("mgro_web_chat_keeps_what_the_session_said_it_can_do_when_it_started", () => {
    // the view a start answers with is read before the engine is up: the feed's own word is what the pickers go by
    expect(chatReduce(EMPTY_CHAT, started(1)).capabilities).toEqual(CLAUDE_CAPABILITIES);
    expect(chatReduce(EMPTY_CHAT, started(1, CODEX_CAPABILITIES)).capabilities?.setEffort).toBe(
      CODEX_CAPABILITIES.setEffort,
    );
    expect(EMPTY_CHAT.capabilities).toBeUndefined();
  });

  test("fhxb_web_chat_hides_what_the_engine_lacks", async () => {
    const { js } = await loadAssets();
    const running = (capabilities: SdkCapabilities) => ({
      state: "running" as const,
      capabilities,
    });
    // Every engine of this build declares an interrupt, and none takes a message into its turn but codex and opencode.
    for (const [caps, steer, limits] of [
      [CLAUDE_CAPABILITIES, false, true],
      [CODEX_CAPABILITIES, true, true],
      [OPENCODE_CAPABILITIES, true, false],
    ] as const) {
      expect(chatControls(running(caps), true)).toEqual({
        interrupt: true,
        send: true,
        queued: !steer,
        limits,
      });
    }
    // What is false has no button: an engine without an interrupt shows none, and nothing it never declared.
    const bare = chatControls(running(sdkCapabilities()), true);
    expect(bare).toEqual({ interrupt: false, send: true, queued: true, limits: false });
    // A page that may not write (the demo, read-only) has neither the button nor the box.
    expect(chatControls(running(CLAUDE_CAPABILITIES), false)).toMatchObject({
      interrupt: false,
      send: false,
    });
    // The page has the panel, and its controls come from the capabilities alone.
    expect(js).toContain("canChat");
    expect(js).toContain("Interrupt");
    expect(js).toContain("/agent/events");
    // A session that is over: the feed only.
    expect(
      chatControls({ state: "exited", capabilities: CLAUDE_CAPABILITIES }, true),
    ).toMatchObject({ interrupt: false, send: false });
  });

  holderTest(
    "fhxb_web_stream_carries_only_released_text",
    async () => {
      const SECRET = "sk-ant-abcdefghijKLMNOPQRSTUVWXYZ0123456789";
      const [head, tail] = [SECRET.slice(0, 17), SECRET.slice(17)];
      // The agent's answer to a person's message streams a key cut in two between deltas, and the engine's raw
      // events carry it too: two halves in events of a kind that is not whole, and once whole.
      const script: FakeEngineScript = {
        capabilities: { interrupt: true },
        turns: [
          { steps: [{ kind: "message", text: "ready" }] },
          {
            steps: [
              { kind: "delta", text: `the key is ${head}` },
              { kind: "delta", text: `${tail} and that is all` },
              { kind: "native", event: { whole: false, part: head } },
              { kind: "native", event: { whole: false, part: tail } },
              { kind: "native", event: { whole: true, text: `whole ${SECRET}` } },
              { kind: "message", text: `the key is ${SECRET} and that is all` },
            ],
          },
        ],
      };
      const base = shortDir("kd-wc-b-");
      const root = shortDir("kd-wc-r-");
      const adapter = new PipesSessionAdapter({
        base,
        root,
        holder: {
          exec: process.execPath,
          args: [join(import.meta.dir, "../../testkit/src/fake-engine-holder-entry.ts"), "holder"],
        },
        intermediate: {
          exec: process.execPath,
          args: [join(import.meta.dir, "../../testkit/src/fake-engine-holder-entry.ts")],
        },
        pollMs: 20,
        socket: { roots: { tmpDir: shortDir("kd-wc-a-"), systemTmp: shortDir("kd-wc-c-") } },
      });
      const id = (
        await adapter.start({
          argv: ["sleep", "600"],
          cwd: root,
          mode: "sdk",
          name: `kw-${RUN}`,
          timeoutMs: 120_000,
          env: { FAKE_ENGINE_SCRIPT: JSON.stringify(script) },
          agent: { engine: "fake", session: "conv-0001" },
          sdk: { engine: "fake", permissions: "dontAsk", prompt: "start", session: "conv-0001" },
        })
      ).id;
      try {
        const link: AgentLink = {
          statuses: async () => new Map([[RUN, status({ id, engine: "fake" })]]),
          adapter,
          redact: (text) => text,
        };
        const api = await projectApi(link);
        const { handler, cookie, call } = await paired(api);
        const { web, base: url } = await served(handler, api);
        try {
          // Wait for the first turn's end, then read the stream and send the message that starts the second.
          const until = Date.now() + 10_000;
          while (!(await adapter.feed(id)).some((e) => e.type === "turn.completed")) {
            if (Date.now() > until) throw new Error("the first turn did not end");
            await new Promise((r) => setTimeout(r, 50));
          }
          const res = await fetch(`${url}${at("demo", `/runs/${RUN}/agent/events`)}?native=1`, {
            headers: { cookie },
          });
          const reader = res.body?.getReader();
          if (!reader) throw new Error("no stream");
          const decoder = new TextDecoder();
          let text = "";
          // The stream is open (its welcome came) before the message goes.
          while (!text.includes("event: agent")) {
            const chunk = await reader.read();
            if (chunk.done) break;
            text += decoder.decode(chunk.value, { stream: true });
          }
          expect(
            (await call("POST", `/runs/${RUN}/agent/send`, { text: "and the key?" })).status,
          ).toBe(200);
          const end = Date.now() + 15_000;
          while (
            messagesOf(text).filter((m) => (m.data as { type?: string }).type === "turn.completed")
              .length < 2
          ) {
            if (Date.now() > end) throw new Error(`the second turn did not end:\n${text}`);
            const chunk = await Promise.race([
              reader.read(),
              new Promise<undefined>((r) => setTimeout(() => r(undefined), 1_000)),
            ]);
            if (chunk === undefined) continue;
            if (chunk.done) break;
            text += decoder.decode(chunk.value, { stream: true });
          }
          await reader.cancel().catch(() => undefined);

          const events = messagesOf(text).map((m) => m.data as { type?: string; text?: string });
          // The streamed text came out, redacted, and the whole raw event, redacted; the halves never did.
          expect(events.some((e) => e.type === "message.delta")).toBe(true);
          expect(events.filter((e) => e.type === "native")).toHaveLength(1);
          expect(text).toContain("[REDACTED:api-key]");
          expect(text).not.toContain(SECRET);
          expect(text).not.toContain(tail);
          expect(text).not.toContain(head.slice(7));
        } finally {
          await web.close();
        }
      } finally {
        await adapter.stop(id).catch(() => undefined);
        for (const d of [base, root]) await rm(d, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
