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
import { CLAUDE_CAPABILITIES, ClaudeSdkAdapter, replayClaudeStream } from "../src/claude-sdk";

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

/** An event in a line, without what it says: the sequence of a real stream, whatever language it was in. */
const outline = (event: EngineEvent): string =>
  event.type === "message.completed" ? event.type : shape(event);

describe("fhxb the recorded streams of claude", () => {
  test("fhxb_claude_recorded_stream_gives_normalized_events", () => {
    const replay = replayClaudeStream(recorded("gate"));
    // The words stream in pieces before each whole message; the rest, in order.
    expect(replay.events.filter((e) => e.type === "message.delta").length).toBeGreaterThan(10);
    expect(replay.events.filter((e) => e.type !== "message.delta").map(outline)).toEqual([
      // Every turn of claude begins with its init: the holder takes it for a turn only when none runs.
      "turn.begun",
      // claude 2.1.332 defers MCP tools: it looks kodel's up before it calls them.
      "tool.started toolu_01 ToolSearch",
      "tool.completed toolu_01 ok",
      "usage.limits",
      "tool.started toolu_02 mcp__kodel__pipeline_next_step",
      "tool.completed toolu_02 ok",
      "tool.started toolu_03 Agent",
      "tool.started toolu_04 Write",
      // A subagent's call of a kodel tool is a tool call like any other (the watcher's `lastCall` sees it).
      "tool.started toolu_05 ToolSearch",
      "tool.completed toolu_05 ok",
      "tool.started toolu_06 mcp__kodel__pipeline_attachment_list",
      "tool.completed toolu_06 ok",
      // The subagent's end; it never ran in the background, so no start of it was said.
      "task.completed",
      "tool.completed toolu_03 ok",
      "tool.completed toolu_04 ok",
      "tool.started toolu_07 mcp__kodel__pipeline_complete_step",
      "tool.completed toolu_07 ok",
      "message.completed",
      "turn.completed ok",
      // The holder's message after the person's decision: the next turn of the same process.
      "turn.begun",
      "tool.started toolu_08 mcp__kodel__pipeline_next_step",
      "tool.completed toolu_08 ok",
      "message.completed",
      "turn.completed ok",
    ]);
    // The values the contract names. claude says the use of every window in `unifiedWindows`.
    expect(replay.events.find((e) => e.type === "usage.limits")).toEqual({
      type: "usage.limits",
      windows: [{ name: "seven_day", used: 0.57, resets_at: 1_796_126_400_000 }],
    });
    // claude's `total_cost_usd` is what the conversation cost so far: a turn costs the difference.
    const ends = replay.events.filter((e) => e.type === "turn.completed");
    expect(ends[0]).toEqual({
      type: "turn.completed",
      status: "ok",
      cost: { usd: 0.1663421 },
      tokens: { input: 12, output: 1089, cache_read: 136613, cache_write: 18798 },
      // the last call of the turn, and the window of the model that did most of it
      context: { used: 32849, window: 1_000_000 },
    });
    expect(ends[1]?.type === "turn.completed" && ends[1].cost?.usd).toBeCloseTo(0.010396, 6);
    expect(
      replay.events.find((e) => e.type === "tool.started" && e.tool === "toolu_04"),
    ).toMatchObject({ summary: "/work/project/greeting.txt" });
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
    // The capabilities: all eleven keys, what the recorded streams show.
    expect(Object.keys(CLAUDE_CAPABILITIES).sort()).toEqual([...SDK_CAPABILITY_KEYS].sort());
    expect(CLAUDE_CAPABILITIES).toEqual({
      interrupt: true,
      steer: false,
      setModel: true,
      setEffort: true,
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
    // An interrupt kodel asked for ends the turn `interrupted`, not `error` (claude says
    // `error_during_execution`), and the next message is a turn of the same process.
    const interrupt = replayClaudeStream(recorded("interrupt")).events;
    expect(interrupt.filter((e) => e.type !== "message.delta").map(outline)).toEqual([
      "turn.begun",
      "turn.completed interrupted",
      "turn.begun",
      "tool.started toolu_13 ToolSearch",
      "tool.completed toolu_13 ok",
      "usage.limits",
      "tool.started toolu_14 mcp__kodel__pipeline_next_step",
      "tool.completed toolu_14 ok",
      "message.completed",
      "turn.completed ok",
    ]);
    const cut = interrupt.filter((e) => e.type === "turn.completed");
    expect(cut[0]).toMatchObject({ status: "interrupted", cost: { usd: 0.0550528 } });
    expect(cut[1]?.type === "turn.completed" && cut[1].cost?.usd).toBeCloseTo(0.068697, 6);
  });

  test("fhxb_claude_resumed_conversation_keeps_its_id_and_its_cost_is_not_guessed", () => {
    // `--resume <id>` keeps the id: the new process says the id of the conversation it continues.
    const asked = recorded("permission");
    const resumed = recorded("resume");
    const idOf = (text: string) => /"subtype":"init"[^\n]*?"session_id":"([^"]+)"/.exec(text)?.[1];
    expect(idOf(resumed)).toBeDefined();
    expect(idOf(resumed)).toBe(idOf(asked));
    // Its `total_cost_usd` counts what the conversation cost before: its first turn names no cost.
    const events = replayClaudeStream(resumed, { resumed: true }).events;
    expect(events.filter((e) => e.type !== "message.delta").map(outline)).toEqual([
      "turn.begun",
      "message.completed",
      "usage.limits",
      "turn.completed ok",
    ]);
    const end = events.find((e) => e.type === "turn.completed");
    expect(end).toEqual({
      type: "turn.completed",
      status: "ok",
      tokens: { input: 4, output: 6, cache_read: 30386, cache_write: 345 },
      context: { used: 30741, window: 1_000_000 },
    });
  });

  test("fhxb_sdk_permission_request_is_refused_not_awaited: the recorded claude stream", () => {
    const replay = replayClaudeStream(recorded("permission"));
    // With `--permission-prompts none` claude asks nothing: what the lists do not allow it refuses itself, and
    // says so at the end of the turn (a subagent's refusal among them).
    expect(replay.permissions).toEqual([]);
    expect(replay.responses).toEqual([]);
    expect(replay.events.filter((e) => e.type !== "message.delta").map(outline)).toEqual([
      "turn.begun",
      "tool.started toolu_09 Agent",
      "tool.started toolu_10 Read",
      "usage.limits",
      "tool.completed toolu_10 ok",
      "tool.started toolu_11 WebFetch",
      "tool.completed toolu_11 failed",
      "task.completed",
      "tool.completed toolu_09 ok",
      "tool.started toolu_12 Edit",
      "tool.completed toolu_12 failed",
      "message.completed",
      "permission.denied WebFetch by engine",
      "permission.denied Edit by engine",
      "turn.completed ok",
    ]);
    expect(replay.events.find((e) => e.type === "permission.denied" && e.name === "Edit")).toEqual({
      type: "permission.denied",
      name: "Edit",
      by: "engine",
      detail: "/work/project/.kodel/config.yaml",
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
    expect(replay.events.map(shape)).toEqual([
      "turn.begun",
      "message.completed Hello.",
      "turn.completed ok",
    ]);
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
      "turn.begun",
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
