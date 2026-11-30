/**
 * `kodel monitor` on the built binary, on plain Node (TASK-VAKC): what the unit tests cannot show. The
 * output goes into a real pipe (more than the pipe holds, a reader that is slow, a reader that leaves),
 * the process that started the command goes away, and a real file-system event wakes the watch before
 * its safety look. Like the other tests of this folder, it builds `packages/cli/dist/kodel.js` itself
 * (CI runs `bun test` before `bun run build`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { shellQuote } from "../../packages/cli/src/claude-worker";
import { LocalPipelineHost, monitorDeps } from "../../packages/local/src";
import { emptyMonitorBase, encodeCursorBase } from "../../packages/pipeline-core/src";

const REPO = resolve(import.meta.dir, "..", "..");
const ARTIFACT = join(REPO, "packages", "cli", "dist", "kodel.js");
/** Plain Node when one is on the PATH: the artifact is shipped for Node, not only for Bun. */
const RUNTIME =
  spawnSync("node", ["--version"], { encoding: "utf8" }).status === 0 ? "node" : process.execPath;

const DEMO = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write a file for {{task}}",
  "  - slug: approve",
  "    kind: human",
  "    prompt: Looks fine?",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

const CONFIG = "worktree:\n  mode: off\nhistory:\n  changes:\n    enabled: false\n";
const MANY = 600;

const temps: string[] = [];
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};
const children: ChildProcessWithoutNullStreams[] = [];
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface Project {
  root: string;
  env: Record<string, string>;
  host: LocalPipelineHost;
  /** A cursor that was told nothing, from before any run of the project. */
  empty: string;
}

function makeProject(): Project {
  const root = temp("kodel-e2e-monitor-");
  const stateDir = temp("kodel-e2e-monitor-state-");
  mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(root, ".kodel", "pipelines", "demo.yaml"), DEMO);
  writeFileSync(join(root, ".kodel", "config.yaml"), CONFIG);
  return {
    root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: stateDir,
      KODEL_STATE_DIR: stateDir,
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
    },
    // The same hash store the command reads: a run this host writes is not one changed outside kodel.
    host: new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: stateDir }),
    empty: encodeCursorBase(emptyMonitorBase(root, Date.now(), monitorDeps), monitorDeps),
  };
}

function monitor(project: Project, args: string[]) {
  const child = spawn(RUNTIME, [ARTIFACT, "--root", project.root, "monitor", ...args], {
    cwd: project.root,
    env: project.env,
  });
  children.push(child);
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  const exited = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
  return { child, err: () => err, exited };
}

const within = <T>(work: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    work,
    new Promise<T>((_, fail) => setTimeout(() => fail(new Error(`${what}: not in ${ms} ms`)), ms)),
  ]);

const linesOf = (text: string) => text.split("\n").filter((line) => line !== "");
type Json = Record<string, unknown>;

