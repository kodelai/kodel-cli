/**
 * A manager of the node shows the person a card instead of a command (`docs/plans/agent_cards.md`, PR 6), with the
 * real `claude`. The unit tests prove what the `show_*` tools answer and what the instructions say; what only a real
 * agent shows is that, asked "what waits for me?" with a run waiting at a gate, it calls `show_inbox` or `show_gate`
 * (the session's feed keeps a `ui.show` of `ui://kodel/inbox` or `ui://kodel/gate`) and does not spell
 * `kodel gate approve` in its words.
 *
 * The conversation is started as the node starts one (`createNodeManagers`: the holder, the engine over its sdk, the
 * node's manager server `kodel mcp --role manager --node --session-required`), on a state base of its own with one
 * registered project; no node runs and no person's command is run. The holder and the server are the built artifact on
 * Node (`bun run build` runs first), and a holder binds a unix socket: where none can be bound the scenario is skipped
 * with the reason printed. Runs outside the sandbox only (`KODEL_AGENT_TESTS=1`): it needs `claude` signed in.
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
import { createNodeManagers } from "../../packages/cli/src/manager-engines";
import { execChild } from "../../packages/cli/src/worker-launcher-session";
import {
  addProject,
  LocalPipelineHost,
  managerPlaceInput,
  PipesSessionAdapter,
  readRegistry,
} from "../../packages/local/src";
import type { SessionEvent } from "../../packages/pipeline-core/src";
import {
  agentEnv,
  ENABLED,
  engineLine,
  engineUnderTest,
  MINI_PIPELINE,
  MODEL,
  REPO_ROOT,
  sessionEnvOf,
  TURN_TIMEOUT_MS,
} from "./harness";

const ARTIFACT = join(REPO_ROOT, "packages", "cli", "dist", "kodel.js");
const CARD_URIS = ["ui://kodel/inbox", "ui://kodel/gate"];

/** A folder short enough for a socket name: the test runner's `TMPDIR` on macOS is longer than `sun_path`. */
const shortDir = (prefix: string): string => {
  try {
    return realpathSync(mkdtempSync(join("/tmp", prefix)));
  } catch {
    return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  }
};

async function socketProblem(): Promise<string | undefined> {
  if (process.platform === "win32") return "manager sessions are not supported on Windows";
  const dir = shortDir("kd-mc-bind-");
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

const definedEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((p): p is [string, string] => p[1] !== undefined));

const execIn =
  (env: Record<string, string | undefined>): Exec =>
  (file, args, options) =>
    execChild(file, args, { ...options, env: definedEnv(env) });

