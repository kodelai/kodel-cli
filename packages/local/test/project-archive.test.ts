/**
 * Phase 1, task 6, on a real file node: the state a node keeps of a project (its settings, pipelines, tasks, a run
 * with its journal and an attachment, a session with its feed) goes into one archive and comes back, in another
 * state base and another checkout, as the same archive.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeProjectArchive, KodelError } from "@kodel-ai/pipeline-core";
import {
  archiveSha256,
  collectProjectArchive,
  ensureProjectIdentity,
  exportProjectArchive,
  importProjectArchive,
  LocalPipelineHost,
  projectHome,
  sessionPlace,
} from "../src";

const PIPELINE = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write it",
  "  - slug: approve",
  "    kind: human",
  "    prompt: ok?",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

let top: string;

const checkout = async (name: string): Promise<string> => {
  const dir = join(top, name);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(
    join(dir, ".gitignore"),
    ".kodel/runs\n.kodel/worktrees\n.kodel/sessions.jsonl\n",
  );
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  git("remote", "add", "origin", "https://github.com/acme/widgets.git");
  return dir;
};

beforeEach(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), "kodel-ph1arch-")));
});

afterEach(async () => {
  await rm(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A project with something in every part a node keeps: a run, an attachment, a task, a session, a proposal. */
async function fixtureProject(): Promise<{
  root: string;
  env: Record<string, string | undefined>;
}> {
  const root = await checkout("source");
  const env = { ...process.env, KODEL_STATE_DIR: join(top, "state-a") };
  const host = new LocalPipelineHost({ root, heartbeatMs: 0, environment: env });
  const { run } = await host.start({ pipeline: "demo", task: "t", restart: false });
  const identity = await ensureProjectIdentity(root, env);
  const runDir = join(root, ".kodel", "runs", run.runId);
  await mkdir(join(runDir, "attachments"), { recursive: true });
  await writeFile(
    join(runDir, "attachments", `${"b".repeat(64)}-shot.png`),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]),
  );
  const home = await projectHome(root, env);
  await mkdir(join(home.folder, "tasks"), { recursive: true });
  await writeFile(join(home.folder, "tasks", "WID-1.yaml"), "key: WID-1\ntitle: Do it\n");
  await writeFile(join(root, ".kodel", "sessions.jsonl"), "");
  const sessions = sessionPlace({ base: join(top, "state-a"), root }).dir;
  const own = join(sessions, "a_0mx5ybxva_0001");
  await mkdir(own, { recursive: true });
  await writeFile(
    join(own, "session.json"),
    JSON.stringify({ v: 2, id: "a_0mx5ybxva_0001", project: identity.uuid, epoch: 1 }),
  );
  await writeFile(
    join(own, "events.jsonl"),
    `${JSON.stringify({ v: 2, id: "0190a000-0000-7000-8000-0000000000e1", seq: 1, type: "turn.started" })}\n`,
  );
  await writeFile(join(own, "tail.txt"), "done\n");
  await writeFile(join(own, "start.lock"), "");
  // a session of another project on the same machine is not this project's
  const other = join(sessions, "a_0mx5ybxva_0002");
  await mkdir(other, { recursive: true });
  await writeFile(join(other, "session.json"), JSON.stringify({ v: 2, project: "someone-else" }));
  return { root, env };
}

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof KodelError) return error.code;
    throw error;
  }
  return undefined;
};