describe("vakc kodel monitor on the built binary", () => {
  beforeAll(() => {
    const built = spawnSync("bun", ["run", "build"], {
      cwd: REPO,
      stdio: "pipe",
      encoding: "utf8",
    });
    if (built.status !== 0) {
      throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
    }
    if (!existsSync(ARTIFACT)) throw new Error(`the build left no ${ARTIFACT}`);
  }, 120_000);

  test("vakc_monitor_on_the_built_binary", async () => {
    const project = makeProject();
    const started = new Set<string>();
    for (let n = 0; n < MANY; n++) {
      const outcome = await project.host.start({
        pipeline: "demo",
        task: `task ${n}`,
        title: `run-${String(n).padStart(4, "0")}-${"x".repeat(31)}`,
        restart: false,
      });
      started.add(outcome.run.runId);
    }
    await project.host.settle(5_000);
    expect(started.size).toBe(MANY);
    const startedIn = (out: string) =>
      linesOf(out)
        .map((line) => JSON.parse(line) as Json)
        .filter((event) => event.kind === "run_started")
        .map((event) => String(event.run_id));

    // (a) `--once` into a pipe: more than a pipe holds, every line arrives, and the last one is the cursor.
    {
      const m = monitor(project, ["--once", "--json", "--since", project.empty]);
      let out = "";
      m.child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      const code = await within(m.exited, 60_000, "--once over 600 runs");
      expect(`${code}: ${m.err()}`).toBe("0: ");
      expect(Buffer.byteLength(out)).toBeGreaterThan(64 * 1024);
      expect(out.endsWith("\n")).toBe(true);
      expect(new Set(startedIn(out))).toEqual(started);
      expect(startedIn(out)).toHaveLength(MANY);
      const objects = linesOf(out).map((line) => JSON.parse(line) as Json);
      expect(objects[0]).toEqual({ kind: "cursor", cursor: project.empty });
      expect(objects.at(-1)).toEqual({ kind: "cursor", cursor: expect.stringMatching(/^m1\./) });

      // The process after it, with that cursor, has nothing to tell.
      const next = monitor(project, [
        "--once",
        "--json",
        "--timeout",
        "1",
        "--since",
        String(objects.at(-1)?.cursor),
      ]);
      let again = "";
      next.child.stdout.on("data", (chunk: Buffer) => {
        again += chunk.toString("utf8");
      });
      expect(await within(next.exited, 60_000, "--once with the cursor")).toBe(2);
      expect(startedIn(again)).toEqual([]);
    }

    // The reader leaves after the first line, while the batch is gathered: the write of the batch
    // fails, the code is 1, and there is no trace of a crash.
    {
      const m = monitor(project, ["--once", "--json", "--since", project.empty]);
      m.child.stdout.once("data", () => m.child.stdout.destroy());
      const code = await within(m.exited, 60_000, "--once into a closed pipe");
      expect(code).toBe(1);
      expect(m.err()).not.toMatch(/EPIPE|Error|at .*\(/);
    }

    // (b) A stream whose reader does not read while 600 events come: it gets them all, then the cursor.
    {
      const m = monitor(project, ["--json", "--since", project.empty]);
      await sleep(4_000);
      let out = "";
      const all = new Promise<void>((done) => {
        m.child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.endsWith("\n") && startedIn(out).length >= MANY) done();
        });
      });
      await within(all, 60_000, "the stream's 600 events");
      expect(new Set(startedIn(out))).toEqual(started);
      expect(startedIn(out)).toHaveLength(MANY);
      expect(JSON.parse(linesOf(out).at(-1) ?? "{}")).toMatchObject({ kind: "cursor" });
      m.child.kill("SIGTERM");
      const code = await within(m.exited, 30_000, "the stream after SIGTERM");
      expect(`${code}: ${m.err()}`).toBe("0: ");
      expect(JSON.parse(linesOf(out).at(-1) ?? "{}")).toMatchObject({ kind: "cursor" });
    }
    project.host.stop();
  }, 300_000);

  test("vakc_monitor_on_the_built_binary_ends_with_its_shell", async () => {
    // (c) The shell that started a stream in the background leaves: the stream ends by itself.
    const project = makeProject();
    const command = [RUNTIME, ARTIFACT, "--root", project.root, "monitor"].map(shellQuote);
    const shell = spawn("sh", ["-c", `${command.join(" ")} & sleep 8`], {
      cwd: project.root,
      env: project.env,
    });
    children.push(shell);
    let out = "";
    let err = "";
    shell.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    shell.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    const began = Date.now();
    // The pipes close when the last process that holds them is gone: the monitor, after its shell.
    await within(
      new Promise<void>((done) => shell.on("close", () => done())),
      40_000,
      "the monitor of a shell that left",
    );
    expect(Date.now() - began).toBeGreaterThanOrEqual(8_000);
    expect(err).toBe("");
    // It left its cursor where a reader that is still there finds it.
    expect(linesOf(out).at(-1)).toMatch(/^cursor m1\.[A-Za-z0-9_-]+$/);
    project.host.stop();
  }, 60_000);

  test("vakc_real_fs_watch_wakes_the_monitor", async () => {
    const project = makeProject();
    const begin = async (title: string) => {
      const outcome = await project.host.start({
        pipeline: "demo",
        task: title,
        title,
        restart: false,
      });
      const run = await project.host.open(outcome.run.runId);
      if (run === undefined) throw new Error("the run cannot be opened");
      return run;
    };
    const waiting = await begin("waits-already");
    await waiting.completeStep("write", 1, "written");
    const going = await begin("gets-to-its-gate");
    await project.host.settle(5_000);

    const m = monitor(project, ["--initial"]);
    let out = "";
    const checks = new Set<() => void>();
    m.child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      for (const check of [...checks]) check();
    });
    const seen = (text: string) =>
      new Promise<number>((done) => {
        const check = () => {
          if (!out.includes(text)) return;
          checks.delete(check);
          done(Date.now());
        };
        checks.add(check);
        check();
      });
    // The summary is written after the first look; the watch and its first safety look follow at once.
    await within(seen(`gate ${waiting.runId} approve#1`), 30_000, "the summary");
    await sleep(700);
    const changedAt = Date.now();
    await going.completeStep("write", 1, "written");
    const toldAt = await within(seen(`gate ${going.runId} approve#1`), 30_000, "the gate");
    m.child.kill("SIGTERM");
    await within(m.exited, 30_000, "the stream after SIGTERM");
    project.host.stop();

    const took = toldAt - changedAt;
    const off = linesOf(out).find((line) => line.startsWith("not_watching fs "));
    if (off !== undefined) {
      // No file-system events here (an agent's sandbox, a full inotify table): the safety look told it.
      expect(took).toBeLessThan(7_000);
      const reason = `vakc_real_fs_watch_wakes_the_monitor: skipped, no file-system events here: ${off}`;
      if (process.env.KODEL_REQUIRE_FSWATCH === "1") throw new Error(reason);
      console.log(reason);
      return;
    }
    // The next safety look was more than four seconds away: only a file-system event tells it sooner.
    expect(took).toBeLessThan(4_000);
  }, 120_000);
});
