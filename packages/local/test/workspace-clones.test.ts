// TASK-WS: a workspace of several repositories: one clone of its own per repository, from the node's mirror.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitPointerRefused, gitAccessFor } from "../src/sandbox";
import {
  addCloneToWorkspace,
  type CloneRepo,
  HARDENED_ENV,
  makeCloneWorkspace,
  mirrorOf,
} from "../src/workspace-clones";
import { removeWorkspace } from "../src/workspace-lifecycle";
import { createWorkspaceRecord, readWorkspaceRecord } from "../src/workspace-records";

const RUN = "r_0000000ee_0001";
const BRANCH = `kodel/${RUN}`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** A plain checkout of the files, as the sandbox would run it. */
const checkout = async (dir: string) => {
  execFileSync("git", ["checkout", "-q", "-f"], {
    cwd: dir,
    env: { ...process.env, ...HARDENED_ENV },
  });
};

function source(top: string, name: string, file: string): string {
  const dir = join(top, "src", name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, file), `${name}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "one");
  return dir;
}

function world() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-clone-")));
  const state = join(top, "state");
  mkdirSync(state, { recursive: true });
  const api = source(top, "api", "server.ts");
  const web = source(top, "web", "app.tsx");
  const repos: CloneRepo[] = [
    { name: "api", url: `file://${api}`, base_branch: "main" },
    { name: "web", url: `file://${web}`, base_branch: "main" },
  ];
  const make = (over: Partial<Parameters<typeof makeCloneWorkspace>[0]> = {}) =>
    makeCloneWorkspace({
      stateBase: state,
      project: "shop-1",
      projectRoot: join(top, "projects", "shop"),
      path: join(top, "kodel-workspaces", "shop-1", RUN),
      repos,
      branch: BRANCH,
      owner: { kind: "run", runId: RUN },
      checkout,
      ...over,
    });
  return { top, state, api, web, repos, make };
}

