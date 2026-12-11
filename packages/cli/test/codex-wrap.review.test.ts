/**
 * Review 2026-12-11 (cli-agents): codex under kodel's sandbox (`wrap`). Its own sandbox would nest inside kodel's, so
 * every turn asks for `dangerFullAccess` then, and only then: the start is still read-only, the program is started
 * through the wrap, and without a wrap a turn keeps codex's own workspace sandbox. A fake `codex app-server` over a
 * real loopback WebSocket, as in `codex-worker.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent, EngineSession, EngineWrap } from "@kodel-ai/local";
import { writeFakeCodexServer } from "../../testkit/src/fake-codex-server";
import { agentProfile } from "../src/agent-profiles";
import { CodexSdkAdapter, codexSandboxPolicy } from "../src/codex-worker";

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

const hasNode = spawnSync("node", ["--version"]).status === 0;
const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
const liveSkip = hasNode ? loopback : "node is not on PATH";
const nodeTest = test.skipIf(liveSkip !== undefined);
if (liveSkip !== undefined) console.log(`skipped: the live codex wrap tests: ${liveSkip}`);

const until = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function startCodex(wrap: EngineWrap | undefined) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-codex-wrap-")));
  made.push(dir);
  const fake = writeFakeCodexServer({
    dir: join(dir, "bin"),
    turns: [{ steps: [{ say: "hi" }] }],
    threadId: "019a0000-0000-7000-8000-000000000002",
  });
  const sessionDir = join(dir, "session");
  mkdirSync(sessionDir);
  const profile = agentProfile("codex");
  if (profile === undefined) throw new Error("no codex profile");
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: profile.mcpConfig({
      exec: "/usr/bin/node",
      args: ["/opt/kodel/kodel.js"],
      root: "/proj",
      stateDir: "/state",
    }),
    allowed: [],
    denied: [],
  });
  argv[0] = fake.program;
  const events: EngineEvent[] = [];
  const session = await new CodexSdkAdapter().start(
    {
      argv,
      cwd: dir,
      dir: sessionDir,
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      permissions: "dontAsk",
      ...(wrap === undefined ? {} : { wrap }),
    },
    {
      event: (event) => events.push(event),
      native: () => {},
      permission: (request) => request.refuse(),
      unknown: () => {},
      exit: () => {},
    },
  );
  sessions.push(session);
  await session.ready;
  session.send("hello");
  await until(() => events.some((e) => e.type === "turn.completed"));
  const logged = (event: string) => fake.events().filter((e) => e.event === event);
  return { dir, logged };
}

describe("review: codex under kodel's sandbox", () => {
  test("review_codex_own_sandbox_policy_is_a_workspace_write_of_the_worktree", () => {
    const policy = codexSandboxPolicy("/proj/wt") as Record<string, unknown>;
    expect(policy.type).toBe("workspaceWrite");
  });

  nodeTest(
    "review_codex_turn_under_a_wrap_is_dangerFullAccess_and_the_start_stays_read_only",
    async () => {
      const wrapped: string[][] = [];
      const wrap: EngineWrap = (request) => {
        wrapped.push(request.argv);
        return request;
      };
      const { logged } = await startCodex(wrap);
      // The program itself is started through kodel's sandbox.
      expect(wrapped).toHaveLength(1);
      expect(wrapped[0]?.includes("--ws-token-sha256")).toBe(true);
      const thread = logged("thread")[0] as { params: Record<string, unknown> };
      expect(thread.params.sandbox).toBe("read-only");
      const turn = logged("turn_start")[0] as { params: Record<string, unknown> };
      expect(turn.params.sandboxPolicy).toEqual({ type: "dangerFullAccess" });
    },
  );

  nodeTest("review_codex_turn_without_a_wrap_never_asks_for_full_access", async () => {
    const { dir, logged } = await startCodex(undefined);
    const turn = logged("turn_start")[0] as { params: Record<string, unknown> };
    expect(turn.params.sandboxPolicy).toEqual(codexSandboxPolicy(dir));
    expect((turn.params.sandboxPolicy as { type: string }).type).toBe("workspaceWrite");
  });
});
