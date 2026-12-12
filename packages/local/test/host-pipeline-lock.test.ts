// review: a run that writes its pipeline file (a restore, an accepted change) takes the lock a save of the same pipeline
// takes, so neither slips between the other's check and its write.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashSource, LocalPipelineHost, type LocalRun } from "../src";
import { pipelinePlace, withPipelineLock } from "../src/pipeline-store";

let top: string;
let dir: string;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), "kodel-plock-")));
  dir = join(top, "repo");
  env = { ...process.env, KODEL_STATE_DIR: join(top, "state") };
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      stdio: "ignore",
    });
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, ".kodel", "pipelines", "dev.yaml"), ONE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  git("add", "-A");
  git("commit", "-q", "-m", "pipeline");
});

afterEach(async () => {
  await rm(top, { recursive: true, force: true });
});

const ONE = [
  "version: 1",
  "name: dev",
  "nodes:",
  "  - { slug: plan, kind: agent, prompt: plan }",
  "  - { slug: work, kind: agent, prompt: work }",
  "edges:",
  "  - { from: plan, to: work }",
  "",
].join("\n");

const settled = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
  let done = false;
  void p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, ms));
  return done;
};

describe("review a run's writes of its pipeline file", () => {
  test("left_a_restore_and_an_accepted_change_wait_for_a_save_of_the_same_pipeline", async () => {
    const pipelines = new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env });
    const started = await pipelines.start({ pipeline: "dev", task: "t", restart: false });
    const run = (await pipelines.open(started.run.runId)) as LocalRun;
    const file = join(dir, ".kodel", "pipelines", "dev.yaml");
    const { folder } = await pipelinePlace(dir, { env, dataDir: join(dir, ".kodel") });

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // A save that holds the lock: what it checked must still hold when it writes.
    const save = withPipelineLock(folder, "dev", async () => {
      entered();
      await held;
    });
    await inside;
    await writeFile(file, `${ONE}# edited\n`);
    const restore = run.restoreFile();
    expect(await settled(restore, 300)).toBe(false);
    expect(await readFile(file, "utf8")).toBe(`${ONE}# edited\n`);
    release();
    await save;
    expect(await restore).toMatchObject({ hash: hashSource(ONE) });
    expect(await readFile(file, "utf8")).toBe(ONE);

    // A proposal the run accepts writes the file under the same lock.
    const TWO = ONE.replace("prompt: work", "prompt: work well");
    let releaseAgain = () => {};
    const heldAgain = new Promise<void>((resolve) => {
      releaseAgain = resolve;
    });
    let enteredAgain = () => {};
    const insideAgain = new Promise<void>((resolve) => {
      enteredAgain = resolve;
    });
    const saveAgain = withPipelineLock(folder, "dev", async () => {
      enteredAgain();
      await heldAgain;
    });
    await insideAgain;
    const accept = run.acceptChange({ source: "proposal", text: TWO });
    expect(await settled(accept, 300)).toBe(false);
    expect(await readFile(file, "utf8")).toBe(ONE);
    releaseAgain();
    await saveAgain;
    expect(await accept).toMatchObject({ ok: true });
    expect(await readFile(file, "utf8")).toBe(TWO);
  });
});