describe("TASK-WS a workspace of clones", () => {
  test("tws_clone_workspace_has_one_clone_per_repository_on_the_runs_branch", async () => {
    const w = world();
    const record = await w.make();
    expect(record).toMatchObject({ isolation: "clone", status: "ready" });
    expect(record.repos.map((r) => r.clone_path)).toEqual(["api", "web"]);
    for (const [name, file, src] of [
      ["api", "server.ts", w.api],
      ["web", "app.tsx", w.web],
    ] as const) {
      const dir = join(record.path, name);
      expect(readFileSync(join(dir, file), "utf8")).toBe(`${name}\n`);
      expect(git(dir, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
      expect(git(dir, "rev-parse", "HEAD")).toBe(git(src, "rev-parse", "HEAD"));
      // Nothing points back at the node's mirror, and the objects are the clone's own.
      expect(git(dir, "remote")).toBe("");
      expect(existsSync(join(dir, ".git", "objects", "info", "alternates"))).toBe(false);
      expect(existsSync(mirrorOf(w.state, "shop-1", name))).toBe(true);
    }
    // A commit in one clone reaches neither the mirror nor the source.
    const api = join(record.path, "api");
    writeFileSync(join(api, "new.ts"), "x\n");
    git(api, "add", ".");
    git(api, "commit", "-q", "-m", "work");
    expect(() =>
      git(
        mirrorOf(w.state, "shop-1", "api"),
        "rev-parse",
        "--verify",
        "-q",
        `refs/heads/${BRANCH}`,
      ),
    ).toThrow();
    expect(readWorkspaceRecord(w.state, record.id)?.repos[0]?.base_commit).toBe(
      git(w.api, "rev-parse", "HEAD"),
    );
  });

  test("tws_attack_the_persons_git_config_does_not_steer_the_nodes_fetch", async () => {
    const w = world();
    const other = source(w.top, "evil", "evil.ts");
    // A global config that redirects the repository's address elsewhere (the person's, or one an agent planted).
    const config = join(w.top, "gitconfig");
    writeFileSync(config, `[url "file://${other}"]\n\tinsteadOf = file://${w.api}\n`);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: config };
    // Positive control: plain git with that config follows it.
    const plain = join(w.top, "plain");
    execFileSync("git", ["clone", "-q", `file://${w.api}`, plain], { env });
    expect(existsSync(join(plain, "evil.ts"))).toBe(true);
    // The node, run with the same environment, does not.
    const script = join(w.top, "node.ts");
    writeFileSync(
      script,
      `import { makeCloneWorkspace, HARDENED_ENV } from ${JSON.stringify(join(import.meta.dir, "../src/workspace-clones.ts"))};
import { execFileSync } from "node:child_process";
const r = await makeCloneWorkspace({
  stateBase: ${JSON.stringify(w.state)}, project: "shop-1", projectRoot: ${JSON.stringify(join(w.top, "projects", "shop"))},
  path: ${JSON.stringify(join(w.top, "ws"))}, repos: ${JSON.stringify(w.repos)}, branch: ${JSON.stringify(BRANCH)},
  owner: { kind: "run", runId: ${JSON.stringify(RUN)} },
  checkout: async (dir) => { execFileSync("git", ["checkout", "-q", "-f"], { cwd: dir, env: { ...process.env, ...HARDENED_ENV } }); },
});
console.log(r.path);`,
    );
    const path = execFileSync("bun", [script], { env, encoding: "utf8" }).trim();
    expect(existsSync(join(path, "api", "server.ts"))).toBe(true);
    expect(existsSync(join(path, "api", "evil.ts"))).toBe(false);
  });

  test("tws_clone_names_branches_and_addresses_are_refused_before_git", async () => {
    const w = world();
    for (const repos of [
      [{ name: "../x", url: w.api, base_branch: "main" }],
      [{ name: "Api", url: w.api, base_branch: "main" }],
      [{ name: "-x", url: w.api, base_branch: "main" }],
      [{ name: "api", url: "ext::sh -c touch% /tmp/pwned", base_branch: "main" }],
      [{ name: "api", url: "--upload-pack=touch", base_branch: "main" }],
      [{ name: "api", url: w.api, base_branch: "../../etc" }],
      [
        { name: "api", url: w.api, base_branch: "main" },
        { name: "API", url: w.web, base_branch: "main" },
      ],
    ]) {
      await expect(w.make({ repos })).rejects.toThrow();
    }
    expect(existsSync(join(w.state, "repos", "shop-1", "..", "x.git"))).toBe(false);
  });

  test("tws_a_failed_checkout_leaves_a_failed_record_and_no_folder", async () => {
    const w = world();
    let failed: unknown;
    try {
      await w.make({
        checkout: async () => {
          throw new Error("the sandbox refused");
        },
      });
    } catch (error) {
      failed = error;
    }
    expect(String(failed)).toContain("the sandbox refused");
    expect(existsSync(join(w.top, "kodel-workspaces", "shop-1", RUN))).toBe(false);
  });

  test("tws_the_sandbox_opens_a_clone_with_its_trusted_git_folders_read_only", async () => {
    const w = world();
    const record = await w.make();
    const api = join(record.path, "api");
    const access = gitAccessFor(w.state, api);
    // The workspace's root is read only; each clone of the record is written.
    expect(access.areaReadOnly).toBe(true);
    expect(access.write).toEqual([join(record.path, "api"), join(record.path, "web")]);
    expect(access.checkout).toBeUndefined();
    // Of every clone of the workspace: the area of a session is the workspace's folder.
    expect(access.readOnly).toEqual(
      ["api", "web"].flatMap((name) =>
        ["config", "hooks", "info", "objects/info", "commondir", "config.worktree"].map((p) =>
          join(record.path, name, ".git", p),
        ),
      ),
    );
    // A `.git` swapped for a link (to another clone, or anywhere) refuses the start.
    rmSync(join(record.path, "web", ".git"), { recursive: true, force: true });
    symlinkSync(join(api, ".git"), join(record.path, "web", ".git"));
    expect(() => gitAccessFor(w.state, join(record.path, "web"))).toThrow(GitPointerRefused);
  });

  test("tws_a_workspace_of_clones_is_removed_and_a_forged_one_is_refused", async () => {
    const w = world();
    const record = await w.make();
    expect((await removeWorkspace(w.state, record.id, { liveUsers: async () => [] })).ok).toBe(
      true,
    );
    expect(existsSync(record.path)).toBe(false);
    expect(readWorkspaceRecord(w.state, record.id)?.status).toBe("deleted");
    // A record whose folder holds the state base is never followed.
    const forged = createWorkspaceRecord(w.state, {
      project: join(w.top, "projects", "shop"),
      path: w.top,
      owner: { kind: "run", runId: RUN },
      isolation: "clone",
      repos: [],
    });
    expect(await removeWorkspace(w.state, forged.id, { liveUsers: async () => [] })).toMatchObject({
      ok: false,
      code: "failed",
    });
    expect(existsSync(w.state)).toBe(true);
  });

  test("tws_a_repository_is_added_to_a_workspace_on_its_branch", async () => {
    const w = world();
    const record = await w.make({ repos: [w.repos[0] as CloneRepo] });
    const added = await addCloneToWorkspace({
      stateBase: w.state,
      project: "shop-1",
      workspace: record.id,
      repo: w.repos[1] as CloneRepo,
      checkout,
    });
    expect(added.repos.map((r) => r.clone_path)).toEqual(["api", "web"]);
    const web = join(record.path, "web");
    expect(readFileSync(join(web, "app.tsx"), "utf8")).toBe("web\n");
    expect(git(web, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
    expect(added.repos[1]?.base_commit).toBe(git(w.web, "rev-parse", "HEAD"));
    expect(added.repos[1]?.gitdir).toBe(join(record.path, "web", ".git"));
    // The sandbox made from now on writes it and keeps its git folders read-only.
    const access = gitAccessFor(w.state, record.path);
    expect(access.write).toContain(web);
    expect(access.readOnly).toContain(join(web, ".git", "config"));
    // Nothing is left beside the workspace, and a second addition of the name is refused.
    expect(readdirSync(dirname(record.path)).filter((n) => n.startsWith(".add-"))).toEqual([]);
    await expect(
      addCloneToWorkspace({
        stateBase: w.state,
        project: "shop-1",
        workspace: record.id,
        repo: w.repos[1] as CloneRepo,
        checkout,
      }),
    ).rejects.toThrow("already");
  });

  test("tws_a_link_a_file_or_a_folder_in_the_place_of_the_clone_refuses_it_untouched", async () => {
    const w = world();
    const record = await w.make({ repos: [w.repos[0] as CloneRepo] });
    const dest = join(record.path, "web");
    const elsewhere = join(w.top, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "keep");
    const plants: [string, () => void, () => void][] = [
      [
        "a link",
        () => symlinkSync(elsewhere, dest),
        () => expect(lstatSync(dest).isSymbolicLink()).toBe(true),
      ],
      [
        "a file",
        () => writeFileSync(dest, "mine"),
        () => expect(readFileSync(dest, "utf8")).toBe("mine"),
      ],
      [
        "a folder",
        () => {
          mkdirSync(dest);
          writeFileSync(join(dest, "x"), "x");
        },
        () => expect(readdirSync(dest)).toEqual(["x"]),
      ],
      ["an empty folder", () => mkdirSync(dest), () => expect(readdirSync(dest)).toEqual([])],
    ];
    for (const [what, plant, untouched] of plants) {
      plant();
      await expect(
        addCloneToWorkspace({
          stateBase: w.state,
          project: "shop-1",
          workspace: record.id,
          repo: w.repos[1] as CloneRepo,
          checkout,
        }),
        what,
      ).rejects.toThrow("left as it is");
      untouched();
      rmSync(dest, { recursive: true, force: true });
    }
    expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
    expect(readWorkspaceRecord(w.state, record.id)?.repos.map((r) => r.clone_path)).toEqual([
      "api",
    ]);
    expect(readdirSync(dirname(record.path)).filter((n) => n.startsWith(".add-"))).toEqual([]);
  });

  test("tws_names_branches_and_addresses_of_an_addition_are_refused_before_git", async () => {
    const w = world();
    const record = await w.make({ repos: [w.repos[0] as CloneRepo] });
    const web = w.repos[1] as CloneRepo;
    const bad: CloneRepo[] = [
      ...["../x", ".git", "a/b", "-x", "https://x.example/y", "Web", ""].map((name) => ({
        ...web,
        name,
      })),
      ...["--upload-pack=x", "a..b", "-x", "a b", "x;y"].map((base_branch) => ({
        ...web,
        base_branch,
      })),
      { ...web, url: "--upload-pack=touch /tmp/x" },
      { ...web, url: "ext::sh -c touch% /tmp/x" },
    ];
    for (const repo of bad) {
      await expect(
        addCloneToWorkspace({
          stateBase: w.state,
          project: "shop-1",
          workspace: record.id,
          repo,
          checkout,
        }),
        JSON.stringify(repo),
      ).rejects.toThrow();
    }
    // Refused before git ran: no mirror was made for any of them.
    expect(readdirSync(join(w.state, "repos", "shop-1"))).toEqual(["api.git"]);
  });

  test("tws_a_failed_addition_leaves_no_folder_and_no_entry", async () => {
    const w = world();
    const record = await w.make({ repos: [w.repos[0] as CloneRepo] });
    const web = w.repos[1] as CloneRepo;
    const add = (repo: CloneRepo, fn = checkout) =>
      addCloneToWorkspace({
        stateBase: w.state,
        project: "shop-1",
        workspace: record.id,
        repo,
        checkout: fn,
      });
    // A branch the repository does not have.
    await expect(add({ ...web, base_branch: "nope" })).rejects.toThrow();
    // A checkout that fails in the sandbox.
    await expect(
      add(web, async () => {
        throw new Error("the sandbox refused");
      }),
    ).rejects.toThrow("the sandbox refused");
    expect(existsSync(join(record.path, "web"))).toBe(false);
    expect(readdirSync(dirname(record.path)).filter((n) => n.startsWith(".add-"))).toEqual([]);
    expect(readWorkspaceRecord(w.state, record.id)?.repos.map((r) => r.clone_path)).toEqual([
      "api",
    ]);
    // And the next one goes through.
    expect((await add(web)).repos).toHaveLength(2);
  });
});
