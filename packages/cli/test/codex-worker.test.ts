/**
 * codex as a background agent (TASK-FHXB): its profile (the launch and what it carries), and the live adapter driving
 * a fake `codex app-server` over a real loopback WebSocket that wants a token (a real process, no unix socket).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import {
  type EngineEvent,
  type EngineListener,
  type EngineSession,
  gitAccessFor,
  gitGrantFor,
} from "@kodel-ai/local";
import { type FakeCodexTurn, writeFakeCodexServer } from "../../testkit/src/fake-codex-server";
import { AGENT_PROFILES, agentProfile, workerEngines } from "../src/agent-profiles";
import {
  CODEX_CAPABILITIES,
  CodexSdkAdapter,
  codexApproval,
  codexArgvProblem,
  codexAuthProbe,
  codexEnv,
  codexSandboxPolicy,
  codexWritableRoots,
  openEngineSocket,
  replayCodexStream,
} from "../src/codex-worker";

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
const codex = () => {
  const profile = agentProfile("codex");
  if (profile === undefined) throw new Error("no codex profile");
  return profile;
};

/** A main checkout and the worktree of a run on `kodel/<run>`, as kodel makes them. */
function checkout() {
  const root = temp("kodel-codex-git-");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "ignore" });
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "T");
  git(root, "commit", "-q", "--allow-empty", "-m", "initial");
  const worktree = join(root, ".kodel", "worktrees", "r_x");
  mkdirSync(join(root, ".kodel", "worktrees"), { recursive: true });
  git(root, "worktree", "add", "-q", "-b", "kodel/r_x", worktree);
  return { root, worktree };
}

