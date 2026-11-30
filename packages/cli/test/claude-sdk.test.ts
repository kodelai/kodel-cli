/**
 * The claude engine adapter of sdk sessions (TASK-FHXB): its recorded streams read into the events of the contract,
 * and the live adapter driving a fake `claude` that speaks stream-json (a real process, no socket).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent, EngineListener, EngineSession } from "@kodel-ai/local";
import { SDK_CAPABILITY_KEYS } from "@kodel-ai/pipeline-core";
import { type FakeClaudeTurn, writeFakeClaudeStream } from "../../testkit/src/fake-claude-stream";
import { agentProfile } from "../src/agent-profiles";
import {
  CLAUDE_CAPABILITIES,
  CLAUDE_DENY_MESSAGE,
  ClaudeSdkAdapter,
  replayClaudeStream,
} from "../src/claude-sdk";

const STREAMS = join(import.meta.dir, "../../../fixtures/engine-streams/claude/v2.1.332");
const recorded = (scenario: string) => readFileSync(join(STREAMS, `${scenario}.jsonl`), "utf8");
const ID = "11111111-2222-4333-8444-555555555555";

/** What an event says, without the long values: enough to compare a sequence. */
const shape = (event: EngineEvent): string => {
  switch (event.type) {
    case "message.delta":
    case "message.completed":
      return `${event.type} ${event.text}`;
    case "tool.started":
      return `${event.type} ${event.tool} ${event.name}`;
    case "tool.completed":
      return `${event.type} ${event.tool} ${event.ok ? "ok" : "failed"}`;
    case "turn.completed":
      return `${event.type} ${event.status}`;
    case "permission.denied":
      return `${event.type} ${event.name} by ${event.by}`;
    default:
      return event.type;
  }
};

describe("fhxb the recorded streams of claude", () => {
  test("fhxb_claude_recorded_stream_gives_normalized_events", () => {
    const replay = replayClaudeStream(recorded("gate"));
    expect(replay.events.map(shape)).toEqual([
      "message.delta I will ask the engine ",
      "message.delta for the next step.",
      "message.completed I will ask the engine for the next step.",
      "tool.started toolu_01 mcp__kodel__pipeline_next_step",
      "tool.completed toolu_01 ok",
      "usage.limits",
      "tool.started toolu_02 Task",
      // A subagent's call of a kodel tool is a tool call like any other (the watcher's `lastCall` sees it).
      "tool.started toolu_03 mcp__kodel__pipeline_attachment_list",
      "tool.completed toolu_03 ok",
      "tool.completed toolu_02 ok",
      "tool.started toolu_04 Bash",
      "tool.completed toolu_04 ok",
      "tool.started toolu_05 mcp__kodel__pipeline_complete_step",
      "tool.completed toolu_05 ok",
      "message.delta The step is done; the run waits for the person at review.",
      "message.completed The step is done; the run waits for the person at review.",
      "turn.completed ok",
      "tool.started toolu_06 mcp__kodel__pipeline_next_step",
      "tool.completed toolu_06 ok",
      "message.completed The run is done.",
      "turn.completed ok",
    ]);
    // The values the contract names.
    expect(replay.events.find((e) => e.type === "usage.limits")).toEqual({
      type: "usage.limits",
      windows: [{ name: "five_hour", used: 0.82, resets_at: 1_795_003_600_000 }],
    });
    expect(replay.events.find((e) => e.type === "turn.completed")).toEqual({
      type: "turn.completed",
      status: "ok",
      cost: { usd: 0.4211 },
      tokens: { input: 12, output: 340, cache_read: 9000, cache_write: 800 },
    });
    expect(
      replay.events.find((e) => e.type === "tool.started" && e.tool === "toolu_04"),
    ).toMatchObject({ summary: "printf hello > greeting.txt" });
    expect(replay.subagentKodelCalls).toEqual(["mcp__kodel__pipeline_attachment_list"]);
    // The native channel: complete events only, never a partial one.
    const adapter = new ClaudeSdkAdapter();
    for (const type of ["system", "assistant", "user", "result", "rate_limit_event"]) {
      expect(adapter.isWhole({ type }), type).toBe(true);
    }
    for (const type of [
      "stream_event",
      "control_request",
      "control_response",
      "tool_progress",
      "x",
    ]) {
      expect(adapter.isWhole({ type }), type).toBe(false);
    }
    expect(replay.heldBack).toBeGreaterThanOrEqual(8);
    expect(replay.whole).toBeGreaterThan(10);
    // The capabilities: all ten keys, what the recorded streams show.
    expect(Object.keys(CLAUDE_CAPABILITIES).sort()).toEqual([...SDK_CAPABILITY_KEYS].sort());
    expect(CLAUDE_CAPABILITIES).toEqual({
      interrupt: true,
      steer: false,
      setModel: false,
      rewind: false,
      fork: false,
      compact: false,
      turnDiff: false,
      todo: false,
      usageLimits: true,
      nativeAttach: "sequential",
    });
    expect(adapter.isKodelCall("mcp__kodel__pipeline_next_step")).toBe(true);
    expect(adapter.isKodelCall("mcp__other__pipeline_next_step")).toBe(false);
    expect(adapter.isKodelCall("Bash")).toBe(false);
    // An interrupt kodel asked for ends the turn `interrupted`, not `error`.
    expect(replayClaudeStream(recorded("interrupt")).events.map(shape)).toEqual([
      "message.delta One, two, three, ",
      "turn.completed interrupted",
      "tool.started toolu_21 mcp__kodel__pipeline_next_step",
      "tool.completed toolu_21 ok",
      "message.completed The run is done.",
      "turn.completed ok",
    ]);
  });

  test("fhxb_sdk_permission_request_is_refused_not_awaited: the recorded claude stream", () => {
    const replay = replayClaudeStream(recorded("permission"));
    expect(replay.permissions).toEqual(["Write"]);
    expect(replay.responses).toEqual([
      {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: "perm-1",
          response: { behavior: "deny", message: CLAUDE_DENY_MESSAGE },
        },
      },
    ]);
    expect(replay.events.map(shape)).toEqual([
      "tool.started toolu_11 Write",
      "tool.completed toolu_11 failed",
      "tool.started toolu_12 Bash",
      "tool.completed toolu_12 failed",
      "message.completed I may not write there, and the command was refused.",
      "permission.denied Write by engine",
      "permission.denied Bash by engine",
      "turn.completed ok",
    ]);
    expect(replay.events.find((e) => e.type === "permission.denied" && e.name === "Bash")).toEqual({
      type: "permission.denied",
      name: "Bash",
      by: "engine",
      detail: "rm -rf /work/other",
    });
  });

  test("fhxb_unknown_engine_event_is_skipped_not_fatal: the recorded claude stream", () => {
    const replay = replayClaudeStream(recorded("unknown"));
    expect(replay.unknown).toEqual(["an event of type tool_progress", "a line that is not JSON"]);
    // A request kodel does not serve is answered, so claude does not wait on it.
    expect(replay.responses).toEqual([
      {
        type: "control_response",
        response: {
          subtype: "error",
          request_id: "hook-1",
          error: "kodel does not serve hook_callback requests",
        },
      },
    ]);
    // What came after is read as before.
    expect(replay.events.map(shape)).toEqual(["message.completed Hello.", "turn.completed ok"]);
  });
});

