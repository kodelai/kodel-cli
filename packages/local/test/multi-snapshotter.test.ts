// TASK-WS: the changes of a workspace of several repositories, with paths that start with the repository's folder.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MultiSnapshotter } from "../src/multi-snapshotter";
import { HARDENED_ENV, makeCloneWorkspace } from "../src/workspace-clones";

const RUN = "r_0000000ff_0001";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

async function world() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-multi-")));
  const state = join(top, "state");
  mkdirSync(state, { recursive: true });
  const repos = ["api", "web"].map((name) => {
    const dir = join(top, "src", name);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), `${name} one\n`);
    writeFileSync(join(dir, "keep.txt"), "same\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "one");
    return { name, url: `file://${dir}`, base_branch: "main" };
  });
  const record = await makeCloneWorkspace({
    stateBase: state,
    project: "shop-1",
    projectRoot: join(top, "shop"),
    path: join(top, "ws", RUN),
    repos,
    branch: `kodel/${RUN}`,
    owner: { kind: "run", runId: RUN },
    checkout: async (dir) => {
      execFileSync("git", ["checkout", "-q", "-f"], {
        cwd: dir,
        env: { ...process.env, ...HARDENED_ENV },
      });
    },
  });
  return { top, state, record, snap: new MultiSnapshotter(state, record) };
}

describe("TASK-WS the changes of a workspace of several repositories", () => {
  test("tws_multi_changes_name_each_path_with_its_repository", async () => {
    const w = await world();
    expect(await w.snap.isRepo()).toBe(true);
    const start = await w.snap.snapshot();
    expect(start).toMatch(/^[0-9a-f]{64}$/);
    // The same files give the same id.
    expect(await w.snap.snapshot()).toBe(start);
    writeFileSync(join(w.record.path, "api", "a.txt"), "api one\napi two\n");
    writeFileSync(join(w.record.path, "web", "new.txt"), "fresh\n");
    expect(await w.snap.changesSince(start)).toEqual({ "api/a.txt": 1, "web/new.txt": 1 });
    const end = await w.snap.snapshot();
    expect((await w.snap.numstat(start, end)).map((f) => f.path).sort()).toEqual([
      "api/a.txt",
      "web/new.txt",
    ]);
    // A commit in a clone changes nothing of what is compared: the files are.
    git(join(w.record.path, "api"), "add", ".");
    git(join(w.record.path, "api"), "commit", "-q", "-m", "work");
    expect(await w.snap.changesSince(end)).toEqual({});
  });

  test("tws_multi_patch_of_one_file_and_of_the_whole_workspace_carry_the_folder", async () => {
    const w = await world();
    const before = join(w.top, "before");
    cpSync(w.record.path, before, { recursive: true });
    const start = await w.snap.snapshot();
    writeFileSync(join(w.record.path, "api", "a.txt"), "api one\napi two\n");
    writeFileSync(join(w.record.path, "web", "new.txt"), "fresh\n");
    const end = await w.snap.snapshot();
    const one = await w.snap.patch(start, end, "api/a.txt");
    expect(one.text).toContain("diff --git a/api/a.txt b/api/a.txt");
    expect(one.text).toContain("+++ b/api/a.txt");
    expect(one.text).toContain("+api two");
    await expect(w.snap.patch(start, end, "nowhere/a.txt")).rejects.toThrow(/not a path/);
    await expect(w.snap.patch(start, end, "api/../web/new.txt")).rejects.toThrow();
    const whole = await w.snap.patchBetween(start, end, { maxBytes: 1 << 20 });
    const text = whole.patch.toString("utf8");
    expect(text).toContain("diff --git a/api/a.txt b/api/a.txt");
    expect(text).toContain("diff --git a/web/new.txt b/web/new.txt");
    expect(whole.cut).toBe(false);
    // The patch of the workspace applies to the workspace as it was, from its folder.
    const file = join(w.top, "work.patch");
    writeFileSync(file, whole.patch);
    execFileSync("git", ["apply", "--unsafe-paths", "--directory=", file], { cwd: before });
    expect(readFileSync(join(before, "api", "a.txt"), "utf8")).toBe("api one\napi two\n");
    expect(readFileSync(join(before, "web", "new.txt"), "utf8")).toBe("fresh\n");
    // An exclude glob is matched with the folder.
    const less = await w.snap.patchBetween(start, end, { maxBytes: 1 << 20, exclude: ["web/**"] });
    expect(less.patch.toString("utf8")).not.toContain("web/new.txt");
    expect(less.patch.toString("utf8")).toContain("api/a.txt");
  });

  test("tws_attack_a_snapshot_id_is_only_a_key_into_the_nodes_own_maps", async () => {
    const w = await world();
    const start = await w.snap.snapshot();
    // An id an agent could write into the run's files: another digest, a git tree id, an option.
    await expect(w.snap.numstat("a".repeat(64), start)).rejects.toThrow(
      /not a snapshot of this workspace/,
    );
    const tree = git(join(w.record.path, "api"), "write-tree");
    await expect(w.snap.numstat(tree, start)).rejects.toThrow(/not a snapshot of this workspace/);
    await expect(w.snap.numstat("--output=/tmp/x", start)).rejects.toThrow();
    // The maps lie with the node's records, not in the workspace.
    expect(
      readFileSync(join(w.state, "workspaces", `${w.record.id}.trees`, `${start}.json`), "utf8"),
    ).toContain('"api"');
  });
});