describe("ph1arch the archive of a project on a file node", () => {
  test("ph1arch_file_node_round_trip_export_import_export", async () => {
    const { root, env } = await fixtureProject();
    const now = () => 1_800_000_000_000;
    const bytes = await exportProjectArchive({ root, env, name: "widgets", now });
    const { manifest, archive } = decodeProjectArchive(bytes, archiveSha256);
    const identity = await ensureProjectIdentity(root, env);
    expect(manifest.project).toBe(identity.uuid);
    expect(manifest.epoch).toBe(1);
    const count = (name: string) => manifest.sections.find((s) => s.name === name)?.entries;
    expect(count("settings")).toBe(1);
    expect(count("tasks")).toBe(1);
    expect(count("attachments")).toBe(1);
    expect(archive.sections.pipelines.map((e) => e.path)).toEqual(["pipelines/demo.yaml"]);
    expect(archive.sections.sessions.map((e) => e.path)).toEqual([
      "a_0mx5ybxva_0001/events.jsonl",
      "a_0mx5ybxva_0001/session.json",
      "a_0mx5ybxva_0001/tail.txt",
    ]);
    const runPaths = archive.sections.runs.map((e) => e.path);
    expect(runPaths).toContain("sessions.jsonl");
    expect(runPaths.some((path) => path.endsWith("/journal.jsonl"))).toBe(true);
    expect(runPaths.some((path) => path.endsWith("/state.json"))).toBe(true);
    expect(archive.project.repositories[0]?.clone_url).toBe("https://github.com/acme/widgets.git");

    // a new host: another state base, a fresh clone of the repository
    const target = await checkout("target");
    const targetEnv = { ...process.env, KODEL_STATE_DIR: join(top, "state-b") };
    const placed = await importProjectArchive(bytes, { root: target, env: targetEnv });
    expect(placed.manifest).toEqual(manifest);
    // the pipeline the clone has already is kept, everything else is written
    const entries = Object.values(archive.sections).reduce((n, list) => n + list.length, 0);
    expect(placed.written).toBe(entries - 1);
    expect((await ensureProjectIdentity(target, targetEnv)).uuid).toBe(identity.uuid);
    const again = await exportProjectArchive({
      root: target,
      env: targetEnv,
      name: "widgets",
      now,
    });
    expect(new TextDecoder().decode(again)).toBe(new TextDecoder().decode(bytes));

    // the run reads on the new host as it did on the old one
    const runId = runPaths[0]?.split("/")[0] as string;
    const host = new LocalPipelineHost({ root: target, heartbeatMs: 0, environment: targetEnv });
    const opened = await host.open(runId);
    expect(opened).toBeDefined();
    const state = JSON.parse(
      await readFile(join(target, ".kodel", "runs", runId, "state.json"), "utf8"),
    ) as { project: string; epoch: number };
    expect(state).toMatchObject({ project: identity.uuid, epoch: 1 });
  });

  test("ph1arch_import_never_overwrites_a_project", async () => {
    const { root, env } = await fixtureProject();
    const bytes = await exportProjectArchive({ root, env });
    // the same place again: the settings are there
    const target = await checkout("target");
    const targetEnv = { ...process.env, KODEL_STATE_DIR: join(top, "state-b") };
    await importProjectArchive(bytes, { root: target, env: targetEnv });
    expect(await codeOf(importProjectArchive(bytes, { root: target, env: targetEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
    // a checkout whose pipeline differs from the archive's: nothing at all is written
    const other = await checkout("other");
    await writeFile(join(other, ".kodel", "pipelines", "demo.yaml"), `${PIPELINE}# changed\n`);
    const otherEnv = { ...process.env, KODEL_STATE_DIR: join(top, "state-c") };
    expect(await codeOf(importProjectArchive(bytes, { root: other, env: otherEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
    expect((await readdir(join(other, ".kodel"))).sort()).toEqual(["config.yaml", "pipelines"]);
    // a tampered archive is refused before anything is looked at
    const tampered = new Uint8Array(bytes);
    const at = new TextDecoder().decode(bytes).indexOf("WID-1");
    tampered[at] = "X".charCodeAt(0);
    const fresh = await checkout("fresh");
    const freshEnv = { ...process.env, KODEL_STATE_DIR: join(top, "state-d") };
    expect(await codeOf(importProjectArchive(tampered, { root: fresh, env: freshEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
  });

  test("ph1arch_a_secret_in_the_state_stops_the_export", async () => {
    const { root, env } = await fixtureProject();
    const archive = await collectProjectArchive({ root, env });
    expect(archive.sections.runs.length).toBeGreaterThan(0);
    const home = await projectHome(root, env);
    await writeFile(join(home.folder, "tasks", "WID-2.json"), '{"title":"x","password":"hunter2"}');
    expect(await codeOf(exportProjectArchive({ root, env }))).toBe("SECRET_IN_RECORD");
  });
});