describe("fhxb the codex profile", () => {
  test("fhxb_codex_and_opencode_launch_carries_the_limits", () => {
    const profile = codex();
    expect(profile.mechanisms).toEqual(["sdk"]);
    expect(profile.namesConversation).toBe(true);
    const argv = profile.workerArgv({
      mechanism: "sdk",
      prompt: "PROMPT-never-in-argv",
      mcpConfig: profile.mcpConfig(SERVER),
      allowed: profile.allowlist(["pipeline_next_step"]),
      denied: profile.denylist("/proj", "/state"),
      permissions: "auto",
      model: "gpt-5.4-mini",
    });
    // The app-server on a loopback port that answers a token only; the hash is the holder's to add.
    expect(argv.slice(0, 6)).toEqual([
      "codex",
      "app-server",
      "--listen",
      "ws://127.0.0.1:0",
      "--ws-auth",
      "capability-token",
    ]);
    // The person's hooks, notify, plugins and apps are off.
    expect(argv.slice(6, 14)).toEqual([
      "-c",
      "features.hooks=false",
      "-c",
      "notify=[]",
      "-c",
      "features.plugins=false",
      "-c",
      "features.apps=false",
    ]);
    // kodel's server: a worker by its argv (codex gives an MCP server no session environment), the state base by
    // its env, approved tools, a long call.
    expect(argv.slice(14)).toEqual([
      "-c",
      'mcp_servers.kodel={command="/usr/bin/node",args=["/opt/kodel/kodel.js","--root","/proj","mcp","--role","worker","--no-decisions","--no-wait-hint"],env={KODEL_STATE_DIR="/state"},startup_timeout_sec=30,tool_timeout_sec=3600,default_tools_approval_mode="approve"}',
    ]);
    const joined = argv.join(" ");
    for (const absent of [
      "PROMPT",
      "gpt-5.4",
      "auto",
      "--ws-token-sha256",
      "sandbox",
      "default_permissions",
    ]) {
      expect(joined).not.toContain(absent);
    }
    expect(codexArgvProblem(argv, { mechanism: "sdk", program: "codex" })).toBeUndefined();
    // Read back: anything that is not kodel's own is refused.
    for (const [bad, why] of [
      [
        [...argv, "-c", 'sandbox_mode="danger-full-access"'],
        '"-c sandbox_mode" is not kodel\'s own',
      ],
      [[...argv, "--dangerously-bypass-approvals-and-sandbox"], "is not kodel's own"],
      [argv.filter((_, i) => i !== 6 && i !== 7), "is missing"],
      [
        argv.map((a) => a.replace('"--role","worker",', "")),
        'the kodel server is not a worker\'s ("--role","worker" is missing)',
      ],
    ] as const) {
      expect(codexArgvProblem(bad, { mechanism: "sdk", program: "codex" })).toContain(why);
    }
    expect(codexArgvProblem(argv, { mechanism: "terminal", program: "codex" })).toBe(
      "codex can be a worker only with worker: sdk",
    );
    expect(() =>
      profile.workerArgv({
        mechanism: "terminal",
        prompt: "p",
        mcpConfig: profile.mcpConfig(SERVER),
        allowed: [],
        denied: [],
      }),
    ).toThrow("codex can be a worker only with worker: sdk");

    // permissions, by the contract's table: dontAsk asks nothing; auto asks codex's own reviewer.
    expect(codexApproval("dontAsk")).toEqual({ approvalPolicy: "never" });
    expect(codexApproval("auto")).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });

    // The sandbox of every turn: the worktree, and of the main checkout's .git only what a commit writes.
    const { root, worktree } = checkout();
    const git = join(root, ".git");
    expect(codexWritableRoots(worktree)).toEqual([
      join(git, "objects"),
      join(git, "worktrees", "r_x"),
      join(git, "refs", "heads", "kodel"),
      join(git, "logs", "refs", "heads", "kodel"),
    ]);
    expect(codexSandboxPolicy(worktree, undefined)).toEqual({
      type: "workspaceWrite",
      writableRoots: codexWritableRoots(worktree),
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: true,
    });
    // The main checkout itself (worktree mode off) opens nothing of .git.
    expect(codexWritableRoots(root)).toEqual([]);
    // The grant is the node's own (`gitAccessFor`, `gitGrantFor`), so what the agent writes names nothing to open:
    // `commondir` is not read, and a pointer that does not lead back to this worktree opens nothing.
    expect(codexWritableRoots(worktree)).toEqual(
      gitGrantFor(gitAccessFor(undefined, worktree), "linux").write,
    );
    const elsewhere = temp("kodel-codex-elsewhere-");
    writeFileSync(join(git, "worktrees", "r_x", "commondir"), `${elsewhere}\n`);
    expect(codexWritableRoots(worktree).some((p) => p.startsWith(elsewhere))).toBe(false);
    writeFileSync(join(worktree, ".git"), `gitdir: ${elsewhere}\n`);
    expect(codexWritableRoots(worktree)).toEqual([]);

    // A clean environment: no other program's tokens, no kodel variables.
    const env = codexEnv({
      PATH: "/bin",
      HOME: "/home/u",
      CODEX_HOME: "/home/u/.codex",
      CLAUDE_CODE_MESSAGING_TOKEN: "secret-token-value",
      CLAUDECODE: "1",
      OPENAI_API_KEY: "sk-secret",
      GITHUB_TOKEN: "ghp_secret",
      KODEL_STATE_DIR: "/state",
      LC_ALL: "C",
    });
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/u",
      CODEX_HOME: "/home/u/.codex",
      LC_ALL: "C",
    });
    expect(profile.env).toBe(codexEnv);

    // A profile in the table: a worker with no profile (sdk is the default).
    expect(Object.keys(AGENT_PROFILES)).toContain("codex");
    expect(workerEngines({})).toEqual(["claude", "codex", "opencode"]);
    expect(workerEngines({ codex: { worker: "sdk" } })).toEqual(["claude", "codex", "opencode"]);
    expect(profile.attachHint({ name: "kw-r_x", session: "t-1", workdir: "/w" })).toBe(
      "kw-r_x is driven by kodel over codex's own protocol (worker: sdk): it has no terminal to connect. To take the conversation over: kodel agent stop kw-r_x, then codex resume t-1 in /w. kodel agent logs kw-r_x shows what it does",
    );
    expect(CODEX_CAPABILITIES).toMatchObject({
      interrupt: true,
      steer: true,
      usageLimits: true,
      nativeAttach: "sequential",
    });
  });

  test("fhxb_codex_sign_in_is_read_from_its_login_status", async () => {
    const said =
      (stdout: string, code = 0) =>
      async () => ({ stdout, stderr: "", code });
    expect(await codexAuthProbe(said("Logged in using ChatGPT\n"), Date.now)).toEqual({
      known: true,
      loggedIn: true,
    });
    expect(await codexAuthProbe(said("Not logged in\n", 1), Date.now)).toEqual({
      known: true,
      loggedIn: false,
    });
    expect(await codexAuthProbe(said("something else\n"), Date.now)).toEqual({ known: false });
    const asked: string[][] = [];
    await codexAuthProbe(async (file, args) => {
      asked.push([file, ...args]);
      return { stdout: "", stderr: "", code: 0 };
    }, Date.now);
    expect(asked).toEqual([["codex", "login", "status"]]);
    expect(codex().auth).toEqual({ status: "codex login status", login: "codex login" });
  });
});

