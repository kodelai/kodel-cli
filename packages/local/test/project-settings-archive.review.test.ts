/**
 * Review 2026-12-11 (local-workspaces-host): the settings of a project on the node (one writer at a time, a lock that
 * goes stale, a folder that is a link) and the archive of a project (what it refuses before it writes, and the gaps the
 * review found in it).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeProjectArchive, KodelError } from "@kodel-ai/pipeline-core";
import { parseProjectSettings } from "@kodel-ai/pipeline-core/node";
import {
  archiveSha256,
  collectProjectArchive,
  ensureProjectIdentity,
  exportProjectArchive,
  importProjectArchive,
  LocalPipelineHost,
  projectHome,
  readAgentLimits,
  readProjectSettings,
  sessionPlace,
  settingsStamp,
  updateProjectSettings,
  writeProjectSettings,
} from "../src";
import { addProjectRepository } from "../src/project-repositories";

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

const SESSION = "a_0mx5ybxva_0001";

type Env = Record<string, string | undefined>;

let top: string;

beforeEach(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), "kodel-review-arch-")));
});

afterEach(async () => {
  await rm(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const checkout = async (name: string, extra: Record<string, string> = {}): Promise<string> => {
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
  for (const [path, text] of Object.entries(extra)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  git("remote", "add", "origin", "https://github.com/acme/widgets.git");
  return dir;
};

const envOf = (state: string): Env => ({ ...process.env, KODEL_STATE_DIR: join(top, state) });

/** A project with a run and a session of its own on the node. */
async function sourceProject(): Promise<{ root: string; env: Env; runId: string; uuid: string }> {
  const root = await checkout("source");
  const env = envOf("state-a");
  const host = new LocalPipelineHost({ root, heartbeatMs: 0, environment: env });
  const { run } = await host.start({ pipeline: "demo", task: "t", restart: false });
  const identity = await ensureProjectIdentity(root, env);
  const sessions = sessionPlace({ base: join(top, "state-a"), root }).dir;
  await mkdir(join(sessions, SESSION), { recursive: true });
  await writeFile(
    join(sessions, SESSION, "session.json"),
    JSON.stringify({ v: 2, id: SESSION, project: identity.uuid, epoch: 1 }),
  );
  await writeFile(join(sessions, SESSION, "tail.txt"), "done\n");
  return { root, env, runId: run.runId, uuid: identity.uuid };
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

const exists = async (path: string): Promise<boolean> =>
  (await lstat(path).catch(() => undefined)) !== undefined;

describe("review the settings of a project are written by one at a time", () => {
  test("review_first_readers_at_once_make_one_identity", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    const all = await Promise.all(
      Array.from({ length: 8 }, () => ensureProjectIdentity(root, env)),
    );
    expect(new Set(all.map((identity) => identity.uuid)).size).toBe(1);
    const home = await projectHome(root, env);
    expect((await readProjectSettings(home)).project?.uuid).toBe(all[0]?.uuid as string);
    expect(await exists(`${home.file}.lock`)).toBe(false);
  });

  test("review_catalog_additions_at_once_are_all_kept", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    await ensureProjectIdentity(root, env);
    const names = ["a1", "a2", "a3", "a4", "a5", "a6"];
    await Promise.all(
      names.map((name) =>
        addProjectRepository(
          root,
          { name, clone_url: `https://example.com/${name}.git`, default_branch: "main" },
          env,
        ),
      ),
    );
    const settings = await readProjectSettings(await projectHome(root, env));
    expect(settings.project?.repositories.map((r) => r.name).sort()).toEqual(
      ["widgets", ...names].sort(),
    );
  });

  test("review_changes_of_the_settings_at_once_are_all_kept", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    await ensureProjectIdentity(root, env);
    const home = await projectHome(root, env);
    const before = (await readProjectSettings(home)).agents.max_runs;
    // Each writer reads, waits a moment, and writes back what it read with one more.
    await Promise.all(
      Array.from({ length: 5 }, () =>
        updateProjectSettings(home, async (current) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return {
            ...current,
            agents: { ...current.agents, max_runs: current.agents.max_runs + 1 },
          };
        }),
      ),
    );
    expect((await readProjectSettings(home)).agents.max_runs).toBe(before + 5);
    expect(await exists(`${home.file}.lock`)).toBe(false);
  });

  test("review_a_live_lock_of_another_writer_refuses_with_state_locked_and_is_left", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    await ensureProjectIdentity(root, env);
    const home = await projectHome(root, env);
    const before = await settingsStamp(root, env);
    await writeFile(`${home.file}.lock`, "99999");
    expect(
      await codeOf(
        addProjectRepository(
          root,
          { name: "lib", clone_url: "https://example.com/lib.git", default_branch: "main" },
          env,
        ),
      ),
    ).toBe("STATE_LOCKED");
    expect(await settingsStamp(root, env)).toBe(before);
    // Not this writer's lock: it stays for its owner.
    expect(await exists(`${home.file}.lock`)).toBe(true);
  }, 15_000);

  test("review_a_stale_lock_is_taken_over", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    await ensureProjectIdentity(root, env);
    const home = await projectHome(root, env);
    await writeFile(`${home.file}.lock`, "99999");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${home.file}.lock`, old, old);
    const after = await addProjectRepository(
      root,
      { name: "lib", clone_url: "https://example.com/lib.git", default_branch: "main" },
      env,
    );
    expect(after.repositories.map((r) => r.name)).toEqual(["widgets", "lib"]);
    expect(await exists(`${home.file}.lock`)).toBe(false);
  });

  test("review_settings_are_private_and_never_written_through_a_linked_folder", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    const home = await projectHome(root, env);
    await writeProjectSettings(home, parseProjectSettings(undefined));
    expect((await stat(home.file)).mode & 0o777).toBe(0o600);
    expect((await stat(home.folder)).mode & 0o777).toBe(0o700);

    const elsewhere = join(top, "elsewhere");
    await mkdir(elsewhere);
    const linked = join(top, "linked");
    await symlink(elsewhere, linked);
    const forged = { root, folder: linked, file: join(linked, "settings.yaml") };
    expect(await codeOf(writeProjectSettings(forged, parseProjectSettings(undefined)))).toBe(
      "CONFIG_INVALID",
    );
    expect(await readdir(elsewhere)).toEqual([]);
  });

  test("review_unreadable_settings_name_the_file_and_limits_fall_back_with_the_reason", async () => {
    const root = await checkout("source");
    const env = envOf("state");
    expect(await settingsStamp(root, env)).toBe("none");
    const home = await projectHome(root, env);
    await mkdir(home.folder, { recursive: true });
    await writeFile(home.file, "version: [unclosed\n");
    let message = "";
    try {
      await readProjectSettings(home);
    } catch (error) {
      expect(error).toBeInstanceOf(KodelError);
      expect((error as KodelError).code).toBe("CONFIG_INVALID");
      message = (error as Error).message;
    }
    expect(message).toContain(home.file);
    const limits = await readAgentLimits(root, env);
    expect(limits.limits).toEqual(parseProjectSettings(undefined).agents);
    expect(limits.problem).toContain(home.file);
    // An identity is never made over settings that cannot be read.
    expect(await codeOf(ensureProjectIdentity(root, env))).toBe("CONFIG_INVALID");
    expect(await settingsStamp(root, env)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("review the archive of a project", () => {
  test("review_export_refuses_a_link_in_a_run_folder", async () => {
    const { root, env, runId } = await sourceProject();
    await writeFile(join(top, "outside.txt"), "not the project's\n");
    await symlink(join(top, "outside.txt"), join(root, ".kodel", "runs", runId, "notes.txt"));
    expect(await codeOf(exportProjectArchive({ root, env }))).toBe("ARCHIVE_INVALID");
  });

  test("review_import_refuses_a_taken_place_before_it_writes_anything", async () => {
    const { root, env, runId, uuid } = await sourceProject();
    const bytes = await exportProjectArchive({ root, env });

    // The same archive goes into a clean checkout, so each refusal below is the taken place's.
    const clean = await checkout("clean");
    const placed = await importProjectArchive(bytes, { root: clean, env: envOf("state-clean") });
    expect(placed.written).toBeGreaterThan(0);
    expect(await exists(join(clean, ".kodel", "runs", runId))).toBe(true);

    // A run folder is there already.
    const withRun = await checkout("with-run");
    const runEnv = envOf("state-run");
    await mkdir(join(withRun, ".kodel", "runs", runId), { recursive: true });
    expect(await codeOf(importProjectArchive(bytes, { root: withRun, env: runEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
    expect(await exists((await projectHome(withRun, runEnv)).file)).toBe(false);

    // The index of hook sessions is there already.
    const withIndex = await checkout("with-index");
    const indexEnv = envOf("state-index");
    await writeFile(join(withIndex, ".kodel", "sessions.jsonl"), "");
    expect(await codeOf(importProjectArchive(bytes, { root: withIndex, env: indexEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
    expect(await exists((await projectHome(withIndex, indexEnv)).file)).toBe(false);

    // A session of the same project is on this node already.
    const withSession = await checkout("with-session");
    const sessionEnv = envOf("state-session");
    const dir = sessionPlace({ base: join(top, "state-session"), root: withSession }).dir;
    await mkdir(join(dir, "a_0mx5ybxva_0009"), { recursive: true });
    await writeFile(
      join(dir, "a_0mx5ybxva_0009", "session.json"),
      JSON.stringify({ v: 2, project: uuid }),
    );
    expect(await codeOf(importProjectArchive(bytes, { root: withSession, env: sessionEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
    expect(await exists((await projectHome(withSession, sessionEnv)).file)).toBe(false);
    expect(await exists(join(withSession, ".kodel", "runs"))).toBe(false);
  });

  test("review_an_import_that_fails_half_way_leaves_nothing_behind", async () => {
    const { root, env } = await sourceProject();
    const bytes = await exportProjectArchive({ root, env });
    const target = await checkout("target");
    const targetEnv = envOf("state-b");
    // A file where the archive's session folder goes: the checks pass, the last writes fail.
    const dir = sessionPlace({ base: join(top, "state-b"), root: target }).dir;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, SESSION), "in the way\n");
    await expect(importProjectArchive(bytes, { root: target, env: targetEnv })).rejects.toThrow();
    expect(await exists((await projectHome(target, targetEnv)).file)).toBe(false);
    expect(await exists(join(target, ".kodel", "runs"))).toBe(false);
  });

  test("review_an_import_whose_write_fails_takes_away_what_it_wrote", async () => {
    if (process.getuid?.() === 0) return; // root writes into a folder of mode 0500 all the same
    const { root, env } = await sourceProject();
    const bytes = await exportProjectArchive({ root, env });
    const target = await checkout("target");
    const targetEnv = envOf("state-b");
    // The session folder is a folder, but one nobody may write in: the checks pass, the writes before it are made.
    const dir = sessionPlace({ base: join(top, "state-b"), root: target }).dir;
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o500);
    try {
      await expect(importProjectArchive(bytes, { root: target, env: targetEnv })).rejects.toThrow();
    } finally {
      await chmod(dir, 0o700);
    }
    expect(await exists((await projectHome(target, targetEnv)).file)).toBe(false);
    expect(await exists(join(target, ".kodel", "runs"))).toBe(false);
    expect(await readdir(dir)).toEqual([]);
    // Nothing is left that takes the place: once the folder can be written, the same archive goes in.
    const placed = await importProjectArchive(bytes, { root: target, env: targetEnv });
    expect(placed.written).toBeGreaterThan(0);
  });

  test("review_import_never_writes_through_a_link_in_the_checkout", async () => {
    const { root, env } = await sourceProject();
    const bytes = await exportProjectArchive({ root, env });
    const target = await checkout("target");
    const targetEnv = envOf("state-b");
    const outside = join(top, "outside");
    await mkdir(outside);
    await rm(join(target, ".kodel", "pipelines"), { recursive: true });
    await symlink(outside, join(target, ".kodel", "pipelines"));
    expect(await codeOf(importProjectArchive(bytes, { root: target, env: targetEnv }))).toBe(
      "ARCHIVE_INVALID",
    );
    expect(await readdir(outside)).toEqual([]);
  });

  test("review_the_archive_holds_the_pipelines_the_node_keeps", async () => {
    const { root, env } = await sourceProject();
    const home = await projectHome(root, env);
    const settings = await readProjectSettings(home);
    await writeProjectSettings(home, { ...settings, pipelines: { store: "home" } });
    await mkdir(join(home.folder, "pipelines"), { recursive: true });
    await writeFile(join(home.folder, "pipelines", "onnode.yaml"), PIPELINE);
    const archive = await collectProjectArchive({ root, env });
    expect(archive.sections.pipelines.some((e) => e.path.endsWith("onnode.yaml"))).toBe(true);
  });

  test("review_import_takes_a_project_whose_tasks_are_in_the_repository", async () => {
    const task = { ".kodel/tasks/WID-1.yaml": "key: WID-1\ntitle: Do it\n" };
    const root = await checkout("source", task);
    const env = envOf("state-a");
    const home = await projectHome(root, env);
    await ensureProjectIdentity(root, env);
    const settings = await readProjectSettings(home);
    await writeProjectSettings(home, {
      ...settings,
      tasks: { ...settings.tasks, store: "project" },
    });
    const bytes = await exportProjectArchive({ root, env });
    const { archive } = decodeProjectArchive(bytes, archiveSha256);
    expect(archive.sections.tasks).toEqual([]);
    const target = await checkout("target", task);
    const placed = await importProjectArchive(bytes, { root: target, env: envOf("state-b") });
    expect(placed.written).toBeGreaterThan(0);
  });
});
