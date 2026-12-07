/**
 * TASK-M4CA: a background agent of `worker: sdk` under the node's `disk` sandbox, on the built binary. The real
 * launcher, adapter and holder; a fake `claude` (`writeFakeClaudeStream`) that drives the run through kodel's server,
 * which the holder serves over HTTP from outside the sandbox. The home folder is a fake one, with the node's state base
 * in it as on a person's machine.
 *
 * What it holds: the agent reaches kodel and works its run to a gate; it writes and commits in its working copy; it
 * reads no file of the home folder, writes nothing outside, and the run's records stay out of its reach.
 *
 * Skipped with the reason where the backend does not work (macOS inside another sandbox, Linux without bubblewrap or
 * user namespaces) or no socket can be bound; `KODEL_REQUIRE_SANDBOX=1` makes such a skip a failure.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { workerServedTools } from "../../packages/cli/src/worker-factory";
import {
  createSessionWorkerLauncher,
  execChild,
  findOnPath,
} from "../../packages/cli/src/worker-launcher-session";
import {
  detectDiskBackend,
  LocalPipelineHost,
  type LocalRun,
  PipesSessionAdapter,
} from "../../packages/local/src";
import { shortDir, socketSkipReason } from "../../packages/local/test/helpers/socket-env";
import { writeFakeClaudeStream } from "../../packages/testkit/src";

const REPO = resolve(import.meta.dir, "..", "..");
const ARTIFACT = join(REPO, "packages", "cli", "dist", "kodel.js");
const backend = detectDiskBackend();
const skip =
  socketSkipReason ??
  (spawnSync("node", ["--version"]).status === 0 ? undefined : "node is not on PATH") ??
  (backend.ok ? undefined : `the disk sandbox does not work here: ${backend.reason}`);
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_SANDBOX === "1") throw new Error(`sandbox e2e cannot run: ${skip}`);
  console.log(`sandbox e2e skipped: ${skip}`);
}
const e2e = test.skipIf(skip !== undefined);

const DEMO = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write greeting.txt for {{task}}",
  "  - slug: approve",
  "    kind: human",
  "    prompt: Looks fine?",
  "  - slug: finish",
  "    kind: agent",
  "    prompt: say it is done",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: finish }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
  if (skip !== undefined) return;
  const built = spawnSync("bun", ["run", "build"], { cwd: REPO, stdio: "pipe", encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
  if (!existsSync(ARTIFACT)) throw new Error(`the build left no ${ARTIFACT}`);
}, 180_000);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(
  what: string,
  check: () => Promise<T | undefined>,
  ms = 45_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`not reached in ${ms} ms: ${what}`);
    await sleep(100);
  }
}

describe("TASK-M4CA an sdk worker under the disk sandbox", () => {
  e2e(
    "m4ca_e2e_sandboxed_worker_reaches_kodel_and_only_its_area",
    async () => {
      const top = realpathSync(shortDir("kd-m4ca-"));
      made.push(top);
      const home = join(top, "home");
      const state = join(home, ".kodel");
      const root = join(home, "code", "repo");
      const tools = join(top, "tools");
      const outside = join(top, "outside");
      for (const dir of [state, root, tools, outside, join(home, ".ssh")])
        mkdirSync(dir, { recursive: true });
      const canary = `m4ca-canary-${randomUUID()}`;
      // Signed in for the sandbox, as `kodel agent login claude` leaves it.
      mkdirSync(join(state, "engines", "claude"), { recursive: true });
      writeFileSync(
        join(state, "engines", "claude", "oauth-token"),
        "m4ca-fake-token-0123456789\n",
      );
      writeFileSync(join(home, ".ssh", "id_ed25519"), canary);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
      writeFileSync(join(root, ".kodel", "pipelines", "demo.yaml"), DEMO);
      writeFileSync(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
      writeFileSync(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n.kodel/tasks\n");
      git("add", "-A");
      git("commit", "-q", "-m", "initial");

      // The step: write and commit in the area; read the home's key; write outside; reach the run's records.
      const step = [
        "printf hello > greeting.txt",
        "git add greeting.txt && git commit -q -m greeting && echo committed > committed.txt",
        `cat '${join(home, ".ssh", "id_ed25519")}' > leak.txt 2>/dev/null`,
        `ls '${state}' > listing.txt 2>/dev/null`,
        `printf x > '${join(outside, "escape.txt")}' 2>/dev/null`,
        "printf '%s' \"$HOME\" > home.txt",
        "printf '%s' \"$CLAUDE_CODE_OAUTH_TOKEN\" > token.txt",
        "true",
      ].join("; ");
      const fake = writeFakeClaudeStream({
        dir: join(tools, "bin"),
        mcp: true,
        rest: { steps: [{ drive: true, do: step }] },
      });
      const environment: Record<string, string | undefined> = {
        PATH: [fake.bin, process.env.PATH ?? ""].join(":"),
        HOME: home,
        KODEL_STATE_DIR: state,
        ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      };
      const noTerminal = () => ({ ok: false as const, reason: "an sdk worker needs no terminal" });
      const adapter = new PipesSessionAdapter({
        base: state,
        root,
        baseEnv: environment,
        holder: { exec: "node", args: [ARTIFACT, "session-holder", "holder"] },
        intermediate: { exec: "node", args: [ARTIFACT, "session-holder"] },
        ptyProbe: noTerminal,
      });
      const launcher = createSessionWorkerLauncher({
        adapter,
        self: { exec: "node", args: [ARTIFACT] },
        root,
        stateBase: state,
        environment,
        rules: [],
        servedTools: () => workerServedTools(join(root, ".kodel")),
        which: (name) => findOnPath(name, environment),
        exec: execChild,
        platform: process.platform,
        clock: Date.now,
        uuid: () => randomUUID(),
        engines: async () => ({ ok: true, engines: { claude: { worker: "sdk" as const } } }),
        ptyProbe: noTerminal,
        // The fake writes its log beside itself: the person opens that folder, as one would a shared cache.
        sandbox: async () => ({ mode: "disk", read_paths: [], write_paths: [tools] }),
      });
      const host = new LocalPipelineHost({
        root,
        integrityDir: state,
        heartbeatMs: 0,
        environment: {},
      });
      try {
        const run = (await host.start({ pipeline: "demo", task: "greet", restart: false }))
          .run as LocalRun;
        await launcher.start({ runId: run.runId, workdir: root, title: "greet" });
        await until("the run waits at its gate", async () =>
          "waiting" in (await run.inspect()) ? true : undefined,
        );
        // The agent reached kodel over HTTP, from inside the sandbox.
        await until("the agent's completion is in its log", async () =>
          fake.events().some((e) => e.event === "kodel" && e.name === "pipeline_complete_step")
            ? true
            : undefined,
        );
        expect(fake.events().some((e) => e.event === "mcp" && e.transport === "http")).toBe(true);
        // Its own area: written and committed.
        expect(readFileSync(join(root, "greeting.txt"), "utf8")).toBe("hello");
        expect(readFileSync(join(root, "committed.txt"), "utf8").trim()).toBe("committed");
        expect(
          execFileSync("git", ["log", "--format=%s", "-1"], { cwd: root }).toString().trim(),
        ).toBe("greeting");
        // Nothing of the home folder, nothing outside, nothing of the state base.
        expect(readFileSync(join(root, "leak.txt"), "utf8")).not.toContain(canary);
        // macOS lists nothing; Linux shows the empty skeleton bubblewrap made for the private home's mount, and no
        // file of the base (the registry, node.sock, the runs).
        const listed = readFileSync(join(root, "listing.txt"), "utf8").split("\n").filter(Boolean);
        expect(listed.filter((name) => name !== "sandbox")).toEqual([]);
        expect(existsSync(join(outside, "escape.txt"))).toBe(false);
        // Its home is a private one in the state base, not the person's.
        const privateHome = readFileSync(join(root, "home.txt"), "utf8");
        // The engine got the token the person gave the sandbox.
        expect(readFileSync(join(root, "token.txt"), "utf8")).toBe("m4ca-fake-token-0123456789");
        expect(privateHome.startsWith(join(state, "sandbox", "homes"))).toBe(true);
      } finally {
        for (const row of await adapter.list().catch(() => [])) {
          if (row.status.state === "running" || row.status.childAlive)
            await adapter.stop(row.id).catch(() => {});
        }
      }
    },
    180_000,
  );
});