const STREAMS = join(import.meta.dir, "../../../fixtures/engine-streams/codex/v0.165.0");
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
/** The outline without the deltas and with one line for a run of usage limits (codex says them after each answer). */
const sequence = (events: EngineEvent[]): string[] =>
  events
    .filter((e) => e.type !== "message.delta" && e.type !== "tool.output.delta")
    .map(outline)
    .filter((line, i, all) => !(line === "usage.limits" && all[i - 1] === "usage.limits"));

describe("fhxb the recorded streams of codex", () => {
  test("fhxb_codex_recorded_stream_gives_normalized_events", () => {
    const replay = replayCodexStream(recorded("gate"));
    expect(replay.events.filter((e) => e.type === "message.delta").length).toBeGreaterThan(10);
    expect(sequence(replay.events)).toEqual([
      "message.completed",
      "usage.limits",
      // The sub-agent's call of a kodel tool, on its own thread: a tool call like any other (the watcher's lastCall).
      "tool.started kodel.pipeline_attachment_list",
      "tool.completed ok",
      "usage.limits",
      "tool.started kodel.pipeline_next_step",
      "tool.completed ok",
      "usage.limits",
      "message.completed",
      "tool.started apply_patch",
      "tool.completed ok",
      "usage.limits",
      "tool.started kodel.pipeline_complete_step",
      "tool.completed ok",
      "usage.limits",
      "message.completed",
      "usage.limits",
      // The sub-agent's own turn ended inside this one: one end per turn of the main thread.
      "turn.completed ok",
      "message.completed",
      "tool.started kodel.pipeline_next_step",
      "tool.completed ok",
      "usage.limits",
      "message.completed",
      "usage.limits",
      "turn.completed ok",
    ]);
    expect(replay.subagentKodelCalls).toEqual(["kodel.pipeline_attachment_list"]);
    expect(replay.unknown).toEqual([]);
    expect(replay.events.find((e) => e.type === "usage.limits")).toEqual({
      type: "usage.limits",
      windows: [
        { name: "five_hour", used: 0.05, resets_at: 1796079263000 },
        { name: "seven_day", used: 0.01, resets_at: 1796469513000 },
      ],
    });
    const ends = replay.events.filter((e) => e.type === "turn.completed");
    expect(ends[0]).toMatchObject({ tokens: { input: 13900, output: 843, cache_read: 153600 } });
    // how full the context is: the turn's last call, and the window codex says for its model
    expect((ends[0] as { context?: { used: number; window?: number } }).context?.window).toBe(
      258400,
    );
    expect((ends[0] as { context?: { used: number } }).context?.used).toBeGreaterThan(0);
    // The native channel: finished values only, never a delta.
    expect(replay.whole).toBeGreaterThan(0);
    expect(replay.heldBack).toBeGreaterThan(replay.whole);
  });

  test("fhxb_codex_server_request_is_declined: the recorded codex stream", () => {
    const replay = replayCodexStream(recorded("permission"));
    // codex 0.165.0 asks over the protocol where its approvals go to the client: the holder refuses, codex reads a
    // decline, the command does not run and the turn goes on.
    expect(replay.permissions).toEqual(["shell"]);
    expect(replay.responses).toEqual([{ id: 0, result: { decision: "decline" } }]);
    expect(sequence(replay.events)).toEqual([
      "message.completed",
      "tool.started shell",
      "tool.completed failed",
      "usage.limits",
      "tool.started shell",
      "tool.completed failed",
      "usage.limits",
      "message.completed",
      "usage.limits",
      "turn.completed ok",
    ]);
  });

  test("fhxb_codex_interrupt_and_steer_in_the_recorded_stream", () => {
    const replay = replayCodexStream(recorded("interrupt"));
    const ends = replay.events.filter((e) => e.type === "turn.completed");
    expect(ends.map((e) => e.type === "turn.completed" && e.status)).toEqual(["interrupted", "ok"]);
    // The message sent during the second turn entered it, and the agent said so.
    expect(replay.steered).toBe(1);
    expect(
      replay.events.some((e) => e.type === "tool.started" && e.name === "kodel.pipeline_next_step"),
    ).toBe(true);
    // A resumed thread is read as any other.
    const resumed = replayCodexStream(recorded("resume"));
    expect(sequence(resumed.events)).toEqual([
      "message.completed",
      "usage.limits",
      "turn.completed ok",
    ]);
  });

  test("fhxb_unknown_engine_event_is_skipped_not_fatal: the recorded codex stream", () => {
    const replay = replayCodexStream(recorded("unknown"));
    expect(replay.unknown).toEqual([
      "a notification thread/futureFeature/updated",
      "a message that is not JSON",
    ]);
    // A request kodel does not serve is answered, so codex does not wait on it.
    expect(replay.responses).toEqual([
      { id: 7, error: { code: -32601, message: "kodel does not serve item/tool/call requests" } },
    ]);
    expect(sequence(replay.events)).toEqual(["message.completed", "turn.completed ok"]);
  });
});

