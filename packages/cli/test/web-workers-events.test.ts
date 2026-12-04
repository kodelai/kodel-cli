/**
 * The streams of the sessions a person started by hand: one session's events (its cursor is the record's id and a
 * sequence number, and what it carries is redacted), and the node's `workers` event, which a page gets when the list
 * or a state changes and not when an agent only prints. Each binds a loopback port, and is skipped with its reason
 * where none can be bound.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { startWebServer } from "../src/web/server";
import { at, sourceOf } from "./web-source";
import { fake, node, session, sessionId, started } from "./web-workers-support";

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the streams of hand sessions: ${loopback}`);
const portTest = test.skipIf(loopback !== undefined);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function served(f: ReturnType<typeof fake>) {
  const n = await node(f);
  cleanups.push(n.cleanup);
  const web = startWebServer({
    handler: n.handler,
    source: sourceOf([{ api: n.api }]),
    keepAliveMs: 60_000,
    pollMs: 30,
  });
  await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => web.close(100));
  const address = web.server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { n, base: `http://127.0.0.1:${port}` };
}

/** Opens a stream and collects its text in the background; `stop` ends it. */
async function listen(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { headers });
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no stream");
  const decoder = new TextDecoder();
  const box = { text: "" };
  void (async () => {
    for (;;) {
      const chunk = await reader.read().catch(() => undefined);
      if (chunk === undefined || chunk.done) return;
      box.text += decoder.decode(chunk.value, { stream: true });
    }
  })();
  return {
    status: res.status,
    box,
    stop: () => reader.cancel().catch(() => undefined),
  };
}

const until = async (done: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

const count = (text: string, what: string) => text.split(what).length - 1;

describe("the streams of sessions started by hand", () => {
  portTest("wrk_worker_events_stream_cursor", async () => {
    const f = fake();
    const secret = "sk-ant-api03-abcdefghijklmnop";
    f.feed = [
      started(1),
      {
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 2,
        ts: 1_795_000_000_002,
        type: "message.person",
        turn: 1,
        text: `use ${secret}`,
      } as never,
    ];
    f.records.push(session("wown00001", 10));
    const { n, base } = await served(f);
    const cookie = n.cookie;
    const path = at("demo", "/workers/wown00001/events");
    const stream = await listen(`${base}${path}`, { cookie });
    await until(() => stream.box.text.includes(`id: ${sessionId(10)}:2`));
    await stream.stop();
    expect(stream.status).toBe(200);
    // the first frame is the session as the list shows it; every event has `id: <record id>:<seq>`
    expect(stream.box.text).toContain("event: agent");
    expect(stream.box.text).toContain('"wid":"wown00001"');
    expect(stream.box.text).toContain(`id: ${sessionId(10)}:1`);
    expect(stream.box.text).toContain(`id: ${sessionId(10)}:2`);
    expect(stream.box.text).not.toContain(secret);
    // a session of a run, an unknown one and a token are not served here
    for (const wid of ["kw-r_0mwwhh8jl_8hsz", "wnone0001"]) {
      const gone = await fetch(`${base}${at("demo", `/workers/${wid}/events`)}`, {
        headers: { cookie },
      });
      expect(gone.status, wid).toBe(404);
    }
    const token = await fetch(`${base}${path}`, {
      headers: { authorization: "Bearer kt_0123456789abcdef0123456789abcdef" },
    });
    expect(token.status).toBe(401);
  });

  portTest("wrk_node_events_carry_workers_only_on_change", async () => {
    const f = fake();
    const live = session("wown00001", 10);
    f.records.push(live);
    const { n, base } = await served(f);
    const stream = await listen(`${base}/v1/events`, { cookie: n.cookie });
    await until(() => stream.box.text.includes("event: workers"));
    // the list as it stands is sent to a page that connects
    expect(count(stream.box.text, "event: workers")).toBe(1);
    expect(stream.box.text).toContain('"wid":"wown00001"');
    // what an agent prints, and the time of its last message, are no change
    for (let i = 0; i < 4; i++) {
      live.status = { state: "running", lastOutputAt: 1_795_000_000_000 + i * 1_000 };
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(count(stream.box.text, "event: workers")).toBe(1);
    // a session started, and a state that changed, are
    f.records.push(session("wown00002", 11));
    await until(() => count(stream.box.text, "event: workers") === 2);
    live.status = { state: "exited", exitCode: 0 };
    await until(() => count(stream.box.text, "event: workers") === 3);
    await stream.stop();
    expect(count(stream.box.text, "event: workers")).toBe(3);
    expect(stream.box.text).toContain('"state":"exited"');
  });
});