// ── the live adapter on a fake claude ───────────────────────────────────────

const hasNode = spawnSync("node", ["--version"]).status === 0;
const nodeTest = test.skipIf(!hasNode);
if (!hasNode) console.log("skipped: the live claude adapter tests need node on PATH");

const made: string[] = [];
const sessions: EngineSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) {
    try {
      process.kill(-session.pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Heard {
  events: EngineEvent[];
  unknown: string[];
  permissions: { name: string; at: number }[];
  exit?: { code: number | null; signal: string | null };
  native: Record<string, unknown>[];
}

const until = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function startFake(
  turns: FakeClaudeTurn[],
  options: { version?: string; permissions?: "dontAsk" | "auto"; resume?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "kodel-claude-sdk-"));
  made.push(dir);
  const fake = writeFakeClaudeStream({
    dir,
    turns,
    ...(options.version === undefined ? {} : { version: options.version }),
  });
  const profile = agentProfile("claude");
  if (profile === undefined) throw new Error("no claude profile");
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: "{}",
    allowed: profile.allowlist(["pipeline_next_step"]),
    denied: profile.denylist("/proj", "/state"),
    ...(options.resume ? { resume: ID } : { sessionId: ID }),
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
  });
  argv[0] = fake.program;
  const heard: Heard = { events: [], unknown: [], permissions: [], native: [] };
  const started = Date.now();
  const listener: EngineListener = {
    event: (event) => heard.events.push(event),
    native: (raw) => heard.native.push(raw),
    // As the holder does: refused at once.
    permission: (request) => {
      heard.permissions.push({ name: request.name, at: Date.now() - started });
      request.refuse();
    },
    unknown: (why) => heard.unknown.push(why),
    exit: (exit) => {
      heard.exit = exit;
    },
  };
  const session = await new ClaudeSdkAdapter().start(
    {
      argv,
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      permissions: options.permissions ?? "dontAsk",
      ...(options.resume ? { resume: ID } : { session: ID }),
    },
    listener,
  );
  sessions.push(session);
  return { fake, session, heard };
}

