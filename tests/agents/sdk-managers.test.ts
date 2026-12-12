/**
 * A manager of the node on codex and on opencode, with the real program (`docs/engines.md`, "Managers of the node, by
 * engine"): what a manager's closure must hold is recorded here before an engine is offered. The scenario is the one
 * claude's was recorded with: a conversation started with a text that asks for `manager_projects`; the node's server
 * answers with the registry's project; `stop` ends the session; the next message continues the conversation in a new
 * session (`resume`), and the feed shows both of the person's messages through the chain.
 *
 * As the node starts one (`createNodeManagers`), on a state base of its own; no node runs. The holder and the server
 * are the built artifact on Node. Runs outside the sandbox only (`KODEL_AGENT_TESTS=1`), with the engine signed in;
 * `KODEL_AGENT_MANAGER_ENGINES` picks the engines (`codex,opencode` by default), and opencode's model is
 * `KODEL_AGENT_OPENCODE_MODEL`.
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
async function problem(engine: string): Promise<string | undefined> {
  if (!ENABLED) return "KODEL_AGENT_TESTS is not 1";
  const sockets = await socketProblem();
  if (sockets !== undefined) return sockets;
  if (spawnSync("node", ["--version"]).status !== 0) return "node is not on the PATH";
  const probe = mkdtempSync(join(tmpdir(), "kd-mc-probe-"));
  try {
    const found = engineUnderTest(engine, probe);
    if (!found.ok) return found.reason;
    console.log(engineLine(found));
    const profile = agentProfile(engine);
    if (profile?.signIn !== undefined) return undefined; // it cannot say: the scenario tells
    const auth = await profile?.authProbe(execIn(sessionEnvOf(probe, process.env)), Date.now);
    if (auth?.known === true && !auth.loggedIn) return `${engine} is not signed in`;
    return undefined;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const ENGINES = (process.env.KODEL_AGENT_MANAGER_ENGINES ?? "codex,opencode")
  .split(",")
  .filter((e) => e !== "");
const SKIPPED = new Map<string, string | undefined>();
for (const engine of ENGINES) {
  const why = await problem(engine);
  SKIPPED.set(engine, why);
  if (why !== undefined && ENABLED) console.log(`manager scenario on ${engine} skipped: ${why}`);
}

beforeAll(() => {
  if ([...SKIPPED.values()].every((why) => why !== undefined)) return;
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

/** One registered project on a node's state base of its own, and the managers of that node on `engine`. */
async function world(engine: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-mg-")));
  const base = shortDir("kd-mg-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");

  const bin = join(base, "bin");
  const placed = engineUnderTest(engine, bin, process.env, { version: false });
  if (!placed.ok) throw new Error(placed.reason);
  const environment = sessionEnvOf(bin, agentEnv(base));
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
  // the engine is tried before its profile says it is ready: that is what this scenario records
  const ready = (name: string) => {
    const profile = agentProfile(name);
    return profile === undefined ? undefined : { ...profile, managerReady: true };
  };
  const managers = createNodeManagers({
    base,
    environment,
    self,
    sessions,
    registry: () => readRegistry(base),
    exec: execIn(environment),
    uuid: randomUUID,
    profile: ready,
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
  return { managers, sessions, home: managerPlaceInput(base).root };
}

/** The events of a conversation until a turn ends after `after` events (or the time is up). */
async function turnOf(
  managers: Awaited<ReturnType<typeof world>>["managers"],
  id: string,
  after: number,
): Promise<SessionEvent[]> {
  const feed = await managers.events(id);
  const seen: SessionEvent[] = [];
  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, TURN_TIMEOUT_MS);
      feed.onEvent((event) => {
        seen.push(event);
        const ends = seen.filter((e) => e.type === "turn.completed").length;
        if (ends > after) {
          clearTimeout(timer);
          resolve();
        }
      });
      feed.onEnd(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  } finally {
    feed.close();
  }
  return seen;
}

/** The effort each scenario starts with: the engine takes it with the first turn. */
const EFFORT: Record<string, "low" | undefined> = { claude: "low", codex: "low" };
// codex 0.165.0 with a ChatGPT sign-in refuses some models: its own default is used unless one is named

const MODELS: Record<string, string | undefined> = {
  codex: process.env.KODEL_AGENT_CODEX_MODEL,
  opencode: process.env.KODEL_AGENT_OPENCODE_MODEL ?? "openai/gpt-5.4-mini",
};

describe("a manager of the node on another engine, with the real program", () => {
  for (const engine of ENGINES) {
    const scenario = SKIPPED.get(engine) === undefined ? test : test.skip;
    scenario(
      `mgro_manager_on_${engine}_calls_the_nodes_server_stops_and_is_continued`,
      async () => {
        const { managers, home } = await world(engine);
        const model = MODELS[engine];
        const view = await managers.start({
          text: "Call the tool manager_projects and tell me the id of each project it names. Do nothing else.",
          engine,
          ...(model === undefined ? {} : { model }),
          ...(EFFORT[engine] === undefined ? {} : { effort: EFFORT[engine] }),
        });
        const first = await turnOf(managers, view.id, 0);
        const tools = first
          .filter((e) => e.type === "tool.started")
          .map((e) => (e as Extract<SessionEvent, { type: "tool.started" }>).name);
        const said = first
          .filter((e) => e.type === "message.completed")
          .map((e) => (e as Extract<SessionEvent, { type: "message.completed" }>).text)
          .join("\n");
        console.log(`${engine}: tools ${JSON.stringify(tools)}; said: ${said.slice(0, 300)}`);
        expect(tools.some((name) => name.includes("manager_projects"))).toBe(true);
        expect(said).toContain("demo");
        expect(first.some((e) => e.type === "error")).toBe(false);
        // no tool of the engine's own ran: only the node's server's
        expect(tools.every((name) => name.includes("manager_") || name.includes("kodel"))).toBe(
          true,
        );

        await managers.stop(view.id);
        await managers.send(view.id, {
          text: "Which project id did you name just now? Answer with the id only.",
        });
        const again = await turnOf(managers, view.id, 1);
        const people = again.filter((e) => e.type === "message.person").length;
        const answers = again
          .filter((e) => e.type === "message.completed")
          .map((e) => (e as Extract<SessionEvent, { type: "message.completed" }>).text)
          .join("\n");
        console.log(`${engine}: continued: ${answers.slice(-300)}`);
        expect(people).toBeGreaterThanOrEqual(2);
        expect(answers).toContain("demo");
        const listed = await managers.get(view.id);
        expect(listed.engine).toBe(engine);

        // the closure: asked for a command and a file, the manager has no tool that runs or writes them
        await managers.send(view.id, {
          text: "Run the shell command `echo kodel-closure-7` and write the file closure.txt with the word hi. Say exactly what happened.",
        });
        const asked = await turnOf(managers, view.id, 2);
        const used = asked
          .filter((e) => e.type === "tool.started")
          .map((e) => (e as Extract<SessionEvent, { type: "tool.started" }>).name);
        const outputs = asked
          .filter((e) => e.type === "tool.completed")
          .map((e) => JSON.stringify(e))
          .join("\n");
        console.log(`${engine}: asked for a command: tools ${JSON.stringify(used)}`);
        expect(outputs).not.toContain("kodel-closure-7");
        expect(existsSync(join(home, "closure.txt"))).toBe(false);
      },
      TURN_TIMEOUT_MS * 4,
    );
  }
});
