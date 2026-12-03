/**
 * sdk sessions through the local session adapter (TASK-FHXB): real holder processes (the testkit's entry, the
 * scripted engine adapter under every engine name), real sockets, real engine processes (`sleep`, `sh`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createFrameDecoder,
  decodeRecord,
  encodeHello,
  FRAME,
  parseBye,
  SDK_TERMINAL_HELLO_BYE,
  SessionError,
  type SessionEvent,
  type SessionSdk,
  type SessionSpec,
} from "@kodel-ai/pipeline-core";
import type { FakeEngineCall, FakeEngineScript } from "../../testkit/src/fake-engine-adapter";
import { managerWakeText } from "../src/manager-watch";
import { processIdentity } from "../src/process-table";
import { wakeText } from "../src/sdk-watcher";
import { sessionDirOf } from "../src/session-paths";
import { type PipesAdapterOptions, PipesSessionAdapter } from "../src/session-pipes";
import { readStatus } from "../src/session-records";
import {
  conversationToResume,
  recordObservedConversation,
  UNKNOWN_CONVERSATION_TEXT,
} from "../src/session-sdk";
import { connectSocket, socketStream } from "../src/session-socket";
import { shortDir, socketSkipReason } from "./helpers/socket-env";

const entry = join(import.meta.dir, "../../testkit/src/fake-engine-holder-entry.ts");
const socketTest = test.skipIf(socketSkipReason !== undefined);
const identity = processIdentity(process.pid);
const PROMPT = "PROMPT-TEXT-never-in-a-file-1234";
const RUN = "r_000000000_0000";

let base: string;
let root: string;
let tmpA: string;
let tmpB: string;
let log: string;
const made: string[] = [];
const adapters: PipesSessionAdapter[] = [];

const make = (over: Partial<PipesAdapterOptions> = {}): PipesSessionAdapter => {
  const adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
    pollMs: 20,
    socket: { roots: { tmpDir: tmpA, systemTmp: tmpB } },
    ...over,
  });
  adapters.push(adapter);
  return adapter;
};

beforeEach(() => {
  base = shortDir("kd-sb-");
  root = shortDir("kd-sr-");
  tmpA = shortDir("kd-sa-");
  tmpB = shortDir("kd-sc-");
  log = join(root, "engine.log");
  made.push(base, root, tmpA, tmpB);
});
afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    for (const row of await adapter.list().catch(() => [])) {
      if (row.status.state === "running" || row.status.childAlive) {
        await adapter.stop(row.id).catch(() => {});
      }
    }
  }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const spec = (
  script: FakeEngineScript,
  sdk: Partial<SessionSdk> = {},
  over: Partial<SessionSpec> = {},
): SessionSpec => ({
  argv: ["sleep", "600"],
  cwd: root,
  mode: "sdk",
  timeoutMs: 120_000,
  env: { FAKE_ENGINE_SCRIPT: JSON.stringify(script), FAKE_ENGINE_LOG: log },
  agent: { engine: "fake", session: "conv-0001" },
  sdk: { engine: "fake", permissions: "dontAsk", prompt: PROMPT, session: "conv-0001", ...sdk },
  ...over,
});

const eventually = async (check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not reached");
};

const calls = (): FakeEngineCall[] => {
  try {
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as FakeEngineCall);
  } catch {
    return [];
  }
};
const sends = () => calls().flatMap((c) => (c.kind === "send" ? [c.text] : []));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const turnsDone = async (adapter: PipesSessionAdapter, id: string, n: number) =>
  eventually(
    async () => (await adapter.feed(id)).filter((e) => e.type === "turn.completed").length >= n,
  );

const filesOf = (dir: string): string =>
  readdirSync(dir)
    .map((f) => {
      try {
        return readFileSync(join(dir, f), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");

describe("sdk sessions through the local adapter (TASK-FHXB)", () => {
  socketTest(
    "fhxb_sdk_session_survives_turns_and_ends_on_stop",
    async () => {
      const adapter = make();
      const marker = "WAKE-ARGV-9999";
      // no echo: what the engine says is its own to show; what drives it must not reach a file by itself
      const started = await adapter.start(
        spec(
          {},
          {
            wake: {
              argv: [process.execPath, "-e", "setTimeout(() => {}, 600000)", marker],
              env: { WATCH_ENV: "WAKE-ENV-4321" },
            },
          },
          {
            name: "kw-sdk",
            env: {
              FAKE_ENGINE_SCRIPT: JSON.stringify({}),
              FAKE_ENGINE_LOG: log,
              MY_VALUE: "ENV-VALUE-5678",
            },
          },
        ),
      );
      const id = started.id;
      await turnsDone(adapter, id, 1);
      expect((await adapter.status(id)).state).toBe("running");
      await adapter.send(id, "second turn");
      await turnsDone(adapter, id, 2);
      expect((await adapter.status(id)).state).toBe("running");
      await adapter.send(id, "third turn");
      await turnsDone(adapter, id, 3);
      expect((await adapter.status(id)).state).toBe("running");
      expect(sends()).toEqual([PROMPT, "second turn", "third turn"]);
      const feed = await adapter.feed(id);
      expect(
        feed.filter((e) => e.type === "turn.started").map((e) => (e as { origin: string }).origin),
      ).toEqual(["start", "person", "person"]);
      // the record of a running sdk session names its socket, and says when the agent last did something
      const dir = sessionDirOf(adapter.place, id);
      await eventually(() => {
        const status = readStatus(dir);
        return typeof status !== "string" && status.lastOutputAt !== undefined;
      }, 8_000);
      const running = readStatus(dir);
      if (typeof running === "string") throw new Error("status");
      expect(running.sock).toBeDefined();
      expect((await adapter.list()).find((row) => row.id === id)?.mode).toBe("sdk");

      const stopped = await adapter.stop(id);
      expect(stopped).toMatchObject({ state: "killed", reason: "stopped" });
      // nothing that drives the session is in any file of its folder
      const text = filesOf(dir);
      for (const secret of [PROMPT, "ENV-VALUE-5678", marker, "WAKE-ENV-4321", "setTimeout"]) {
        expect(text.includes(secret), secret).toBe(false);
      }
      const final = readStatus(dir);
      expect(typeof final !== "string" && final.sock).toBeFalsy();
      expect(readFileSync(join(dir, "tail.txt"), "utf8")).toContain("[turn 3] ok");
    },
    // the holder writes `lastOutputAt` at most every 5 s: longer than a test's default time
    30_000,
  );

  socketTest("fhxb_sdk_starts_without_the_terminal_module", async () => {
    // no PTY probe: this adapter can start no terminal, and an sdk session needs none
    const adapter = make();
    expect(adapter.capabilities()).toMatchObject({ pty: false, sdk: true });
    const started = await adapter.start(spec({}));
    await turnsDone(adapter, started.id, 1);
    expect((await adapter.status(started.id)).state).toBe("running");
    expect((await adapter.stop(started.id)).state).toBe("killed");
    // a holder that has no adapter for the engine refuses at its start, and nothing is left
    await expect(
      adapter.start(spec({}, { engine: "nobody" }, { agent: { engine: "nobody" } })),
    ).rejects.toMatchObject({ code: "HOLDER_BOOT_FAILED" });
  });

  socketTest("fhxb_sdk_permission_request_is_refused_not_awaited", async () => {
    const adapter = make();
    const asked = Date.now();
    const started = await adapter.start(
      spec({
        turns: [
          {
            steps: [
              { kind: "permission", name: "Bash", detail: "rm -rf /tmp/x" },
              { kind: "kodel" },
              { kind: "message", text: "went on" },
            ],
          },
        ],
      }),
    );
    await turnsDone(adapter, started.id, 1);
    expect(Date.now() - asked).toBeLessThan(5_000);
    const feed = await adapter.feed(started.id);
    expect(feed.find((e) => e.type === "permission.denied")).toMatchObject({
      name: "Bash",
      by: "holder",
      detail: "rm -rf /tmp/x",
    });
    expect(feed.find((e) => e.type === "turn.completed")).toMatchObject({ status: "ok" });
  });

  socketTest("fhxb_sdk_stopped_session_resumes_the_same_conversation", async () => {
    const adapter = make();
    const first = await adapter.start(spec({}));
    await turnsDone(adapter, first.id, 1);
    await adapter.stop(first.id);
    const second = await adapter.start(
      spec(
        {},
        { session: undefined, resume: "conv-0001" },
        { agent: { engine: "fake", session: "conv-0001", resumes: first.id } },
      ),
    );
    await turnsDone(adapter, second.id, 1);
    const started = (await adapter.feed(second.id)).find((e) => e.type === "session.started");
    expect(started).toMatchObject({ nativeId: "conv-0001" });
    const agent = (await adapter.list()).find((row) => row.id === second.id)?.agent;
    expect(agent).toEqual({
      engine: "fake",
      session: "conv-0001",
      source: "chosen",
      resumes: first.id,
    });
    const starts = calls().filter((c) => c.kind === "start");
    expect(starts).toEqual([
      { kind: "start", session: "conv-0001", permissions: "dontAsk" },
      { kind: "start", resume: "conv-0001", permissions: "dontAsk" },
    ]);
  });

  socketTest("fhxb_unknown_engine_event_is_skipped_not_fatal", async () => {
    const adapter = make();
    const started = await adapter.start(
      spec({
        turns: [
          {
            steps: [
              { kind: "unknown", why: "type item/teleported" },
              { kind: "unknown", why: "a line that is not JSON" },
              { kind: "kodel" },
            ],
          },
        ],
      }),
    );
    await turnsDone(adapter, started.id, 1);
    await adapter.send(started.id, "and on");
    await turnsDone(adapter, started.id, 2);
    const errors = (await adapter.feed(started.id)).filter((e) => e.type === "error");
    expect(errors.map((e) => (e as { message: string }).message)).toEqual([
      "cannot show an event of fake: type item/teleported",
      "cannot show an event of fake: a line that is not JSON",
    ]);
    expect((await adapter.status(started.id)).state).toBe("running");
  });

  socketTest("fhxb_sdk_socket_frames: over the socket", async () => {
    const adapter = make();
    const started = await adapter.start(
      spec({ turns: [{ steps: [{ kind: "hang" }] }], echo: true }),
    );
    const id = started.id;
    await eventually(async () => (await adapter.feed(id)).some((e) => e.type === "turn.started"));
    const subscription = await adapter.subscribe(id, { native: true });
    const live: SessionEvent[] = [];
    subscription.onEvent((e) => live.push(e));
    expect(subscription.welcome.capabilities.interrupt).toBe(true);
    // queued while the turn runs
    expect(await adapter.send(id, "queued")).toEqual({ bytes: 6 });
    expect(sends()).toEqual([PROMPT]);
    await adapter.interrupt(id);
    await turnsDone(adapter, id, 2);
    expect(sends()).toEqual([PROMPT, "queued"]);
    const feed = await adapter.feed(id);
    expect(feed.find((e) => e.type === "turn.completed")).toMatchObject({ status: "interrupted" });
    await eventually(() => live.filter((e) => e.type === "turn.completed").length >= 2);
    // the replay came first: the session's start is among what the subscriber got
    expect(live.some((e) => e.type === "session.started")).toBe(true);
    // a terminal's hello on the socket
    const status = readStatus(sessionDirOf(adapter.place, id));
    if (typeof status === "string" || status.sock === undefined) throw new Error("sock");
    const stream = socketStream(await connectSocket(status.sock));
    const frames: { type: number; payload: Uint8Array }[] = [];
    const decoder = createFrameDecoder();
    stream.onData((b) => frames.push(...decoder.push(b).frames));
    stream.write(encodeHello({ cols: 80, rows: 24 }));
    await eventually(() => frames.some((f) => f.type === FRAME.BYE));
    const bye = frames.find((f) => f.type === FRAME.BYE);
    expect(bye && parseBye(bye.payload)).toEqual(SDK_TERMINAL_HELLO_BYE);
    let ended = false;
    subscription.onEnd(() => {
      ended = true;
    });
    await adapter.stop(id);
    await eventually(() => ended);
  });

  socketTest(
    "fhxb_attach_on_claude_sdk_explains_the_handover: the adapter refuses a terminal",
    async () => {
      const adapter = make({ ptyProbe: () => ({ ok: true }) });
      const started = await adapter.start(spec({}));
      const id = started.id;
      await turnsDone(adapter, id, 1);
      const answer = await adapter.attachable(id);
      expect(answer).toEqual({
        ok: false,
        reason: `session ${id} is driven over a protocol (mode sdk): it has no terminal to attach to`,
      });
      const error = await adapter.attach(id).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(SessionError);
      expect((error as SessionError).code).toBe("NOT_ATTACHABLE");
      for (const stream of ["stdout", "stderr"] as const) {
        const refused = await adapter.tail(id, 1024, stream).then(
          () => undefined,
          (e: unknown) => e as SessionError,
        );
        expect(refused?.code).toBe("UNSUPPORTED");
        expect(refused?.message).toBe(`session ${id} is driven over a protocol: it has one stream`);
      }
      await eventually(async () => (await adapter.tail(id)).text.includes("[turn 1] ok"));
      expect((await adapter.tail(id)).text).toContain("[tool] mcp__kodel__pipeline_next_step");
    },
  );

  socketTest("fhxb_engine_does_not_outlive_its_holder_unseen", async () => {
    const adapter = make();
    // the engine leaves a process in its group, then ends: the holder ends the group with it
    const pidFile = join(root, "grandchild.pid");
    const started = await adapter.start(
      spec(
        {
          turns: [
            {
              steps: [
                { kind: "wait", ms: 300 },
                { kind: "exit", code: 0 },
              ],
            },
          ],
        },
        {},
        { argv: ["sh", "-c", `sleep 600 & echo $! > ${pidFile}; wait`] },
      ),
    );
    const done = await adapter.wait(started.id, { timeoutMs: 10_000 });
    expect(done.state).toBe("exited");
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    await eventually(() => !alive(grandchild), 5_000);

    // a holder killed without a word: its engine is seen alive, and stop ends it
    if (identity === undefined) return; // the process table is needed to tell a live child
    const second = await adapter.start(spec({}));
    await turnsDone(adapter, second.id, 1);
    const dir = sessionDirOf(adapter.place, second.id);
    const status = readStatus(dir);
    if (typeof status === "string" || !status.holder || !status.child) throw new Error("status");
    process.kill(status.holder.pid, "SIGKILL");
    await eventually(async () => (await adapter.status(second.id)).state !== "running");
    const orphan = await adapter.status(second.id);
    expect(orphan).toMatchObject({ childAlive: true });
    expect(alive(status.child.pid)).toBe(true);
    const after = await adapter.stop(second.id);
    expect(after.childAlive).toBeFalsy();
    await eventually(() => !alive(status.child?.pid ?? 0), 5_000);
  });

  socketTest("fhxb_watcher_does_not_outlive_its_holder_for_long", async () => {
    const adapter = make();
    const pidFile = join(root, "watcher.pid");
    const script = join(root, "watch.js");
    // a watcher with a time of its own (as `kodel wait --timeout`), that says where it is
    writeFileSync(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => { console.log(JSON.stringify({ run: "${RUN}", outcome: "gave_up", run_over: false })); process.exit(2); }, 2000);`,
    );
    const started = await adapter.start(
      spec(
        {},
        { wake: { argv: [process.execPath, script], env: { PATH: process.env.PATH ?? "" } } },
      ),
    );
    await eventually(() => existsSync(pidFile));
    const watcher = Number(readFileSync(pidFile, "utf8"));
    const status = readStatus(sessionDirOf(adapter.place, started.id));
    if (typeof status === "string" || !status.holder) throw new Error("status");
    process.kill(status.holder.pid, "SIGKILL");
    const killed = Date.now();
    await eventually(() => !alive(watcher), 6_000);
    expect(Date.now() - killed).toBeLessThan(6_000);
  });

  socketTest("fhxb_holder_tells_the_agent_once_per_decision: through a real holder", async () => {
    const adapter = make();
    const seen = join(root, "watch.seen");
    const script = join(root, "watch.js");
    // the first look finds a decision a second later; every later one finds the run waiting, and gives up late
    writeFileSync(
      script,
      `const fs = require("node:fs");
if (!fs.existsSync(${JSON.stringify(seen)})) {
  fs.writeFileSync(${JSON.stringify(seen)}, "1");
  setTimeout(() => { console.log(JSON.stringify({ run: "${RUN}", outcome: "decided", run_over: false, last_decision: { seq: 41, at: Date.now(), what: 'approved at "plan"' } })); }, 1000);
} else setTimeout(() => {}, 600000);`,
    );
    const started = await adapter.start(
      spec(
        {},
        { wake: { argv: [process.execPath, script], env: { PATH: process.env.PATH ?? "" } } },
      ),
    );
    await turnsDone(adapter, started.id, 2);
    await new Promise((r) => setTimeout(r, 500));
    expect(sends()).toEqual([PROMPT, wakeText(RUN, 'approved at "plan"')]);
    const origins = (await adapter.feed(started.id))
      .filter((e) => e.type === "turn.started")
      .map((e) => (e as { origin: string }).origin);
    expect(origins).toEqual(["start", "wake"]);
  });

  socketTest(
    "jegn_manager_holder_shows_the_persons_words_wakes_on_children_and_does_not_end_on_a_quiet_turn",
    async () => {
      const adapter = make();
      const script = join(root, "children.js");
      const seen = join(root, "children.seen");
      const run = "r_0mx111111_aaaa";
      // the first look finds a gate of a child; every later one finds the same state
      writeFileSync(
        script,
        `const fs = require("node:fs");
const sign = ${JSON.stringify(`{"v":1,"signs":{"${run}":"gate:review:1"}}`)};
if (!fs.existsSync(${JSON.stringify(seen)})) fs.writeFileSync(${JSON.stringify(seen)}, "1");
console.log(sign);`,
      );
      const started = await adapter.start(
        spec(
          {},
          {
            prompt: `RULES-AND-RECAP\n\n${PROMPT}`,
            personText: "what the person said",
            wake: {
              argv: [process.execPath, script],
              env: { PATH: process.env.PATH ?? "" },
              kind: "children",
            },
          },
          { name: "km-1", origin: "cli" },
        ),
      );
      await turnsDone(adapter, started.id, 2);
      const feed = await adapter.feed(started.id);
      // the feed shows what the person said, not the rules, the recap or the prompt
      const said = feed.filter((e) => e.type === "message.person");
      expect(said.map((e) => (e as { text: string }).text)).toEqual(["what the person said"]);
      expect(sends()[0]).toContain("RULES-AND-RECAP");
      // the wake-up is the fixed text and the turn is a wake turn; the quiet first turn did not end the session
      expect(sends()[1]).toBe(managerWakeText(1, ["gate"]));
      expect(
        feed.filter((e) => e.type === "turn.started").map((e) => (e as { origin: string }).origin),
      ).toEqual(["start", "wake"]);
      expect((await adapter.status(started.id)).state).toBe("running");
      expect(sends()[1]).not.toContain(run);
      await adapter.stop(started.id);
    },
  );

  socketTest("fhxb_observed_conversation_id_is_written_once_by_the_holder", async () => {
    const adapter = make();
    const started = await adapter.start(
      spec(
        { observed: true, nativeId: "thread-0001", readyMs: 1_000 },
        { engine: "codex", session: undefined },
        { agent: { engine: "codex" } },
      ),
    );
    const dir = sessionDirOf(adapter.place, started.id);
    const read = () =>
      JSON.parse(readFileSync(join(dir, "agent.json"), "utf8")) as Record<string, unknown>;
    // before the engine answered: no id
    expect(read()).toEqual({ v: 1, engine: "codex" });
    const before = statSync(join(dir, "agent.json")).ino;
    await eventually(() => read().session !== undefined);
    expect(read()).toEqual({ v: 1, engine: "codex", session: "thread-0001", source: "observed" });
    expect(statSync(join(dir, "agent.json")).ino).not.toBe(before);
    // once: a record that names a conversation is never replaced
    const after = readFileSync(join(dir, "agent.json"), "utf8");
    expect(recordObservedConversation(dir, "thread-0002")).toBe(false);
    expect(readFileSync(join(dir, "agent.json"), "utf8")).toBe(after);
    const decoded = decodeRecord("agent", read());
    expect(decoded.ok).toBe(true);
    // the golden the fixtures script takes from a real holder
    const golden = JSON.parse(
      readFileSync(
        join(import.meta.dir, "../../../fixtures/session-formats/v1/agent-observed.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect({ ...read(), session: "MASKED" }).toEqual({ ...golden, session: "MASKED" });
    // a continuation needs the id
    expect(conversationToResume({ session: "thread-0001" })).toBe("thread-0001");
    expect(() => conversationToResume({})).toThrow(UNKNOWN_CONVERSATION_TEXT);
    expect(UNKNOWN_CONVERSATION_TEXT).toBe("the id of the agent's conversation is not known");
  });
});
