/**
 * A session a person starts by hand, with no run (the web UI's Worker mode), with a real engine: the start through the
 * node's own service (a worktree of its own, the settings of the working copy, the real launcher and holder), the first
 * message shown as the person's, an answer, a second message, and the stop. Only claude is wired (`KODEL_AGENT_ENGINES`
 * is not read here). Skipped, with the reason printed, unless `KODEL_AGENT_TESTS=1`, claude is on the PATH and signed in,
 * and a unix socket can be bound; run it outside a sandbox and with a filter:
 * `KODEL_AGENT_TESTS=1 bun test tests/agents/worker-session.test.ts`. It never blocks CI.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProfile } from "../../packages/cli/src/agent-profiles";
import type { Exec } from "../../packages/cli/src/claude-worker";
import { workerSessions } from "../../packages/cli/src/web/workers";
import { workerServedTools } from "../../packages/cli/src/worker-factory";
import {
  createSessionWorkerLauncher,
  execChild,
  findOnPath,
} from "../../packages/cli/src/worker-launcher-session";
import {
  enginesAgainstHead,
  GitWorktreeProvider,
  PipesSessionAdapter,
} from "../../packages/local/src";
import type { SessionEvent } from "../../packages/pipeline-core/src";
import {
  agentEnv,
  ENABLED,
  engineBinVariable,
  engineUnderTest,
  MODEL,
  REPO_ROOT,
  sessionEnvOf,
  TURN_TIMEOUT_MS,
} from "./harness";

const ARTIFACT = join(REPO_ROOT, "packages", "cli", "dist", "kodel.js");

const shortDir = (prefix: string): string => {
  try {
    return realpathSync(mkdtempSync(join("/tmp", prefix)));
  } catch {
    return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  }
};

const definedEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((p): p is [string, string] => p[1] !== undefined));

const execIn =
  (env: Record<string, string | undefined>): Exec =>
  (file, args, options) =>
    execChild(file, args, { ...options, env: definedEnv(env) });

async function socketProblem(): Promise<string | undefined> {
  if (process.platform === "win32") return "agents are not supported on Windows";
  const dir = shortDir("kd-wrk-bind-");
  try {
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(join(dir, "p.sock"), () => server.close(() => resolve()));
    });
    return undefined;
  } catch (error) {
    return `a unix socket cannot be bound here (${(error as Error).message})`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function reason(): Promise<{ ok: true; program: string } | { ok: false; why: string }> {
  if (!ENABLED) return { ok: false, why: "KODEL_AGENT_TESTS is not 1" };
  const sockets = await socketProblem();
  if (sockets !== undefined) return { ok: false, why: sockets };
  if (spawnSync("node", ["--version"]).status !== 0)
    return { ok: false, why: "node is not on PATH" };
  const profile = agentProfile("claude");
  const probe = mkdtempSync(join(tmpdir(), "kd-wrk-probe-"));
  try {
    const found = engineUnderTest("claude", probe);
    if (!found.ok) return { ok: false, why: found.reason };
    const auth = await profile?.authProbe(execIn(sessionEnvOf(probe, process.env)), Date.now);
    if (auth?.known && !auth.loggedIn) return { ok: false, why: "claude is not signed in" };
    return { ok: true, program: found.program };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const AVAILABLE = await reason();
if (!AVAILABLE.ok) console.log(`worker session scenario skipped: ${AVAILABLE.why}`);

beforeAll(() => {
  if (!AVAILABLE.ok) return;
  const built = spawnSync("bun", ["run", "build"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
  if (built.status !== 0) throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
  if (!existsSync(ARTIFACT)) throw new Error(`the build left no ${ARTIFACT}`);
}, 300_000);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("wrk a session started by hand, with a real engine", () => {
  test.skipIf(!AVAILABLE.ok)(
    "wrk_real_agent_worker_session",
    async () => {
      if (!AVAILABLE.ok) return;
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-wrk-")));
      const stateDir = shortDir("kd-wrk-");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      mkdirSync(join(dir, ".kodel"), { recursive: true });
      // the settings are committed, so the start asks for no confirmation
      writeFileSync(
        join(dir, ".kodel", "config.yaml"),
        `engines:\n  claude:\n    worker: sdk\n    model: ${MODEL}\n`,
      );
      writeFileSync(join(dir, "CLAUDE.md"), "# Test repository\n");
      writeFileSync(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
      git("add", "-A");
      git("commit", "-q", "-m", "initial");
      const bin = join(stateDir, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "kodel"),
        `#!/bin/sh\nexec env KODEL_STATE_DIR="${stateDir}" node "${ARTIFACT}" --root "${dir}" "$@"\n`,
      );
      execFileSync("chmod", ["755", join(bin, "kodel")]);
      const given = { ...process.env, [engineBinVariable("claude")]: AVAILABLE.program };
      const placed = engineUnderTest("claude", bin, given, { version: false });
      if (!placed.ok) throw new Error(placed.reason);
      const environment = sessionEnvOf(bin, agentEnv(stateDir));
      const noTerminal = () => ({ ok: false as const, reason: "an sdk worker needs no terminal" });
      const adapter = new PipesSessionAdapter({
        base: stateDir,
        root: dir,
        baseEnv: environment,
        holder: { exec: "node", args: [ARTIFACT, "session-holder", "holder"] },
        intermediate: { exec: "node", args: [ARTIFACT, "session-holder"] },
        ptyProbe: noTerminal,
      });
      const launcher = createSessionWorkerLauncher({
        adapter,
        self: { exec: "node", args: [ARTIFACT] },
        root: dir,
        stateBase: stateDir,
        environment,
        rules: [],
        servedTools: () => workerServedTools(join(dir, ".kodel")),
        which: (name) => findOnPath(name, environment),
        exec: execIn(environment),
        platform: process.platform,
        clock: Date.now,
        uuid: () => randomUUID(),
        ptyProbe: noTerminal,
      });
      const worktrees = new GitWorktreeProvider(dir);
      cleanups.push(async () => {
        for (const entry of await adapter.list().catch(() => [])) {
          await adapter.stop(entry.id).catch(() => {});
          await adapter.remove(entry.id).catch(() => {});
        }
        if (process.env.KODEL_AGENT_KEEP === "1") return;
        rmSync(dir, { recursive: true, force: true });
        rmSync(stateDir, { recursive: true, force: true });
      });
      const workers = workerSessions({
        adapter,
        startSession: (input) => {
          if (launcher.startSession === undefined) throw new Error("no startSession");
          return launcher.startSession(input);
        },
        worktrees,
        openRuns: async () => [],
        taskExists: async () => "off",
        engines: () => enginesAgainstHead({ root: dir, storeRoot: join(dir, ".kodel") }),
        redact: (text) => text,
      });

      const feed = async (id: string): Promise<SessionEvent[]> => (await adapter.feed?.(id)) ?? [];
      const turnsEnded = (events: SessionEvent[]) =>
        events.filter((e) => e.type === "turn.completed").length;
      const until = async <T>(what: string, check: () => Promise<T | undefined>) => {
        const end = Date.now() + TURN_TIMEOUT_MS;
        for (;;) {
          const value = await check();
          if (value !== undefined) return value;
          if (Date.now() > end) throw new Error(`not reached: ${what}`);
          await sleep(1_000);
        }
      };

      const checked = await workers.check({
        text: "Reply with the single word PONG.",
        branch: "own",
      });
      expect(checked.ok && checked.diffs).toEqual([]);
      if (!checked.ok) return;
      const started = await workers.start(
        { text: "Reply with the single word PONG.", branch: "own" },
        checked,
      );
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const { worker } = started;
      expect(worker).toMatchObject({ shared: false, state: "running", engine: "claude" });
      expect(worker.branch).toBe(`kodel/${worker.wid}`);
      expect(existsSync(join(dir, ".kodel", "worktrees", worker.wid))).toBe(true);

      // the first message is the person's, and the agent answers it
      const first = await until("the first turn ends", async () => {
        const events = await feed(worker.id);
        return turnsEnded(events) >= 1 ? events : undefined;
      });
      expect(first.find((e) => e.type === "message.person")).toMatchObject({
        text: "Reply with the single word PONG.",
      });
      expect(JSON.stringify(first)).toContain("PONG");

      // a second message
      expect((await workers.send(worker.wid, "Now reply with the single word PING.")).ok).toBe(
        true,
      );
      const second = await until("the second turn ends", async () => {
        const events = await feed(worker.id);
        return turnsEnded(events) >= 2 ? events : undefined;
      });
      expect(JSON.stringify(second)).toContain("PING");

      // the stop ends the session and leaves its worktree
      expect((await workers.stop(worker.wid)).ok).toBe(true);
      const listed = await workers.list();
      expect(listed.find((w) => w.wid === worker.wid)?.state).not.toBe("running");
      expect(existsSync(join(dir, ".kodel", "worktrees", worker.wid))).toBe(true);
    },
    6 * TURN_TIMEOUT_MS,
  );
});
