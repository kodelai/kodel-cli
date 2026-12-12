import { describe, expect, test } from "bun:test";
import { type SessionEvent, sdkCapabilities } from "@kodel-ai/pipeline-core";
import { workerSessions } from "../src/web/workers";
import type { ContinueSessionInput } from "../src/worker-launcher";
import { fake, sessionId } from "./web-workers-support";

const WID = "w00000001";
const NAME = `kx-${WID}`;
const WORKER = { title: "Fix the login", branch: `kodel/${WID}`, shared: false };

const said = (seq: number, text: string): SessionEvent =>
  ({
    v: 2,
    id: "00000000-0000-7000-8000-000000000000",
    seq,
    ts: 1_795_000_000_000 + seq,
    type: "message.person",
    turn: 1,
    text,
  }) as SessionEvent;

/** A session that went to sleep (its holder ended it with 0), and the continuations the launcher was asked for. */
function asleepWorker() {
  const continued: ContinueSessionInput[] = [];
  const feeds = new Map<string, SessionEvent[]>();
  const f = fake();
  f.add({
    id: sessionId(1),
    name: NAME,
    status: { state: "exited", exitCode: 0 },
    agent: { engine: "claude", session: "11111111-1111-4111-8111-111111111111" },
    worker: WORKER,
  });
  feeds.set(sessionId(1), [said(1, "first")]);
  f.deps.adapter.feed = async (id, from = 0) => (feeds.get(id) ?? []).filter((e) => e.seq > from);
  f.deps.continueSession = async (input) => {
    continued.push(input);
    const row = f.add({
      id: sessionId(2),
      name: NAME,
      status: { state: "exited", exitCode: 0 },
      agent: { engine: "claude", session: input.previous.conversation, resumes: input.previous.id },
      worker: input.worker,
    });
    feeds.set(row.id, [said(1, input.text)]);
    return { id: row.id, name: NAME };
  };
  return { f, continued, sessions: workerSessions(f.deps) };
}

describe("a session started by hand goes to sleep and a message continues it", () => {
  test("idle_worker_message_continues_the_conversation_in_a_new_session", async () => {
    const { f, continued, sessions } = asleepWorker();
    expect(await sessions.send(WID, "second")).toEqual({ ok: true });
    expect(continued).toEqual([
      {
        wid: WID,
        workdir: `/proj/.kodel/worktrees/${NAME}`,
        text: "second",
        previous: {
          id: sessionId(1),
          conversation: "11111111-1111-4111-8111-111111111111",
          engine: "claude",
        },
        worker: WORKER,
      },
    ]);
    // nothing was sent to the old session's holder: it has none
    expect(f.sends).toEqual([]);
    // one row for the conversation: the newest record of its name
    expect((await sessions.list()).map((w) => w.id)).toEqual([sessionId(2)]);
  });

  test("idle_worker_stream_shows_every_session_of_the_chain_in_order", async () => {
    const { sessions } = asleepWorker();
    await sessions.send(WID, "second");
    const stream = await sessions.events(WID, { native: false });
    const got: [string, string | undefined][] = [];
    stream?.onEvent((e, session) => got.push([(e as { text?: string }).text ?? e.type, session]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(got).toEqual([
      ["first", sessionId(1)],
      ["second", undefined],
    ]);
    // a cursor in the first session: the rest of it, then the whole of the next
    const again = await sessions.events(WID, {
      native: false,
      from: { session: sessionId(1), seq: 1 },
    });
    const rest: string[] = [];
    again?.onEvent((e) => rest.push((e as { text?: string }).text ?? e.type));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(rest).toEqual(["second"]);
  });

  test("idle_worker_is_not_continued_without_its_conversation_or_a_launcher_that_can", async () => {
    const { f, sessions } = asleepWorker();
    delete f.deps.continueSession;
    const refused = await workerSessions(f.deps).send(WID, "x");
    expect(refused).toMatchObject({ ok: false, code: "not_running" });
    void sessions;
    const other = asleepWorker();
    const row = other.f.records[0];
    if (row?.agent !== undefined) delete row.agent.session;
    expect(await other.sessions.send(WID, "x")).toMatchObject({ ok: false, code: "not_running" });
    expect(other.continued).toEqual([]);
  });
});

describe("how long an idle session keeps its process", () => {
  test("idle_stop_is_fifteen_minutes_unless_the_node_says_otherwise_within_its_limits", async () => {
    const { sessionIdleStopMs } = await import("../src/session-idle");
    const { validateSpec } = await import("@kodel-ai/pipeline-core");
    expect(sessionIdleStopMs({})).toBe(15 * 60_000);
    expect(sessionIdleStopMs({ KODEL_SESSION_IDLE_STOP_S: "120" })).toBe(120_000);
    expect(sessionIdleStopMs({ KODEL_SESSION_IDLE_STOP_S: "5" })).toBe(60_000);
    expect(sessionIdleStopMs({ KODEL_SESSION_IDLE_STOP_S: "soon" })).toBe(15 * 60_000);
    const spec = (idle: unknown) =>
      validateSpec({
        argv: ["claude"],
        cwd: "/tmp",
        mode: "sdk",
        sdk: { engine: "claude", permissions: "dontAsk", prompt: "go", idle_stop_ms: idle },
      } as never);
    expect(spec(60_000)).toBeUndefined();
    expect(spec(59_999)).toContain("idle_stop_ms");
    expect(spec(1.5e6 + 0.5)).toContain("idle_stop_ms");
    expect(spec("15m")).toContain("idle_stop_ms");
  });
});

describe("the model of a session by hand", () => {
  test("model_of_a_live_session_goes_to_its_holder", async () => {
    const f = fake();
    const set: [string, string][] = [];
    f.deps.adapter.setModel = async (id, model) => void set.push([id, model]);
    f.add({ id: sessionId(1), name: NAME, worker: WORKER });
    const sessions = workerSessions(f.deps);
    // an engine that declares no setModel is refused
    expect(await sessions.setModel(WID, "opus")).toMatchObject({
      ok: false,
      code: "not_supported",
    });
    f.feed = [{ ...f.feed[0], capabilities: sdkCapabilities({ setModel: true }) } as SessionEvent];
    expect(await sessions.setModel(WID, "opus")).toEqual({ ok: true });
    expect(set).toEqual([[sessionId(1), "opus"]]);
    expect(await sessions.setModel(WID, "not a model")).toMatchObject({
      ok: false,
      code: "not_supported",
    });
  });

  test("model_chosen_while_asleep_is_the_one_the_session_continues_with", async () => {
    const { continued, sessions } = asleepWorker();
    expect(await sessions.setModel(WID, "sonnet")).toEqual({ ok: true });
    await sessions.send(WID, "go on");
    expect(continued[0]?.model).toBe("sonnet");
  });

  test("model_a_session_ran_with_last_is_kept_when_it_continues", async () => {
    const { f, continued, sessions } = asleepWorker();
    const feed = [
      {
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 1,
        ts: 1,
        type: "session.started",
        engine: "claude",
        nativeId: "n",
        permissions: "dontAsk",
        model: "opus",
        capabilities: {},
      },
      {
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 2,
        ts: 2,
        type: "session.model",
        model: "haiku",
      },
    ] as never as SessionEvent[];
    f.deps.adapter.feed = async () => feed;
    await sessions.send(WID, "go on");
    expect(continued[0]?.model).toBe("haiku");
  });
});
