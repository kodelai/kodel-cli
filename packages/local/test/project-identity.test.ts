/**
 * Phase 1 of the move to hosts and executors, on a real checkout: a project gets its uuid once, from nothing on
 * the path or the folder's name, keeps it in its settings under the state base, and a host stamps every record of
 * a run with the project, the epoch it holds and a uuid of its own.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isUuid } from "@kodel-ai/pipeline-core";
import {
  addProject,
  ensureProjectIdentity,
  LocalPipelineHost,
  type LocalRun,
  newUuid,
  projectHome,
  readProjectIdentity,
  readRegistry,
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

let dir: string;
let base: string;
let env: Record<string, string | undefined>;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

beforeEach(async () => {
  const top = await realpath(await mkdtemp(join(tmpdir(), "kodel-ph1ids-")));
  dir = join(top, "My App");
  base = join(top, "state");
  env = { ...process.env, KODEL_STATE_DIR: base };
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  git("init", "-q", "-b", "trunk");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});

afterEach(async () => {
  await rm(join(dir, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("ph1ids the identity of a project on this machine", () => {
  test("ph1ids_project_has_a_stable_uuid", async () => {
    const first = await ensureProjectIdentity(dir, env);
    expect(isUuid(first.uuid)).toBe(true);
    expect(first.epoch).toBe(1);
    // the uuid is not made from the folder or the path
    expect(first.uuid).not.toContain("my-app");
    // made once: every later reader, and two at once, find the same one
    const [a, b] = await Promise.all([
      ensureProjectIdentity(dir, env),
      ensureProjectIdentity(dir, env),
    ]);
    expect(a.uuid).toBe(first.uuid);
    expect(b.uuid).toBe(first.uuid);
    expect((await readProjectIdentity(dir, env))?.uuid).toBe(first.uuid);
    // kept in the project's settings under the state base, never in the repository
    const home = await projectHome(dir, env);
    expect(home.file.startsWith(base)).toBe(true);
    expect(await readFile(home.file, "utf8")).toContain(`uuid: ${first.uuid}`);
  });

  test("ph1ids_project_has_one_repository_from_its_checkout", async () => {
    // no origin: the repository is named by the folder, with no URL, on the branch of the checkout
    expect((await ensureProjectIdentity(dir, env)).repositories).toEqual([
      { name: "my-app", default_branch: "trunk", primary: true },
    ]);
    // with an origin, a fresh project takes its URL, never the credential in it
    await rm(base, { recursive: true, force: true });
    git("remote", "add", "origin", "https://x-access-token:s3cr3t@github.com/acme/widgets.git");
    const identity = await ensureProjectIdentity(dir, env);
    expect(identity.repositories).toEqual([
      {
        name: "widgets",
        clone_url: "https://github.com/acme/widgets.git",
        default_branch: "trunk",
        primary: true,
      },
    ]);
    expect(await readFile((await projectHome(dir, env)).file, "utf8")).not.toContain("s3cr3t");
  });

  test("ph1ids_the_uuid_stays_when_the_checkout_moves", async () => {
    // `storage: home` keeps the settings with the history of the project, not with the path of its checkout
    await writeFile(
      join(dir, ".kodel", "config.yaml"),
      "worktree:\n  mode: off\nstorage: home\nproject_id: my-app-k3f9a2x1\n",
    );
    const before = await ensureProjectIdentity(dir, env);
    const moved = join(dir, "..", "renamed");
    await rename(dir, moved);
    dir = moved;
    expect((await ensureProjectIdentity(dir, env)).uuid).toBe(before.uuid);
  });

  test("ph1ids_the_registry_keeps_the_uuid_of_the_settings", async () => {
    const {
      folder: _folder,
      config: _config,
      ...entry
    } = await addProject(base, {
      root: dir,
      env,
    });
    const identity = await readProjectIdentity(dir, { ...env, KODEL_STATE_DIR: base });
    expect(entry.uuid).toBe(identity?.uuid as string);
    expect((await readRegistry(base)).projects).toEqual([entry]);
    expect(await readFile(join(base, "projects.yaml"), "utf8")).toContain(`uuid: ${entry.uuid}`);
  });

  test("ph1ids_uuid_v7_is_time_ordered_and_unique", () => {
    const ids = Array.from({ length: 200 }, (_, i) => newUuid(1_800_000_000_000 + i));
    expect(ids.every(isUuid)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
    expect(ids[0]?.[14]).toBe("7");
  });
});

describe("ph1ids a host stamps what it writes", () => {
  test("ph1ids_every_record_of_a_run_names_the_project_and_has_a_uuid_and_the_epoch", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env });
    const { run } = await host.start({ pipeline: "demo", task: "t", restart: false });
    const identity = await readProjectIdentity(dir, env);
    const runDir = join(dir, ".kodel", "runs", run.runId);
    const state = JSON.parse(await readFile(join(runDir, "state.json"), "utf8"));
    expect(state).toMatchObject({ v: 3, project: identity?.uuid, epoch: 1 });
    const journal = (await readFile(join(runDir, "journal.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; epoch: number; event: string });
    expect(journal.length).toBeGreaterThan(0);
    expect(journal.every((r) => isUuid(r.id) && r.id[14] === "7" && r.epoch === 1)).toBe(true);
    expect(new Set(journal.map((r) => r.id)).size).toBe(journal.length);
    expect(journal.find((r) => r.event === "run_started")).toMatchObject({
      project: identity?.uuid,
    });
  });

  test("ph1ids_a_host_of_an_older_epoch_only_reads_the_run", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env });
    const { run } = await host.start({ pipeline: "demo", task: "t", restart: false });
    const identity = await ensureProjectIdentity(dir, env);
    const newer = new LocalPipelineHost({
      root: dir,
      heartbeatMs: 0,
      environment: env,
      project: { uuid: identity.uuid, epoch: 2 },
    });
    const opened = (await newer.open(run.runId)) as LocalRun;
    // the epoch lands with the first write of the newer host
    await opened.cancel({ reason: "moved" });
    const state = JSON.parse(
      await readFile(join(dir, ".kodel", "runs", run.runId, "state.json"), "utf8"),
    );
    expect(state.epoch).toBe(2);
    const old = (await host.open(run.runId)) as LocalRun;
    const refused = await old.apply({ type: "tick" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("STALE_EPOCH");
  });
});