/** Why the scenario cannot run here, or nothing. */
async function problem(): Promise<string | undefined> {
  if (!ENABLED) return "KODEL_AGENT_TESTS is not 1";
  const sockets = await socketProblem();
  if (sockets !== undefined) return sockets;
  if (spawnSync("node", ["--version"]).status !== 0) return "node is not on the PATH";
  const probe = mkdtempSync(join(tmpdir(), "kd-mc-probe-"));
  try {
    const found = engineUnderTest("claude", probe);
    if (!found.ok) return found.reason;
    console.log(engineLine(found));
    const auth = await agentProfile("claude")?.authProbe(
      execIn(sessionEnvOf(probe, process.env)),
      Date.now,
    );
    if (auth?.known === true && !auth.loggedIn) return "claude is not signed in";
    return undefined;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const SKIPPED = await problem();
if (SKIPPED !== undefined && ENABLED) console.log(`manager cards scenario skipped: ${SKIPPED}`);
const scenario = SKIPPED === undefined ? test : test.skip;

beforeAll(() => {
  if (SKIPPED !== undefined) return;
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

/** A project with a run waiting at its gate `approve`, registered with a node's state base of its own. */
async function world() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-mc-")));
  const base = shortDir("kd-mc-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "pipelines", "mini.yaml"), MINI_PIPELINE);
  writeFileSync(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  writeFileSync(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");

  const bin = join(base, "bin");
  const placed = engineUnderTest("claude", bin, process.env, { version: false });
  if (!placed.ok) throw new Error(placed.reason);
  const environment = sessionEnvOf(bin, agentEnv(base));

  const host = new LocalPipelineHost({ root: dir, integrityDir: base, heartbeatMs: 0 });
  const started = await host.start({
    pipeline: "mini",
    task: "create hello.txt",
    title: "say-hello",
    restart: false,
  });
  const runId = started.run.runId;
  writeFileSync(join(dir, "hello.txt"), "hello\n");
  const run = await host.open(runId);
  await run?.completeStep("write", 1, "written");
  await run?.settle();
  const atGate = (await run?.state())?.active.find((v) => v.phase === "human");
  if (atGate?.node !== "approve") throw new Error(`the run does not wait at the gate: ${runId}`);

  await addProject(base, { root: dir, id: "demo", env: environment });
  const self = { exec: "node", args: [ARTIFACT] };
  const sessions = new PipesSessionAdapter({
    base,
    root: managerPlaceInput(base).root,
    baseEnv: environment,
    holder: { exec: "node", args: [ARTIFACT, "session-holder", "holder"] },
    intermediate: { exec: "node", args: [ARTIFACT, "session-holder"] },
    ptyProbe: () => ({ ok: false as const, reason: "a manager needs no terminal" }),
  });
  const managers = createNodeManagers({
    base,
    environment,
    self,
    sessions,
    // the model of the scenarios, as the person would set it in the manager: block
    registry: async () => ({
      ...(await readRegistry(base)),
      manager: { engines: { claude: { model: MODEL } } },
    }),
    exec: execIn(environment),
    uuid: randomUUID,
  });
  cleanups.push(async () => {
    for (const entry of await sessions.list().catch(() => [])) {
      await sessions.stop(entry.id).catch(() => {});
      await sessions.remove(entry.id).catch(() => {});
    }
    if (process.env.KODEL_AGENT_KEEP === "1") {
      console.log(`kept for inspection: ${dir} (state: ${base})`);
      return;
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  });
  return { runId, managers };
}

/** The events of a conversation until its first turn ends (or the time is up). */
async function firstTurn(
  managers: Awaited<ReturnType<typeof world>>["managers"],
  id: string,
  timeoutMs: number,
): Promise<SessionEvent[]> {
  const feed = await managers.events(id);
  const seen: SessionEvent[] = [];
  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      feed.onEvent((event) => {
        seen.push(event);
        if (event.type === "turn.completed") done();
      });
      feed.onEnd(done);
    });
  } finally {
    feed.close();
  }
  return seen;
}

describe("a manager of the node shows a card, with a real agent", () => {
  scenario(
    "cards_manager_shows_what_waits_in_a_card_not_a_command",
    async () => {
      const { runId, managers } = await world();
      const view = await managers.start({
        text: "What waits for me? Show me the gate.",
      });
      const events = await firstTurn(managers, view.id, TURN_TIMEOUT_MS);

      const shows = events.filter(
        (e): e is Extract<SessionEvent, { type: "ui.show" }> => e.type === "ui.show",
      );
      const tools = events
        .filter((e) => e.type === "tool.started")
        .map((e) => (e as Extract<SessionEvent, { type: "tool.started" }>).name);
      const words = events
        .filter((e) => e.type === "message.completed")
        .map((e) => (e as Extract<SessionEvent, { type: "message.completed" }>).text)
        .join("\n");
      const why = `\nrun ${runId}\ntools: ${tools.join(", ")}\ncards: ${shows
        .map((s) => `${s.tool} ${s.uri}`)
        .join(", ")}\nevents: ${events.map((e) => e.type).join(", ")}\nwords:\n${words}`;
      console.log(`manager cards scenario:${why}`);

      expect(
        events.some((e) => e.type === "turn.completed"),
        `the turn did not end${why}`,
      ).toBe(true);
      expect(
        shows.some((s) => CARD_URIS.includes(s.uri)),
        `no card of the inbox or the gate was shown${why}`,
      ).toBe(true);
      expect(words, why).not.toContain("kodel gate approve");
    },
    TURN_TIMEOUT_MS + 120_000,
  );
});