// ── the live adapter on a fake codex app-server ─────────────────────────────

const hasNode = spawnSync("node", ["--version"]).status === 0;
/** codex's server listens on a loopback port: where none can be bound (a sandbox) the live tests are skipped. */
const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
const liveSkip = hasNode ? loopback : "node is not on PATH";
const nodeTest = test.skipIf(liveSkip !== undefined);
if (liveSkip !== undefined) console.log(`skipped: the live codex adapter tests: ${liveSkip}`);

interface Heard {
  events: EngineEvent[];
  unknown: string[];
  permissions: { name: string; detail?: string; at: number }[];
  native: Record<string, unknown>[];
  exit?: { code: number | null; signal: string | null };
}

const until = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function startFake(
  turns: FakeCodexTurn[],
  options: {
    resume?: string;
    permissions?: "dontAsk" | "auto";
    model?: string;
    version?: string;
    foreignServers?: string[];
    configReadFails?: boolean;
    readOnly?: true;
    env?: Record<string, string>;
  } = {},
) {
  const dir = temp("kodel-codex-sdk-");
  const fake = writeFakeCodexServer({
    dir: join(dir, "bin"),
    turns,
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.foreignServers === undefined ? {} : { foreignServers: options.foreignServers }),
    ...(options.configReadFails === true ? { configReadFails: true } : {}),
    threadId: "019a0000-0000-7000-8000-000000000001",
  });
  const sessionDir = join(dir, "session");
  mkdirSync(sessionDir);
  const profile = codex();
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: profile.mcpConfig(SERVER),
    allowed: [],
    denied: [],
  });
  argv[0] = fake.program;
  const heard: Heard = { events: [], unknown: [], permissions: [], native: [] };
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
  };
  const session = await new CodexSdkAdapter().start(
    {
      argv,
      cwd: dir,
      dir: sessionDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        CLAUDE_CODE_SOME_TOKEN: "leak-me-not",
        ...options.env,
      },
      permissions: options.permissions ?? "dontAsk",
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
      ...(options.resume === undefined ? {} : { resume: options.resume }),
    },
    listener,
  );
  sessions.push(session);
  return { dir, sessionDir, fake, session, heard };
}

const turnsDone = (heard: Heard) => heard.events.filter((e) => e.type === "turn.completed");
const logged = (fake: ReturnType<typeof writeFakeCodexServer>, event: string) =>
  fake.events().filter((e) => e.event === event);