const turnsDone = (heard: Heard) => heard.events.filter((e) => e.type === "turn.completed");

describe("fhxb the live claude adapter", () => {
  nodeTest("fhxb_sdk_permission_request_is_refused_not_awaited: a fake claude asks", async () => {
    const { fake, session, heard } = await startFake([
      {
        steps: [{ ask: "Bash", input: { command: "kodel gate r_x approve" } }, { say: "refused" }],
      },
    ]);
    const ready = await session.ready;
    expect(ready).toEqual({ nativeId: ID, engineVersion: "2.1.332" });
    const sent = Date.now();
    session.send("try it");
    await until(() => turnsDone(heard).length === 1);
    expect(Date.now() - sent).toBeLessThan(5_000);
    expect(heard.permissions.map((p) => p.name)).toEqual(["Bash"]);
    expect(turnsDone(heard)).toEqual([
      {
        type: "turn.completed",
        status: "ok",
        cost: { usd: 0.01 },
        tokens: { input: 10, output: 5 },
      },
    ]);
    // claude got kodel's refusal, and the turn went on.
    const answer = fake.events().find((e) => e.event === "answer") as
      | { answer: { response: { behavior: string } } }
      | undefined;
    expect(answer?.answer.response.behavior).toBe("deny");
    expect(heard.events.map((e) => e.type)).toContain("message.completed");
    session.end();
    await until(() => heard.exit !== undefined);
    expect(heard.exit).toEqual({ code: 0, signal: null });
    // The start: the argv of the profile, the conversation chosen, the mark of a session.
    expect(fake.starts()).toEqual([
      expect.objectContaining({
        session: ID,
        resumed: false,
        permissionMode: "dontAsk",
        engine: "1",
      }),
    ]);
  });

  nodeTest("fhxb_unknown_engine_event_is_skipped_not_fatal: a fake claude", async () => {
    const { session, heard } = await startFake([
      { steps: [{ unknown: true }, { say: "still here" }] },
    ]);
    await session.ready;
    session.send("go");
    await until(() => turnsDone(heard).length === 1);
    expect(heard.unknown).toEqual([
      "an event of type fake_event_of_a_newer_claude",
      "a line that is not JSON",
    ]);
    expect(heard.events.map((e) => e.type)).toEqual([
      "message.delta",
      "message.delta",
      "message.completed",
      "turn.completed",
    ]);
    expect(heard.exit).toBeUndefined();
  });

  nodeTest("fhxb_claude_interrupt_ends_the_turn_and_a_resume_keeps_the_id", async () => {
    const { fake, session, heard } = await startFake(
      [{ steps: [{ say: "counting" }, { hang: true }] }, { steps: [{ say: "again" }] }],
      { resume: true, permissions: "auto" },
    );
    expect((await session.ready).nativeId).toBe(ID);
    session.send("count");
    await until(() => heard.events.some((e) => e.type === "message.completed"));
    session.interrupt();
    await until(() => turnsDone(heard).length === 1);
    expect(turnsDone(heard)[0]).toMatchObject({ status: "interrupted" });
    // The next turn is an ordinary one.
    session.send("go on");
    await until(() => turnsDone(heard).length === 2);
    expect(turnsDone(heard)[1]).toMatchObject({ status: "ok" });
    expect(fake.starts()[0]).toMatchObject({ session: ID, resumed: true, permissionMode: "auto" });
    expect(
      fake
        .events()
        .filter((e) => e.event === "control")
        .map((e) => e.subtype),
    ).toEqual(["initialize", "interrupt"]);
    // What the turns got is the text as it was sent, as a user message of the stream.
    expect(
      fake
        .events()
        .filter((e) => e.event === "turn")
        .map((e) => e.text),
    ).toEqual(["count", "go on"]);
  });

  nodeTest("fhxb_engine_binary_and_version_come_from_outside: the claude adapter", async () => {
    // Any version starts, with no refusal and no warning (D-8); the version is only shown.
    for (const version of ["0.0.1", "99.0.0"]) {
      const { session, heard } = await startFake([{ steps: [{ say: "hi" }] }], { version });
      expect(await session.ready).toEqual({ nativeId: ID, engineVersion: version });
      session.send("hello");
      await until(() => turnsDone(heard).length === 1);
      expect(heard.events.filter((e) => e.type === "error")).toEqual([]);
      expect(heard.unknown).toEqual([]);
      session.end();
      await until(() => heard.exit !== undefined);
    }
  });
});
