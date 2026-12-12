/**
 * opencode as a background agent (TASK-FHXB): its profile (the launch and what it carries), its recorded streams, and
 * the live adapter driving a fake `opencode serve` over real loopback HTTP and server-sent events, with a password (a
 * real process, no unix socket).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent, EngineListener, EngineSession } from "@kodel-ai/local";
import {
  type FakeOpencodeTurn,
  writeFakeOpencodeServer,
} from "../../testkit/src/fake-opencode-server";
import { AGENT_PROFILES, agentProfile, workerEngines } from "../src/agent-profiles";
import {
  OPENCODE_CAPABILITIES,
  OPENCODE_DENY_MESSAGE,
  type OpencodeRule,
  OpencodeSdkAdapter,
  opencodeArgvProblem,
  opencodeEnv,
  opencodeLaunchOf,
  opencodeModel,
  opencodeRules,
  opencodeSessionId,
  opencodeTampered,
  replayOpencodeStream,
} from "../src/opencode-worker";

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
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

const SERVER = {
  exec: "/usr/bin/node",
  args: ["/opt/kodel/kodel.js"],
  root: "/proj",
  stateDir: "/state",
};
const opencode = () => {
  const profile = agentProfile("opencode");
  if (profile === undefined) throw new Error("no opencode profile");
  return profile;
};
const SERVED = ["pipeline_next_step", "pipeline_complete_step", "pipeline_decide_gate"];

const argvOf = (permissions: "dontAsk" | "auto", stateBase = "/state") => {
  const profile = opencode();
  return profile.workerArgv({
    mechanism: "sdk",
    prompt: "PROMPT-never-in-argv",
    mcpConfig: profile.mcpConfig(SERVER),
    allowed: profile.allowlist(SERVED),
    denied: profile.denylist("/proj", stateBase),
    permissions,
    model: "openai/gpt-5.4-mini",
  });
};

describe("fhxb the opencode profile", () => {
  test("fhxb_codex_and_opencode_launch_carries_the_limits", () => {
    const profile = opencode();
    expect(profile.mechanisms).toEqual(["sdk"]);
    expect(profile.namesConversation).toBeUndefined();
    const argv = argvOf("dontAsk");
    // Its own server, on stdin, on a port the system picks, on loopback.
    expect(argv.slice(0, 7)).toEqual([
      "opencode",
      "serve",
      "--stdio",
      "--port",
      "0",
      "--hostname",
      "127.0.0.1",
    ]);
    const launch = opencodeLaunchOf(argv);
    if (!launch.ok) throw new Error(launch.problem);
    expect(launch.serve).toEqual(argv.slice(0, 7));
    // kodel's server: the one MCP server, a worker by its argv (not by an environment), the state base in its own
    // environment, no Code Mode, a call as long as a step's check; no snapshot of the project, no sharing.
    expect(launch.config).toEqual({
      mcp: {
        servers: {
          kodel: {
            type: "local",
            command: [
              "/usr/bin/node",
              "/opt/kodel/kodel.js",
              "--root",
              "/proj",
              "mcp",
              "--role",
              "worker",
              "--no-decisions",
              "--no-wait-hint",
            ],
            environment: { KODEL_STATE_DIR: "/state" },
            codemode: false,
            timeout: { startup: 30_000, execution: 3_600_000 },
          },
        },
      },
      snapshots: false,
      share: "disabled",
    });
    // The rules of dontAsk: everything denied, claude's list allowed (the decision tools never), the deny list last.
    const rule = (
      action: string,
      resource: string,
      effect: OpencodeRule["effect"],
    ): OpencodeRule => ({
      action,
      resource,
      effect,
    });
    expect(launch.rules[0]).toEqual(rule("*", "*", "deny"));
    expect(launch.rules.slice(1, 10)).toEqual([
      rule("kodel_pipeline_next_step", "*", "allow"),
      rule("kodel_pipeline_complete_step", "*", "allow"),
      ...["read", "edit", "glob", "grep", "shell", "subagent", "external_directory"].map((a) =>
        rule(a, "*", "allow"),
      ),
    ]);
    const denied = launch.rules.slice(10);
    expect(denied.every((r) => r.effect === "deny")).toBe(true);
    for (const path of [
      ".kodel/runs/**",
      ".kodel/pipelines/**",
      ".kodel/tasks/**",
      ".kodel/config.yaml",
      ".kodel/proposals/**",
      ".mcp.json",
      ".claude/settings*.json",
      "opencode.json",
      "opencode.jsonc",
      ".opencode/**",
    ]) {
      // Each path twice: as the session folder spells it, and under any folder (the main checkout's spelling).
      expect(denied).toContainEqual(rule("edit", path, "deny"));
      expect(denied).toContainEqual(rule("edit", `*/${path}`, "deny"));
    }
    expect(denied).toContainEqual(rule("edit", "/state/*", "deny"));
    for (const spelling of ["*kodel*", "*main.ts*", "*kodel.js*"]) {
      for (const verb of ["gate*", "ack*", "wait r_*", "task approve*", "agent stop*"]) {
        expect(denied).toContainEqual(rule("shell", `${spelling} ${verb}`, "deny"));
      }
    }
    expect(denied.slice(-4)).toEqual([
      rule("kodel_pipeline_decide_gate", "*", "deny"),
      rule("kodel_pipeline_accept_change", "*", "deny"),
      rule("kodel_pipeline_answer_question", "*", "deny"),
      rule("kodel_manager_cancel_run", "*", "deny"),
    ]);
    // auto: everything allowed but the same deny list.
    const auto = opencodeLaunchOf(argvOf("auto"));
    if (!auto.ok) throw new Error(auto.problem);
    expect(auto.rules).toEqual([rule("*", "*", "allow"), ...denied]);
    expect(opencodeRules("auto", ["read *"], ["edit x"])).toEqual([
      rule("*", "*", "allow"),
      rule("edit", "x", "deny"),
    ]);

    // Neither the prompt, the model nor any password is in the argv.
    const joined = argv.join(" ");
    for (const absent of ["PROMPT", "gpt-5.4", "PASSWORD", "password"]) {
      expect(joined).not.toContain(absent);
    }
    expect(opencodeArgvProblem(argv, { mechanism: "sdk", program: "opencode" })).toBeUndefined();
    // Read back: anything that is not kodel's own is refused.
    const swap = (from: string, to: string) => argv.map((a) => a.split(from).join(to));
    for (const [bad, why] of [
      [[...argv, "--print-logs", "x"], '"--print-logs" is not kodel\'s own'],
      [argv.filter((_, i) => i !== 2), '"--stdio" is missing'],
      [
        swap('"--role","worker",', ""),
        "the kodel server is not a worker's (mcp --role worker is missing)",
      ],
      [swap('"codemode":false', '"codemode":true'), "the kodel server is in Code Mode"],
      [
        swap('"servers":{"kodel"', '"servers":{"other":{"type":"local","command":["x"]},"kodel"'),
        "a server that is not kodel's",
      ],
      [swap('"snapshots":false', '"plugins":[]'), '"plugins" of the config is not kodel\'s own'],
      [
        swap(
          '"action":"kodel_pipeline_decide_gate","resource":"*","effect":"deny"',
          '"action":"kodel_pipeline_decide_gate","resource":"*","effect":"allow"',
        ),
        "the decision tools are not denied",
      ],
      [
        swap(
          '{"action":"kodel_pipeline_accept_change","resource":"*","effect":"deny"}',
          '{"action":"kodel_pipeline_accept_change","resource":"*","effect":"deny"},{"action":"*","resource":"*","effect":"allow"}',
        ),
        "a rule after the denials allows again",
      ],
    ] as const) {
      expect(opencodeArgvProblem(bad, { mechanism: "sdk", program: "opencode" }), why).toContain(
        why,
      );
    }
    expect(opencodeArgvProblem(argv, { mechanism: "terminal", program: "opencode" })).toBe(
      "opencode can be a worker only with worker: sdk",
    );
    expect(() =>
      profile.workerArgv({
        mechanism: "print",
        prompt: "p",
        mcpConfig: profile.mcpConfig(SERVER),
        allowed: [],
        denied: [],
      }),
    ).toThrow("opencode can be a worker only with worker: sdk");

    // A clean environment: no other program's tokens, no kodel variables, no opencode setting of the person.
    expect(
      opencodeEnv({
        PATH: "/bin",
        HOME: "/home/u",
        XDG_DATA_HOME: "/home/u/.local/share",
        CLAUDE_CODE_MESSAGING_TOKEN: "secret-token-value",
        OPENAI_API_KEY: "sk-secret",
        OPENCODE_CONFIG: "/home/u/other.json",
        OPENCODE_SERVER_PASSWORD: "theirs",
        KODEL_STATE_DIR: "/state",
        LC_ALL: "C",
      }),
    ).toEqual({
      PATH: "/bin",
      HOME: "/home/u",
      XDG_DATA_HOME: "/home/u/.local/share",
      LC_ALL: "C",
    });
    expect(profile.env).toBe(opencodeEnv);

    // The id kodel chooses; the model as opencode names it.
    expect(opencodeSessionId("7F3B2A9C-1d4e-4f6a-9b8c-0d1e2f3a4b5c")).toBe(
      "ses_7f3b2a9c1d4e4f6a9b8c0d1e2f3a4b5c",
    );
    expect(profile.conversationId?.("7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c")).toBe(
      "ses_7f3b2a9c1d4e4f6a9b8c0d1e2f3a4b5c",
    );
    expect(opencodeModel("openai/gpt-5.4-mini")).toEqual({
      providerID: "openai",
      id: "gpt-5.4-mini",
    });
    expect(opencodeModel("lmstudio/qwen/qwen3")).toEqual({
      providerID: "lmstudio",
      id: "qwen/qwen3",
    });
    expect(opencodeModel("gpt-5.4-mini")).toBeUndefined();

    // A profile in the table: a worker with no profile (sdk is the default), not where the block says otherwise.
    expect(Object.keys(AGENT_PROFILES)).toContain("opencode");
    expect(workerEngines({})).toEqual(["claude", "codex", "opencode"]);
    expect(workerEngines({ opencode: { worker: "sdk" } })).toEqual(["claude", "codex", "opencode"]);
    expect(profile.attachHint({ name: "kw-r_x", session: "ses_1", workdir: "/w" })).toBe(
      "kw-r_x is driven by kodel over opencode's own protocol (worker: sdk): its own TUI cannot join it now. To take the conversation over: kodel agent stop kw-r_x, then opencode --session ses_1 in /w. kodel agent logs kw-r_x shows what it does",
    );
    // The prompts name the tools as opencode has them.
    expect(profile.startPrompt("r_x", "t", "/w")).toContain(
      "Call pipeline_next_step with run_id r_x",
    );
    expect(profile.startPrompt("r_x", "t", "/w")).toEndWith(
      "Here kodel's tools are named kodel_<tool>: pipeline_next_step is kodel_pipeline_next_step.",
    );
    expect(
      profile.resumePrompt("r_x", {
        seq: 3,
        ts: 1,
        kind: "gate",
        node: "approve",
        outcome: "approved",
      }),
    ).toEndWith("pipeline_next_step is kodel_pipeline_next_step.");
    expect(OPENCODE_CAPABILITIES).toMatchObject({
      interrupt: true,
      steer: true,
      usageLimits: false,
      nativeAttach: "live",
    });
  });
});

const STREAMS = join(import.meta.dir, "../../../fixtures/engine-streams/opencode/v2.0.32");
const recorded = (scenario: string) => readFileSync(join(STREAMS, `${scenario}.jsonl`), "utf8");

/** An event in a line, without what it says: the sequence of a real stream. */
const outline = (event: EngineEvent): string => {
  switch (event.type) {
    case "tool.started":
      return `${event.type} ${event.name}`;
    case "tool.completed":
      return `${event.type} ${event.ok ? "ok" : "failed"}`;
    case "turn.completed":
      return `${event.type} ${event.status}`;
    case "permission.denied":
      return `${event.type} ${event.name} by ${event.by}`;
    default:
      return event.type;
  }
};
const sequence = (events: EngineEvent[]): string[] =>
  events.filter((e) => e.type !== "message.delta" && e.type !== "tool.output.delta").map(outline);

describe("fhxb the recorded streams of opencode", () => {
  test("fhxb_opencode_recorded_stream_gives_normalized_events", () => {
    const replay = replayOpencodeStream(recorded("gate"));
    expect(replay.events.filter((e) => e.type === "message.delta").length).toBeGreaterThan(1);
    const seen = sequence(replay.events);
    // The run to its gate, then the wake: each turn ends once, a kodel call by the agent and one by its subagent.
    expect(seen.filter((l) => l.startsWith("turn.completed"))).toEqual([
      "turn.completed ok",
      "turn.completed ok",
    ]);
    for (const call of [
      "tool.started kodel_pipeline_next_step",
      "tool.started subagent",
      "tool.started kodel_pipeline_attachment_list",
      "tool.started patch",
      "tool.started kodel_pipeline_complete_step",
    ]) {
      expect(seen).toContain(call);
    }
    // The subagent's own end is not the turn's: one end between the first call and the gate.
    const first = seen.indexOf("turn.completed ok");
    expect(seen.indexOf("tool.started kodel_pipeline_complete_step")).toBeLessThan(first);
    expect(replay.subagentKodelCalls).toEqual(["kodel_pipeline_attachment_list"]);
    expect(replay.unknown).toEqual([]);
    expect(replay.failed).toEqual([]);
    const ends = replay.events.filter((e) => e.type === "turn.completed");
    expect(ends[0]).toMatchObject({
      cost: { usd: expect.any(Number) },
      tokens: { input: expect.any(Number) },
    });
    // The native channel: finished values only, never a delta.
    expect(replay.whole).toBeGreaterThan(0);
    expect(replay.heldBack).toBeGreaterThan(replay.whole);
  });

  test("fhxb_opencode_permission_asked_is_rejected: the recorded opencode stream", () => {
    const replay = replayOpencodeStream(recorded("permission"));
    // A rule that asks: kodel rejects it; a deny rule refuses the edit itself, and the feed says whose refusal it was.
    expect(replay.permissions).toEqual(["shell"]);
    expect(replay.responses).toEqual([
      {
        session: expect.stringMatching(/^ses_/),
        request: expect.stringMatching(/^per_/),
        decision: "reject",
        message: OPENCODE_DENY_MESSAGE,
      },
    ]);
    const seen = sequence(replay.events);
    expect(seen.slice(0, 2)).toEqual(["tool.started shell", "tool.completed failed"]);
    expect(seen).toContain("permission.denied patch by engine");
    expect(seen.filter((l) => l.startsWith("permission.denied"))).toHaveLength(1);
    expect(seen.at(-1)).toBe("turn.completed ok");
  });

  test("fhxb_opencode_interrupt_steer_and_resume_in_the_recorded_stream", () => {
    const replay = replayOpencodeStream(recorded("interrupt"));
    const ends = replay.events.filter((e) => e.type === "turn.completed");
    expect(ends.map((e) => e.type === "turn.completed" && e.status)).toEqual(["interrupted", "ok"]);
    // The message sent during the second turn entered it, and the agent did what it said.
    expect(replay.steered).toBe(1);
    expect(
      replay.events.some((e) => e.type === "message.completed" && e.text.includes("STEERED-OK")),
    ).toBe(true);
    expect(
      replay.events.some((e) => e.type === "tool.started" && e.name === "kodel_pipeline_next_step"),
    ).toBe(true);
    // A session found again by a new server reads as any other; kodel's own new rules are not a change from outside.
    const resumed = replayOpencodeStream(recorded("resume"));
    expect(sequence(resumed.events)).toEqual(["message.completed", "turn.completed ok"]);
    expect(resumed.failed).toEqual([]);
  });

  test("fhxb_opencode_rules_changed_from_outside_end_the_session: the recorded opencode stream", () => {
    const replay = replayOpencodeStream(recorded("outside"));
    // The rules of the session lifted by someone else, then a server of their own: the first ends the session.
    expect(replay.failed).toEqual([opencodeTampered("the rules of the session changed")]);
    expect(replay.failed?.[0]).toContain("TASK-3BXC");
  });

  test("fhxb_unknown_engine_event_is_skipped_not_fatal: the recorded opencode stream", () => {
    const replay = replayOpencodeStream(recorded("unknown"));
    // Said once; an event of a session that is not this one is not read at all.
    expect(replay.unknown).toEqual([
      "an event session.future.feature",
      "an event that is not JSON",
    ]);
    expect(sequence(replay.events)).toEqual(["message.completed", "turn.completed ok"]);
  });
});

// ── the live adapter on a fake opencode serve ───────────────────────────────

const hasNode = spawnSync("node", ["--version"]).status === 0;
/** opencode's server listens on a loopback port: where none can be bound (a sandbox) the live tests are skipped. */
const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
const liveSkip = hasNode ? loopback : "node is not on PATH";
const nodeTest = test.skipIf(liveSkip !== undefined);
if (liveSkip !== undefined) console.log(`skipped: the live opencode adapter tests: ${liveSkip}`);

interface Heard {
  events: EngineEvent[];
  unknown: string[];
  permissions: { name: string; detail?: string; at: number }[];
  native: Record<string, unknown>[];
  failed: string[];
  exit?: { code: number | null; signal: string | null };
}

const until = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const ID = "ses_00000000000040008000000000000001";

async function startFake(
  turns: FakeOpencodeTurn[],
  options: {
    resume?: string;
    permissions?: "dontAsk" | "auto";
    model?: string;
    agents?: boolean;
    known?: string[];
    mcpFails?: boolean;
    withoutFail?: boolean;
  } = {},
) {
  const dir = temp("kodel-opencode-sdk-");
  const fake = writeFakeOpencodeServer({
    dir: join(dir, "bin"),
    turns,
    ...(options.known === undefined ? {} : { known: options.known }),
    ...(options.mcpFails ? { mcpFails: true } : {}),
  });
  const work = join(dir, "work");
  mkdirSync(work);
  if (options.agents) writeFileSync(join(work, "AGENTS.md"), "# rules\n");
  const sessionDir = join(dir, "session");
  mkdirSync(sessionDir);
  const argv = argvOf(options.permissions ?? "dontAsk");
  argv[0] = fake.program;
  const heard: Heard = { events: [], unknown: [], permissions: [], native: [], failed: [] };
  const started = Date.now();
  const listener: EngineListener = {
    event: (event) => heard.events.push(event),
    native: (raw) => heard.native.push(raw),
    permission: (request) => {
      heard.permissions.push({
        name: request.name,
        ...(request.detail === undefined ? {} : { detail: request.detail }),
        at: Date.now() - started,
      });
      request.refuse();
    },
    unknown: (why) => heard.unknown.push(why),
    exit: (exit) => {
      heard.exit = exit;
    },
    ...(options.withoutFail ? {} : { fail: (message: string) => heard.failed.push(message) }),
  };
  const session = await new OpencodeSdkAdapter().start(
    {
      argv,
      cwd: work,
      dir: sessionDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        CLAUDE_CODE_SOME_TOKEN: "leak-me-not",
        OPENCODE_CONFIG: "/person/opencode.json",
      },
      permissions: options.permissions ?? "dontAsk",
      ...(options.model === undefined
        ? { model: "openai/gpt-5.4-mini" }
        : { model: options.model }),
      ...(options.resume === undefined ? { session: ID } : { resume: options.resume }),
    },
    listener,
  );
  sessions.push(session);
  return { dir, work, sessionDir, fake, session, heard };
}

const turnsDone = (heard: Heard) => heard.events.filter((e) => e.type === "turn.completed");
const logged = (fake: ReturnType<typeof writeFakeOpencodeServer>, event: string) =>
  fake.events().filter((e) => e.event === event);

describe("fhxb the live opencode adapter", () => {
  nodeTest(
    "fhxb_opencode_permission_asked_is_rejected",
    async () => {
      const { fake, session, heard } = await startFake([
        {
          steps: [
            { ask: "touch /etc/kodel-probe" },
            { denied: ".kodel/config.yaml" },
            { say: "both refused" },
          ],
        },
      ]);
      expect(await session.ready).toEqual({ nativeId: ID, engineVersion: "2.0.32" });
      const sent = Date.now();
      session.send("try it");
      await until(() => turnsDone(heard).length === 1);
      expect(Date.now() - sent).toBeLessThan(5_000);
      // Handed to the holder (which refuses at once), and opencode got a rejection: the call fails, the turn goes on.
      expect(heard.permissions.map((p) => [p.name, p.detail])).toEqual([
        ["shell", "touch /etc/kodel-probe"],
      ]);
      const answer = logged(fake, "answer")[0] as { answer: { decision: string; message: string } };
      expect(answer.answer).toEqual({ decision: "reject", message: OPENCODE_DENY_MESSAGE });
      expect(
        heard.events
          .filter((e) => e.type !== "message.delta")
          .map((e) => {
            if (e.type === "tool.completed") return `${e.type} ${e.ok}`;
            if (e.type === "tool.started") return `${e.type} ${e.name}`;
            if (e.type === "permission.denied") return `${e.type} ${e.name} ${e.by}`;
            return e.type;
          }),
      ).toEqual([
        "tool.started shell",
        "tool.completed false",
        "tool.started patch",
        "tool.completed false",
        "permission.denied patch engine",
        "message.completed",
        "turn.completed",
      ]);
      expect(turnsDone(heard)[0]).toEqual({
        type: "turn.completed",
        status: "ok",
        cost: { usd: 0.0125 },
        tokens: { input: 10, output: 6, cache_read: 4 },
      });
    },
    30_000,
  );

  nodeTest(
    "fhxb_opencode_session_is_made_with_kodels_id_rules_and_isolation",
    async () => {
      const { dir, work, sessionDir, fake, session, heard } = await startFake(
        [{ steps: [{ say: "hi" }] }],
        { agents: true, permissions: "auto" },
      );
      await session.ready;
      session.send("hello");
      await until(() => turnsDone(heard).length === 1);
      const start = fake.starts()[0] as {
        argv: string[];
        engine: string;
        passwordHash: string | null;
        configDir: string;
        disableProject: string;
        disableClaude: string;
        config: Record<string, unknown>;
        envKeys: string[];
      };
      // The server's own argv, nothing of kodel's; the password in its environment only (and gone from it after).
      expect(start.argv).toEqual(["serve", "--stdio", "--port", "0", "--hostname", "127.0.0.1"]);
      expect(start.passwordHash).toMatch(/^[0-9a-f]{64}$/);
      expect(start.engine).toBe("1");
      expect(start.envKeys).not.toContain("OPENCODE_SERVER_PASSWORD");
      expect(start.envKeys).not.toContain("CLAUDE_CODE_SOME_TOKEN");
      expect(start.envKeys).not.toContain("OPENCODE_CONFIG");
      // The person's config kept out, the project's too, AGENTS.md back by its absolute path.
      expect(start.configDir).toBe(join(sessionDir, "opencode-config"));
      expect(statSync(start.configDir).mode & 0o777).toBe(0o700);
      expect(start.disableProject).toBe("1");
      expect(start.disableClaude).toBe("1");
      expect(start.config.instructions).toEqual([join(work, "AGENTS.md")]);
      expect(Object.keys((start.config.mcp as { servers: object }).servers)).toEqual(["kodel"]);
      // The session: kodel's id, a title, its rules (auto), the model; kodel's server started before the first turn.
      const requests = fake.requests();
      const create = requests.find((r) => r.method === "POST" && r.path === "/api/session");
      expect(create?.body).toMatchObject({
        id: ID,
        title: "kodel work",
        model: { providerID: "openai", id: "gpt-5.4-mini" },
      });
      const made = create?.body as { permissions: unknown[] } | undefined;
      expect(made?.permissions[0]).toEqual({
        action: "*",
        resource: "*",
        effect: "allow",
      });
      const order = requests.map((r) => `${r.method} ${r.path}`);
      expect(order.indexOf("GET /api/mcp")).toBeLessThan(
        order.indexOf(`POST /api/session/${ID}/prompt`),
      );
      expect(order.filter((r) => r === "GET /api/mcp").length).toBeGreaterThanOrEqual(2);
      // Every request had the password: none was refused.
      expect(logged(fake, "refused")).toEqual([]);
      // The password is in no file of the session's folder or the fake's log.
      const native = session.nativeAttach?.();
      const password = (native?.env.OPENCODE_SERVER_PASSWORD ?? "") as string;
      expect(password.length).toBeGreaterThan(0);
      // The password the native TUI is given is the server's: the server takes it, and refuses another.
      const server = native?.argv[native.argv.indexOf("--server") + 1] ?? "";
      const asked = (secret: string) =>
        fetch(`${server}/api/session/active`, {
          headers: {
            authorization: `Basic ${Buffer.from(`opencode:${secret}`).toString("base64")}`,
          },
        }).then((r) => r.status);
      expect(await asked(password)).not.toBe(401);
      expect(await asked(`${password}x`)).toBe(401);
      expect(readFileSync(join(dir, "bin", "fake-opencode.log"), "utf8")).not.toContain(password);
      // The native channel releases finished values only.
      const whole = new OpencodeSdkAdapter();
      expect(heard.native.some((raw) => raw.type === "session.text.delta")).toBe(true);
      expect(whole.isWhole({ type: "session.text.delta" })).toBe(false);
      expect(whole.isWhole({ type: "session.text.ended" })).toBe(true);
    },
    30_000,
  );

  nodeTest(
    "fhxb_unknown_engine_event_is_skipped_not_fatal: a fake opencode",
    async () => {
      const { session, heard } = await startFake([
        { steps: [{ unknown: true }, { say: "still here" }] },
      ]);
      await session.ready;
      session.send("go");
      await until(() => turnsDone(heard).length === 1);
      expect(heard.unknown).toEqual([
        "an event session.future.feature",
        "an event that is not JSON",
      ]);
      expect(heard.events.map((e) => e.type)).toEqual([
        "message.delta",
        "message.delta",
        "message.completed",
        "turn.completed",
      ]);
      expect(heard.exit).toBeUndefined();
    },
    30_000,
  );

  nodeTest(
    "fhxb_opencode_interrupt_steer_a_subagent_and_the_native_tui",
    async () => {
      const { fake, session, heard } = await startFake([
        { steps: [{ say: "counting" }, { hang: true }] },
        {
          steps: [
            { kodel: "pipeline_attachment_list", args: { run_id: "r_x" }, sub: true },
            { steerable: 5_000 },
          ],
        },
      ]);
      await session.ready;
      session.send("count");
      await until(() => heard.events.some((e) => e.type === "message.completed"));
      session.interrupt();
      await until(() => turnsDone(heard).length === 1);
      expect(turnsDone(heard)[0]).toMatchObject({ status: "interrupted" });
      expect(logged(fake, "interrupt")).toHaveLength(1);

      session.send("go on");
      // A subagent's kodel call is a tool call of the session; its own end does not end the turn.
      await until(() =>
        heard.events.some(
          (e) => e.type === "tool.started" && e.name === "kodel_pipeline_attachment_list",
        ),
      );
      const steer = session.steer;
      if (steer === undefined) throw new Error("no steer");
      expect(await steer("and say STEERED")).toBe(true);
      await until(() => turnsDone(heard).length === 2);
      expect(
        heard.events
          .filter((e) => e.type === "message.completed")
          .map((e) => e.type === "message.completed" && e.text),
      ).toContain("steered: and say STEERED");
      // Between turns a steer is not taken: the holder gives such a message as a turn of its own.
      expect(await steer("late")).toBe(false);

      // The native TUI joins live: the server's address and the session, its password and isolation in its environment.
      const launch = session.nativeAttach?.();
      expect(launch?.argv).toEqual([
        "--server",
        expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
        "--session",
        ID,
      ]);
      expect(Object.keys(launch?.env ?? {}).sort()).toEqual([
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_DISABLE_AUTOUPDATE",
        "OPENCODE_DISABLE_CLAUDE_CODE",
        "OPENCODE_DISABLE_PROJECT_CONFIG",
        "OPENCODE_SERVER_PASSWORD",
      ]);
      const tui = spawnSync(fake.program, launch?.argv ?? [], {
        env: { PATH: process.env.PATH ?? "", ...launch?.env },
        encoding: "utf8",
      });
      expect(tui.stdout).toContain(`fake opencode TUI joined ${ID} (200)`);
    },
    30_000,
  );

  nodeTest(
    "fhxb_opencode_rules_changed_from_outside_end_the_session",
    async () => {
      // What an agent with the password can do (TASK-3BXC): the holder is told at once, with the reason.
      const lifted = await startFake([{ steps: [{ say: "ok" }, { lift: true }, { wait: 2_000 }] }]);
      await lifted.session.ready;
      lifted.session.send("go");
      await until(() => lifted.heard.failed.length > 0);
      expect(lifted.heard.failed).toEqual([opencodeTampered("the rules of the session changed")]);
      const server = await startFake([{ steps: [{ server: "mine" }, { wait: 2_000 }] }]);
      await server.session.ready;
      server.session.send("go");
      await until(() => server.heard.failed.length > 0);
      expect(server.heard.failed).toEqual([
        opencodeTampered("an MCP server that is not kodel's: mine"),
      ]);
      // A listener that cannot end the session itself: the adapter says why and closes the server's input.
      const old = await startFake([{ steps: [{ lift: true }, { wait: 5_000 }] }], {
        withoutFail: true,
      });
      await old.session.ready;
      old.session.send("go");
      await until(() => old.heard.exit !== undefined);
      expect(old.heard.events).toContainEqual({
        type: "error",
        message: opencodeTampered("the rules of the session changed"),
      });
      expect(old.heard.exit?.code).toBe(0);
    },
    30_000,
  );

  nodeTest(
    "fhxb_opencode_event_stream_is_opened_again",
    async () => {
      // The server ends the stream in a turn: the adapter opens it again and reads on; a turn that ended in the gap is
      // ended by what the server kept of it. The session goes on, with no error.
      const { fake, session, heard } = await startFake([
        { steps: [{ say: "before" }, { drop: true }, { wait: 1_500 }, { say: "after" }] },
        { steps: [{ say: "quick" }, { drop: true }] },
        { steps: [{ say: "still here" }] },
      ]);
      await session.ready;
      session.send("one");
      await until(() => turnsDone(heard).length === 1);
      session.send("two");
      await until(() => turnsDone(heard).length === 2);
      session.send("three");
      await until(() => turnsDone(heard).length === 3);
      expect(turnsDone(heard).map((e) => e.type === "turn.completed" && e.status)).toEqual([
        "ok",
        "ok",
        "ok",
      ]);
      const said = heard.events
        .filter((e) => e.type === "message.completed")
        .map((e) => e.type === "message.completed" && e.text);
      expect(said).toEqual(expect.arrayContaining(["before", "after", "quick", "still here"]));
      expect(heard.events.filter((e) => e.type === "error")).toEqual([]);
      expect(logged(fake, "drop")).toHaveLength(2);
      expect(heard.exit).toBeUndefined();
    },
    30_000,
  );

  nodeTest(
    "fhxb_opencode_resumes_its_session_by_id",
    async () => {
      const known = "ses_000000000000400080000000000000aa";
      const { fake, session, heard } = await startFake([{ steps: [{ say: "ok" }] }], {
        resume: known,
        known: [known],
        model: "openai/gpt-5.4",
      });
      expect(await session.ready).toEqual({ nativeId: known, engineVersion: "2.0.32" });
      session.send("again");
      await until(() => turnsDone(heard).length === 1);
      const order = fake.requests().map((r) => `${r.method} ${r.path}`);
      // Found by its id, its rules given again (not a change from outside), its model; never made anew.
      expect(order).toContain(`GET /api/session/${known}`);
      expect(order).toContain(`PATCH /api/session/${known}`);
      expect(order).toContain(`POST /api/session/${known}/model`);
      expect(order).not.toContain("POST /api/session");
      expect(heard.failed).toEqual([]);
      // A session the server does not know: the start fails with the reason.
      const missing = await startFake([], { resume: "ses_gone" });
      await expect(missing.session.ready).rejects.toThrow("opencode has no session ses_gone");
    },
    30_000,
  );

  nodeTest(
    "fhxb_opencode_start_fails_closed",
    async () => {
      // kodel's server did not start in opencode: the start fails, nothing runs a turn without kodel's tools.
      const failed = await startFake([], { mcpFails: true });
      await expect(failed.session.ready).rejects.toThrow(
        "opencode did not start kodel's MCP server (failed: it would not start)",
      );
      // A model that does not name its provider is refused before anything starts.
      await expect(startFake([], { model: "gpt-5.4-mini" })).rejects.toThrow(
        "engines.opencode.model names the provider and the model (provider/model), not gpt-5.4-mini",
      );
      // Its input closed: the server ends, and says nothing of an error.
      const ended = await startFake([]);
      await ended.session.ready;
      ended.session.end();
      await until(() => ended.heard.exit !== undefined);
      expect(ended.heard.exit).toEqual({ code: 0, signal: null });
      expect(ended.heard.events).toEqual([]);
      expect(logged(ended.fake, "end")).toEqual([expect.objectContaining({ code: 0 })]);
    },
    30_000,
  );
});