describe("fhxb the live codex adapter", () => {
  nodeTest("fhxb_codex_server_request_is_declined", async () => {
    const { fake, session, heard } = await startFake([
      { steps: [{ ask: "touch /etc/kodel-probe" }, { say: "it was refused" }] },
    ]);
    const ready = await session.ready;
    expect(ready).toEqual({
      nativeId: "019a0000-0000-7000-8000-000000000001",
      observed: true,
      engineVersion: "0.165.0",
    });
    const sent = Date.now();
    session.send("try it");
    await until(() => turnsDone(heard).length === 1);
    expect(Date.now() - sent).toBeLessThan(5_000);
    // Handed to the holder (which refuses at once), and codex got a decline: the item ends declined, the turn goes on.
    expect(heard.permissions.map((p) => [p.name, p.detail])).toEqual([
      ["shell", "touch /etc/kodel-probe"],
    ]);
    const answer = logged(fake, "answer")[0] as { answer: { result: { decision: string } } };
    expect(answer.answer.result).toEqual({ decision: "decline" });
    expect(
      heard.events
        .filter((e) => e.type !== "message.delta")
        .map((e) => {
          if (e.type === "tool.completed") return `${e.type} ${e.ok}`;
          if (e.type === "tool.started") return `${e.type} ${e.name}`;
          return e.type;
        }),
    ).toEqual([
      "tool.started shell",
      "tool.completed false",
      "message.completed",
      "turn.completed",
    ]);
    expect(turnsDone(heard)[0]).toEqual({
      type: "turn.completed",
      status: "ok",
      tokens: { input: 6, output: 5, cache_read: 4 },
      // the last call's tokens; the fake names no window
      context: { used: 15 },
    });
    session.end();
    await until(() => heard.exit !== undefined || logged(fake, "closed").length > 0);
  });

  nodeTest("mgro_a_read_only_codex_without_its_config_starts_no_thread", async () => {
    // a worker goes on (kodel's sandbox is around it); a manager has only this list to turn the person's servers off
    const worker = await startFake([{ steps: [{ say: "hi" }] }], { configReadFails: true });
    await worker.session.ready;
    worker.session.end();
    const failed = (async () => {
      const { session } = await startFake([{ steps: [{ say: "hi" }] }], {
        configReadFails: true,
        readOnly: true,
      });
      await session.ready;
    })();
    await expect(failed).rejects.toThrow();
  });

  nodeTest("fhxb_codex_start_is_read_only_and_every_turn_carries_the_sandbox", async () => {
    const { dir, sessionDir, fake, session, heard } = await startFake(
      [{ steps: [{ say: "hi" }] }],
      {
        foreignServers: ["github", "linear"],
        model: "gpt-5.4-mini",
      },
    );
    await session.ready;
    session.send("hello");
    await until(() => turnsDone(heard).length === 1);
    const start = fake.starts()[0] as {
      argv: string[];
      engine: string;
      tmpdir: string;
      envKeys: string[];
    };
    // The token's hash only: the token is in no argv, no environment, no file of the session.
    const hashAt = start.argv.indexOf("--ws-token-sha256");
    expect(start.argv[hashAt + 1]).toMatch(/^[0-9a-f]{64}$/);
    expect(start.engine).toBe("1");
    expect(start.tmpdir).toBe(join(sessionDir, "tmp"));
    expect(statSync(join(sessionDir, "tmp")).mode & 0o777).toBe(0o700);
    expect(start.envKeys).not.toContain("CLAUDE_CODE_SOME_TOKEN");
    expect(start.envKeys.filter((k) => k.startsWith("KODEL_") && k !== "KODEL_ENGINE")).toEqual([]);
    const thread = logged(fake, "thread")[0] as { method: string; params: Record<string, unknown> };
    expect(thread).toMatchObject({
      method: "thread/start",
      params: {
        cwd: dir,
        approvalPolicy: "never",
        sandbox: "read-only",
        model: "gpt-5.4-mini",
        config: { "mcp_servers.github.enabled": false, "mcp_servers.linear.enabled": false },
      },
    });
    const turn = logged(fake, "turn_start")[0] as { params: Record<string, unknown> };
    expect(turn.params).toMatchObject({
      input: [{ type: "text", text: "hello", text_elements: [] }],
      approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true, excludeSlashTmp: true },
    });
    // The native channel releases finished values only.
    const whole = new CodexSdkAdapter();
    expect(heard.native.some((raw) => raw.method === "item/agentMessage/delta")).toBe(true);
    expect(whole.isWhole({ method: "item/agentMessage/delta" })).toBe(false);
    expect(whole.isWhole({ method: "item/completed" })).toBe(true);
  });

  nodeTest("fhxb_unknown_engine_event_is_skipped_not_fatal: a fake codex", async () => {
    const { session, heard } = await startFake([
      { steps: [{ unknown: true }, { say: "still here" }] },
    ]);
    await session.ready;
    session.send("go");
    await until(() => turnsDone(heard).length === 1);
    expect(heard.unknown).toEqual([
      "a notification fake/newerNotification",
      "a message that is not JSON",
    ]);
    expect(heard.events.map((e) => e.type)).toEqual([
      "message.delta",
      "message.delta",
      "message.completed",
      "turn.completed",
    ]);
    expect(heard.exit).toBeUndefined();
  });

  nodeTest("fhxb_codex_interrupt_steer_limits_and_a_sub_agent", async () => {
    const { fake, session, heard } = await startFake(
      [
        { steps: [{ say: "counting" }, { hang: true }] },
        {
          steps: [
            { limits: 42 },
            { kodel: "pipeline_attachment_list", args: { run_id: "r_x" }, sub: true },
            { steerable: 5_000 },
          ],
        },
      ],
      { resume: "019a0000-0000-7000-8000-00000000abcd", permissions: "auto" },
    );
    // A resumed thread keeps its id, and is not "observed" again.
    expect(await session.ready).toEqual({
      nativeId: "019a0000-0000-7000-8000-00000000abcd",
      engineVersion: "0.165.0",
    });
    expect(logged(fake, "thread")[0]).toMatchObject({
      method: "thread/resume",
      params: {
        threadId: "019a0000-0000-7000-8000-00000000abcd",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandbox: "read-only",
      },
    });
    session.send("count");
    await until(() => heard.events.some((e) => e.type === "message.completed"));
    session.interrupt();
    await until(() => turnsDone(heard).length === 1);
    expect(turnsDone(heard)[0]).toMatchObject({ status: "interrupted" });
    expect(logged(fake, "interrupt")).toHaveLength(1);

    session.send("go on");
    await until(() => heard.events.some((e) => e.type === "usage.limits"));
    // A sub-agent's kodel call is a tool call of the session; its own turn does not end the main one.
    await until(() => heard.events.some((e) => e.type === "tool.started"));
    const steer = session.steer;
    if (steer === undefined) throw new Error("no steer");
    expect(await steer("and say STEERED")).toBe(true);
    await until(() => turnsDone(heard).length === 2);
    expect(heard.events.find((e) => e.type === "usage.limits")).toEqual({
      type: "usage.limits",
      windows: [
        { name: "five_hour", used: 0.42, resets_at: 1795003600000 },
        { name: "seven_day", used: 0.01, resets_at: 1795500000000 },
      ],
    });
    expect(heard.events.find((e) => e.type === "tool.started")).toMatchObject({
      name: "kodel.pipeline_attachment_list",
    });
    expect(
      heard.events
        .filter((e) => e.type === "message.completed")
        .map((e) => e.type === "message.completed" && e.text),
    ).toContain("steered: and say STEERED");
    // Between turns a steer is not taken: the holder gives such a message as a turn of its own.
    expect(await steer("late")).toBe(false);
  });

  nodeTest("fhxb_codex_socket_wants_the_token", async () => {
    const dir = temp("kodel-codex-ws-");
    const fake = writeFakeCodexServer({ dir });
    const token = "a-test-token-of-the-check";
    const hash = createHash("sha256").update(token).digest("hex");
    const server = spawn(
      fake.program,
      [
        "app-server",
        "--listen",
        "ws://127.0.0.1:0",
        "--ws-auth",
        "capability-token",
        "--ws-token-sha256",
        hash,
      ],
      { stdio: ["ignore", "ignore", "pipe"], detached: true },
    );
    try {
      let said = "";
      server.stderr?.setEncoding("utf8");
      server.stderr?.on("data", (chunk: string) => {
        said += chunk;
      });
      await until(() => /ws:\/\/127\.0\.0\.1:\d+/.test(said));
      const url = /ws:\/\/127\.0\.0\.1:\d+/.exec(said)?.[0] ?? "";
      const ws = await openEngineSocket(url, token, 5_000);
      ws.close();
      await expect(openEngineSocket(url, "a-wrong-token", 5_000)).rejects.toThrow(
        "the engine refused the socket",
      );
      expect(logged(fake, "refused")).toEqual([expect.objectContaining({ hadToken: true })]);
      expect(logged(fake, "connected")).toHaveLength(1);
      // The token is in nothing the server was given.
      expect(readFileSync(join(dir, "fake-codex.log"), "utf8")).not.toContain(token);
    } finally {
      try {
        process.kill(-(server.pid as number), "SIGKILL");
      } catch {
        // gone
      }
    }
  });
});
