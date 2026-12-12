import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProject, readProjectIdentity, readRegistry } from "@kodel-ai/local";
import {
  type AdminFs,
  type AdminOptions,
  agentsAtWorkOf,
  cloneFailure,
  cloneFolderName,
  createNodeAdmin,
  envCredentialHelper,
  type GitRun,
  gitEnvironment,
  gitRunner,
  repositoryUrlProblem,
} from "../src/node/project-admin";

let tmp: string;
let home: string;
let base: string;
let work: string;

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-admin-")));
  home = join(tmp, "home");
  base = join(tmp, "state");
  work = join(tmp, "work");
  await mkdir(home);
  await mkdir(base);
  await mkdir(work);
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const gitEnv = gitEnvironment(process.env);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: "pipe" });
const commit = (cwd: string) =>
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x");

const PIPELINE =
  "name: one\nnodes:\n  - slug: write\n    kind: agent\n    prompt: write it\nedges: []\n";

const admin = (extra: Partial<AdminOptions> = {}) =>
  createNodeAdmin({
    base,
    home,
    environment: {},
    ...extra,
  });

/** Every path under `dir` with its kind and size: two equal snapshots mean nothing was written. */
async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string, rel: string) => {
    let names: string[];
    try {
      names = (await readdir(at)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const info = await lstat(join(at, name));
      out.push(`${rel}${name}${info.isDirectory() ? "/" : `:${info.size}`}`);
      if (info.isDirectory() && !info.isSymbolicLink())
        await walk(join(at, name), `${rel}${name}/`);
    }
  };
  await walk(dir, "");
  return out;
}

const registryText = () => readFile(join(base, "projects.yaml"), "utf8").catch(() => "");

async function project(name: string, config = "version: 1\n"): Promise<string> {
  const root = join(work, name);
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), config);
  return root;
}

describe("check", () => {
  test("onboard_check_reports_git_kodel_pipelines_and_what_add_will_do", async () => {
    const a = admin();
    const configured = await project("configured", "version: 1\n");
    git(configured, "init", "-q");
    await mkdir(join(configured, ".kodel", "pipelines"));
    await writeFile(join(configured, ".kodel", "pipelines", "one.yaml"), PIPELINE);
    await writeFile(
      join(configured, ".kodel", "pipelines", "two.yml"),
      PIPELINE.replace("name: one", "name: two"),
    );
    await writeFile(join(configured, ".kodel", "pipelines", "broken.yaml"), "name: [\n");
    expect(await a.check(configured)).toEqual({
      ok: true,
      check: {
        path: configured,
        root: configured,
        git: true,
        kodel: true,
        pipelines: ["one", "two"],
        init: { git: false, kodel: false },
      },
    });

    const empty = join(work, "new-app");
    await mkdir(empty);
    expect(await a.check(empty)).toEqual({
      ok: true,
      check: {
        path: empty,
        root: empty,
        git: false,
        kodel: false,
        pipelines: [],
        init: { git: true, kodel: true },
      },
    });

    const bare = join(work, "repo");
    await mkdir(bare);
    git(bare, "init", "-q");
    expect((await a.check(bare)).ok && (await a.check(bare))).toMatchObject({
      check: { git: true, kodel: false, init: { git: false, kodel: true } },
    });

    const inner = join(bare, "packages", "app");
    await mkdir(inner, { recursive: true });
    const answer = await a.check(inner);
    expect(answer).toMatchObject({
      ok: true,
      check: { root: inner, git: true, repo_root: bare, init: { git: false, kodel: true } },
    });
  });

  test("onboard_check_changes_nothing", async () => {
    const a = admin();
    const empty = join(work, "empty");
    await mkdir(empty);
    await project("kept");
    const before = await tree(tmp);
    for (const path of [empty, join(work, "kept"), join(work, "nope"), "relative"]) {
      await a.check(path);
    }
    expect(await tree(tmp)).toEqual(before);
    expect(await registryText()).toBe("");
  });

  test("onboard_check_refuses_a_path_that_is_not_a_usable_folder", async () => {
    const a = admin();
    const file = join(work, "file.txt");
    await writeFile(file, "x");
    const linkData = join(work, "link-data");
    await mkdir(linkData);
    await symlink(join(work, "elsewhere"), join(linkData, ".kodel"));
    const fileData = join(work, "file-data");
    await mkdir(fileData);
    await writeFile(join(fileData, ".kodel"), "x");
    const linkConfig = join(work, "link-config");
    await mkdir(join(linkConfig, ".kodel"), { recursive: true });
    await writeFile(join(work, "real.yaml"), "version: 1\n");
    await symlink(join(work, "real.yaml"), join(linkConfig, ".kodel", "config.yaml"));
    const dangling = join(work, "dangling");
    await mkdir(join(dangling, ".kodel"), { recursive: true });
    await symlink(join(work, "missing.yaml"), join(dangling, ".kodel", "config.yaml"));
    const repo = join(work, "repo");
    await mkdir(repo);
    git(repo, "init", "-q");
    await mkdir(join(base, "inside"));

    const cases: [string, RegExp][] = [
      ["relative/path", /not absolute/],
      // `~` is the node's home folder: `~/code` is read as such, `~other` is not.
      ["~other/code", /starts with ~ and a name/],
      ["~/code", /no folder/],
      ["~", /home folder/],
      ["~/.kodel", /keeps its own state/],
      [join(work, "nope"), /no folder/],
      [file, /a file, not a folder/],
      [`${work}/a\u0007b`, /control character/],
      [`/${"a".repeat(5000)}`, /longer than 4096/],
      ["/", /root of the file system/],
      [home, /home folder/],
      [base, /keeps its own state/],
      [join(base, "inside"), /keeps its own state/],
      [join(home, ".kodel"), /keeps its own state/],
      [join(repo, ".git"), /inside the \.git folder/],
      [linkData, /\.kodel in this folder is not a folder/],
      [fileData, /\.kodel in this folder is not a folder/],
      [linkConfig, /config\.yaml in this folder is not a file/],
      [dangling, /config\.yaml in this folder is not a file/],
    ];
    await mkdir(join(home, ".kodel"));
    for (const [path, problem] of cases) {
      const answer = await a.check(path);
      if (!answer.ok) throw new Error(`refused ${path}`);
      expect({ path, problem: answer.check.problem }).toEqual({
        path,
        problem: expect.stringMatching(problem),
      });
      expect(answer.check.root).toBeUndefined();
      expect(answer.check.init).toBeUndefined();
    }

    // `..` and a trailing slash are brought to the folder.
    const plain = join(work, "plain");
    await mkdir(plain);
    for (const spelled of [`${plain}/`, `${plain}/../plain`]) {
      expect(await a.check(spelled)).toMatchObject({ check: { path: plain, root: plain } });
    }

    for (const [path, problem] of [
      ["\\\\srv\\x", /network path/],
      ["//srv/x", /network path/],
      ["C:", /not absolute/],
      ["C:folder", /not absolute/],
    ] as const) {
      const answer = await admin({ platform: "win32" }).check(path);
      expect(answer.ok && answer.check.problem).toMatch(problem);
    }

    const denied = (code: string) => {
      const error = Object.assign(new Error(code), { code });
      return { readdir: async () => Promise.reject(error) } satisfies Partial<AdminFs>;
    };
    const darwin = await admin({ platform: "darwin", fs: denied("EPERM") }).check(plain);
    expect(darwin.ok && darwin.check.problem).toMatch(/macOS does not let the node read/);
    const locked = await admin({ platform: "linux", fs: denied("EACCES") }).check(plain);
    expect(locked.ok && locked.check.problem).toMatch(/may not read this folder/);
    expect(await a.check(undefined as unknown as string)).toMatchObject({
      ok: false,
      status: 400,
      code: "bad_request",
    });
  });

  test("onboard_check_finds_the_root_the_command_finds_and_the_folder_when_none", async () => {
    const a = admin();
    // A marker above, in a repository and outside git.
    const mono = await project("mono");
    git(mono, "init", "-q");
    await mkdir(join(mono, "src"));
    const above = await a.check(join(mono, "src"));
    expect(above).toMatchObject({
      ok: true,
      check: { root: mono, problem: expect.stringContaining(mono) },
    });
    expect(above.ok && above.check.init).toBeUndefined();
    const loose = await project("loose");
    await mkdir(join(loose, "deep", "er"), { recursive: true });
    expect(await a.check(join(loose, "deep", "er"))).toMatchObject({
      check: { root: loose, problem: expect.stringMatching(/project root/) },
    });

    // A monorepo with its project in a subfolder.
    const repo = join(work, "repo");
    await mkdir(join(repo, "packages", "web", ".kodel"), { recursive: true });
    await writeFile(join(repo, "packages", "web", ".kodel", "config.yaml"), "version: 1\n");
    git(repo, "init", "-q");
    commit(repo);
    const web = join(repo, "packages", "web");
    expect(await a.check(web)).toMatchObject({
      check: { root: web, kodel: true, repo_root: repo, init: { git: false, kodel: false } },
    });

    // A linked worktree is its main checkout.
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "config");
    const linked = join(work, "linked");
    git(repo, "worktree", "add", "-q", linked);
    expect(await a.check(join(linked, "packages", "web"))).toMatchObject({
      check: { root: web, kodel: true },
    });

    // A subfolder of a repository with no marker is the root itself.
    const plain = join(repo, "docs");
    await mkdir(plain);
    expect(await a.check(plain)).toMatchObject({
      check: { root: plain, git: true, kodel: false, repo_root: repo, init: { git: false } },
    });

    // Registered.
    await addProject(base, { root: web, id: "web" });
    expect(await a.check(web)).toMatchObject({
      check: { registered: "web", init: { git: false, kodel: false } },
    });
  });
});

describe("add", () => {
  test("onboard_add_takes_only_the_project_root", async () => {
    const root = await project("app");
    await mkdir(join(root, "src"));
    const before = await tree(tmp);
    const answer = await admin().add({ path: join(root, "src") });
    expect(answer).toMatchObject({ ok: false, status: 422, code: "not_project_root" });
    expect(!answer.ok && answer.message).toContain(root);
    expect(await tree(tmp)).toEqual(before);
  });

  test("onboard_add_prepares_an_empty_folder_and_registers_it", async () => {
    const empty = join(work, "new-app");
    await mkdir(empty);
    const answer = await admin().add({ path: empty });
    expect(answer).toEqual({
      ok: true,
      project: {
        id: "new-app",
        uuid: expect.any(String),
        state: "off",
        reason: "the node has not looked at it yet",
      },
      init: { git: true, kodel: true },
    });
    expect((await lstat(join(empty, ".git"))).isDirectory()).toBe(true);
    // The config is the node's: nothing but the repository is written in the folder.
    expect(await readdir(empty)).toEqual([".git"]);
    expect(await readFile(join(base, "projects", "new-app", "config.yaml"), "utf8")).toBe(
      "version: 1\n",
    );
    expect(() => git(empty, "rev-parse", "HEAD")).toThrow();
    expect((await readRegistry(base)).projects).toEqual([
      { id: "new-app", uuid: expect.any(String), path: empty },
    ]);
  });

  test("node_config_add_takes_in_the_checkouts_config_without_the_place_keys", async () => {
    const configured = await project(
      "kept-app",
      "version: 1\nstorage: home\nproject_id: kept-0001\n# mine\n",
    );
    git(configured, "init", "-q");
    const before = await tree(configured);
    expect(
      await createNodeAdmin({ base, home, environment: {} }).add({ path: configured }),
    ).toMatchObject({
      ok: true,
      init: { git: false, kodel: false },
    });
    expect(await tree(configured)).toEqual(before);
    expect(await readFile(join(base, "projects", "kept-app", "config.yaml"), "utf8")).toBe(
      "version: 1\n# mine\n",
    );
  });

  test("onboard_add_writes_only_what_is_missing", async () => {
    let inits = 0;
    const counting: GitRun = async (args, cwd, timeoutMs) => {
      if (args[0] === "init") inits += 1;
      return realRun(args, cwd, timeoutMs);
    };
    const realRun = gitOf();
    const repo = join(work, "repo");
    await mkdir(repo);
    git(repo, "init", "-q");
    expect(await admin({ git: counting }).add({ path: repo })).toMatchObject({
      ok: true,
      init: { git: false, kodel: true },
    });
    expect(inits).toBe(0);

    const configured = await project("configured", "version: 1\n# mine\n");
    git(configured, "init", "-q");
    const before = await tree(configured);
    expect(await admin({ git: counting }).add({ path: configured })).toMatchObject({
      ok: true,
      init: { git: false, kodel: false },
    });
    expect(await tree(configured)).toEqual(before);
    expect(await readFile(join(configured, ".kodel", "config.yaml"), "utf8")).toBe(
      "version: 1\n# mine\n",
    );

    // A config that appears between the check and the write is kept.
    const racing = join(work, "racing");
    await mkdir(racing);
    git(racing, "init", "-q");
    const answer = await admin({
      afterChecks: async (root) => {
        await mkdir(join(root, ".kodel"));
        await writeFile(join(root, ".kodel", "config.yaml"), "version: 1\n# theirs\n");
      },
    }).add({ path: racing });
    expect(answer).toMatchObject({ ok: true, init: { git: false, kodel: false } });
    expect(await readFile(join(racing, ".kodel", "config.yaml"), "utf8")).toBe(
      "version: 1\n# theirs\n",
    );
  });

  test("onboard_add_refuses_before_it_writes_anything", async () => {
    const taken = await project("taken");
    git(taken, "init", "-q");
    await addProject(base, { root: taken, id: "taken" });
    const fresh = join(work, "fresh");
    await mkdir(fresh);
    const nested = await project("nested");
    await mkdir(join(nested, "inner"));

    const missingGit: GitRun = async () => ({ kind: "missing" });
    const hungGit: GitRun = async () => ({ kind: "timeout" });
    const cases: [
      string,
      Parameters<ReturnType<typeof admin>["add"]>[0],
      number,
      string,
      Partial<AdminOptions>?,
    ][] = [
      ["path", { path: join(work, "nope") }, 422, "path_not_usable"],
      ["no path", {} as { path: string }, 400, "bad_request"],
      [
        "a key the API does not take",
        { path: fresh, serve: true } as unknown as { path: string },
        400,
        "bad_request",
      ],
      ["registered", { path: taken }, 409, "already_registered"],
      ["taken id", { path: fresh, id: "taken" }, 409, "id_taken"],
      ["bad id", { path: fresh, id: "Bad_Id" }, 422, "bad_id"],
      ["not the root", { path: join(nested, "inner") }, 422, "not_project_root"],
      ["git missing", { path: fresh }, 422, "git_missing", { git: missingGit }],
      ["git hangs", { path: fresh }, 422, "git_unusable", { git: hungGit }],
    ];
    for (const [name, input, status, code, extra] of cases) {
      const before = await tree(work);
      const registry = await registryText();
      const answer = await admin(extra).add(input);
      expect({ name, answer }).toMatchObject({ name, answer: { ok: false, status, code } });
      expect({ name, tree: await tree(work) }).toEqual({ name, tree: before });
      expect(await registryText()).toBe(registry);
    }
  });

  test("onboard_add_maps_every_registry_refusal_to_its_status", async () => {
    // The refusals the registry itself throws (a race past the admin's own checks) keep their codes.
    const root = join(work, "late");
    await mkdir(root);
    git(root, "init", "-q");
    const late = admin({
      afterChecks: async () => {
        await addProject(base, { root, id: "first" });
      },
    });
    expect(await late.add({ path: root, id: "second" })).toMatchObject({
      ok: false,
      status: 409,
      code: "already_registered",
    });
    const other = join(work, "other");
    await mkdir(other);
    git(other, "init", "-q");
    const idRace = admin({
      afterChecks: async () => {
        const third = join(work, "third");
        await mkdir(third);
        await addProject(base, { root: third, id: "other" });
      },
    });
    expect(await idRace.add({ path: other })).toMatchObject({ status: 409, code: "id_taken" });
  });

  test("onboard_add_takes_a_valid_custom_id", async () => {
    const one = join(work, "one");
    await mkdir(one);
    expect(await admin().add({ path: one, id: "my-app" })).toMatchObject({
      ok: true,
      project: { id: "my-app" },
    });
    const two = join(work, "Two Words");
    await mkdir(two);
    expect(await admin().add({ path: two })).toMatchObject({
      ok: true,
      project: { id: "two-words" },
    });
    const three = join(work, "three");
    await mkdir(three);
    expect(await admin().add({ path: three, id: "-bad" })).toMatchObject({
      status: 422,
      code: "bad_id",
    });
    expect(await admin().add({ path: three, id: "my-app" })).toMatchObject({
      status: 409,
      code: "id_taken",
    });
    const odd = join(work, "___");
    await mkdir(odd);
    const answer = await admin().add({ path: odd });
    expect(answer).toMatchObject({ status: 422, code: "bad_id" });
    expect(!answer.ok && answer.message).toContain("give one with id");
    expect(await admin().add({ path: three })).toMatchObject({
      ok: true,
      project: { id: "three" },
    });
  });

  test("onboard_two_adds_of_one_folder_make_one_project", async () => {
    const folder = join(work, "shared");
    await mkdir(folder);
    const spelled = join(work, "link-to-shared");
    await symlink(folder, spelled);
    let arrived = 0;
    let release: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = async () => {
      arrived += 1;
      if (arrived === 2) release();
      await both;
    };
    const [a, b] = await Promise.all([
      admin({ afterChecks: hold }).add({ path: folder }),
      admin({ afterChecks: hold }).add({ path: `${spelled}/` }),
    ]);
    const codes = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(codes).toEqual(["already_registered", "ok"]);
    expect((await readRegistry(base)).projects).toHaveLength(1);
    expect(await readdir(join(base, "projects", "shared"))).toContain("config.yaml");
  });

  test("onboard_add_that_cannot_prepare_registers_nothing_and_a_retry_finishes", async () => {
    const folder = join(work, "app");
    await mkdir(folder);
    const real = gitOf();
    const failing: GitRun = async (args, cwd, timeoutMs) =>
      args[0] === "init"
        ? { kind: "exit", code: 1, stdout: "", stderr: "boom" }
        : real(args, cwd, timeoutMs);
    expect(await admin({ git: failing }).add({ path: folder })).toMatchObject({
      ok: false,
      status: 422,
      code: "init_failed",
    });
    const timing: GitRun = async (args, cwd, timeoutMs) =>
      args[0] === "init" ? { kind: "timeout" } : real(args, cwd, timeoutMs);
    expect(await admin({ git: timing }).add({ path: folder })).toMatchObject({
      code: "init_failed",
    });
    expect(await tree(folder)).toEqual([]);
    expect(await registryText()).toBe("");

    // Prepared, but the registry is locked: busy; a retry registers what was written, unchanged.
    await writeFile(join(base, "projects.yaml.lock"), "1");
    const busy = await admin().add({ path: folder });
    expect(busy).toMatchObject({ ok: false, status: 503, code: "registry_busy" });
    const config = join(base, "projects", "app", "config.yaml");
    const written = await readFile(config, "utf8");
    await rm(join(base, "projects.yaml.lock"));
    expect(await admin().add({ path: folder })).toMatchObject({
      ok: true,
      init: { git: false, kodel: false },
    });
    expect(await readFile(config, "utf8")).toBe(written);
  }, 15_000);

  test("onboard_add_never_writes_through_a_link_and_never_replaces_a_config", async () => {
    const folder = join(work, "dangling");
    await mkdir(join(folder, ".kodel"), { recursive: true });
    const outside = join(tmp, "outside.yaml");
    await symlink(outside, join(folder, ".kodel", "config.yaml"));
    expect(await admin().add({ path: folder })).toMatchObject({
      status: 422,
      code: "path_not_usable",
    });
    await expect(stat(outside)).rejects.toThrow();
    expect(await registryText()).toBe("");

    // A config already in the project's folder on the node is never replaced.
    const second = join(work, "second");
    await mkdir(second);
    git(second, "init", "-q");
    await mkdir(join(base, "projects", "second"), { recursive: true });
    await writeFile(join(base, "projects", "second", "config.yaml"), "version: 1\n# theirs\n");
    expect(await admin().add({ path: second })).toMatchObject({
      ok: true,
      init: { git: false, kodel: false },
    });
    expect(await readFile(join(base, "projects", "second", "config.yaml"), "utf8")).toBe(
      "version: 1\n# theirs\n",
    );
  });

  test("onboard_git_is_a_repository_not_one_or_unusable", async () => {
    const folder = join(work, "folder");
    await mkdir(folder);
    const refusals: [string, GitRun, string][] = [
      ["missing", async () => ({ kind: "missing" }), "git_missing"],
      ["hangs", async () => ({ kind: "timeout" }), "git_unusable"],
      ["cannot run", async () => ({ kind: "error", message: "x" }), "git_unusable"],
      ["stub", async () => ({ kind: "exit", code: 0, stdout: "", stderr: "" }), "git_unusable"],
      [
        "another owner",
        async () => ({
          kind: "exit",
          code: 128,
          stdout: "",
          stderr: "fatal: detected dubious ownership in repository at '/x'\n",
        }),
        "git_unusable",
      ],
      [
        "other failure",
        async () => ({ kind: "exit", code: 1, stdout: "", stderr: "error: something" }),
        "git_unusable",
      ],
    ];
    for (const [name, run, code] of refusals) {
      let inits = 0;
      const spy: GitRun = async (args, cwd, timeoutMs) => {
        if (args[0] === "init") inits += 1;
        return run(args, cwd, timeoutMs);
      };
      const answer = await admin({ git: spy }).add({ path: folder });
      expect({ name, answer, inits }).toMatchObject({
        name,
        answer: { ok: false, code },
        inits: 0,
      });
      const check = await admin({ git: spy }).check(folder);
      expect(check.ok && check.check.problem).toBeTruthy();
    }
    expect(await tree(folder)).toEqual([]);

    // A bare repository: no working tree, refused.
    const bare = join(work, "bare.git");
    await mkdir(bare);
    git(bare, "init", "-q", "--bare");
    expect(await admin().add({ path: bare })).toMatchObject({ code: "git_unusable" });

    // Not a repository by git's own answer: `git init` in the folder itself, whatever GIT_DIR says.
    const elsewhere = join(tmp, "elsewhere");
    const answer = await admin({
      environment: { ...process.env, GIT_DIR: elsewhere, GIT_WORK_TREE: tmp },
    }).add({ path: folder });
    expect(answer).toMatchObject({ ok: true, init: { git: true } });
    expect((await lstat(join(folder, ".git"))).isDirectory()).toBe(true);
    await expect(stat(elsewhere)).rejects.toThrow();
  });
});

/** The real git runner of the module, for spies around it. */
const gitOf = (): GitRun => gitRunner(process.env);

describe("remove", () => {
  test("onboard_remove_works_by_the_registry_and_leaves_files", async () => {
    const root = await project("app");
    git(root, "init", "-q");
    await addProject(base, { root, id: "app" });
    const before = await tree(root);
    expect(await admin().has("app")).toEqual({ ok: true, known: true });
    expect(await admin().remove("app")).toEqual({ ok: true });
    expect(await tree(root)).toEqual(before);
    expect((await readRegistry(base)).projects).toEqual([]);
    expect(await admin().has("app")).toEqual({ ok: true, known: false });
    expect(await admin().remove("app")).toMatchObject({
      ok: false,
      status: 404,
      code: "unknown_project",
    });
    // A project whose folder is gone (`missing` on the node) is removed all the same.
    const gone = await project("gone");
    await addProject(base, { root: gone, id: "gone" });
    await rm(gone, { recursive: true });
    expect(await admin().remove("gone")).toEqual({ ok: true });
    const unknown = await admin().remove("some <id>");
    expect(!unknown.ok && unknown.message).not.toContain("<id>");
  });

  test("onboard_registry_that_cannot_be_read_is_refused_with_503", async () => {
    await writeFile(join(base, "projects.yaml"), "version: [\n");
    const a = admin();
    expect(await a.has("x")).toMatchObject({ status: 503, code: "registry_unreadable" });
    expect(await a.remove("x")).toMatchObject({ status: 503, code: "registry_unreadable" });
    expect(await a.settings("x")).toMatchObject({ code: "registry_unreadable" });
    expect(await a.setSettings("x", { tasks: { store: "project" } })).toMatchObject({
      code: "registry_unreadable",
    });
    const empty = join(work, "e");
    await mkdir(empty);
    expect(await a.add({ path: empty })).toMatchObject({ code: "registry_unreadable" });
    const answer = await a.check(empty);
    expect(!answer.ok && answer.message).not.toContain(base);
  });
});

describe("remove with the files", () => {
  const none = async () => ({ names: [], unreadable: 0 });
  const exists = (path: string) =>
    lstat(path).then(
      () => true,
      () => false,
    );
  /** A registry written by hand: paths `addProject` would not take (the root, the home folder, a link). */
  const registryOf = async (entries: [string, string][], at = base) => {
    const lines = entries.map(
      ([id, path], i) =>
        `  - id: ${id}\n    uuid: 00000000-0000-7000-8000-${String(i + 1).padStart(12, "0")}\n    path: ${path}\n`,
    );
    await mkdir(at, { recursive: true });
    await writeFile(join(at, "projects.yaml"), `version: 3\nprojects:\n${lines.join("")}`);
  };
  const checkout = async (name: string) => {
    const root = join(work, name);
    await mkdir(root, { recursive: true });
    git(root, "init", "-q");
    return root;
  };

  test("rmfiles_deletes_the_folder_and_the_worktrees_of_its_runs_outside_it", async () => {
    const root = await project("app");
    git(root, "init", "-q");
    commit(root);
    const outside = join(tmp, "worktrees");
    git(root, "worktree", "add", "-q", "-b", "kodel/r_1", join(outside, "r_1"));
    git(root, "worktree", "add", "-q", "-b", "kodel/kx-w1", join(outside, "kx-w1"));
    git(root, "worktree", "add", "-q", "-b", "kodel/r_2", join(root, ".kodel", "worktrees", "r_2"));
    // The person's own worktree, and one on a kodel branch in a folder of another name: not the node's to delete.
    git(root, "worktree", "add", "-q", "-b", "feature", join(outside, "feature"));
    git(root, "worktree", "add", "-q", "-b", "kodel/r_3", join(outside, "mine"));
    await addProject(base, { root, id: "app" });
    const a = admin({ agentsAtWork: none });
    const planned = await a.planDelete("app");
    expect(planned).toEqual({
      ok: true,
      plan: { id: "app", root, worktrees: [join(outside, "kx-w1"), join(outside, "r_1")] },
    });
    // A plan deletes nothing, and leaves the project registered.
    expect(await exists(join(outside, "r_1"))).toBe(true);
    expect(await a.has("app")).toEqual({ ok: true, known: true });
    if (!planned.ok) return;
    expect(await a.remove("app")).toEqual({ ok: true });
    expect(await a.deleteFiles(planned.plan)).toEqual({
      ok: true,
      deleted: [join(outside, "kx-w1"), join(outside, "r_1"), root],
    });
    expect(await exists(root)).toBe(false);
    expect(await exists(join(outside, "r_1"))).toBe(false);
    expect(await exists(join(outside, "kx-w1"))).toBe(false);
    expect(await exists(join(outside, "feature"))).toBe(true);
    expect(await exists(join(outside, "mine"))).toBe(true);
    // The node's own state, the settings of the project with it, stays.
    expect(await exists(join(base, "projects.yaml"))).toBe(true);
  });

  test("rmfiles_a_linked_worktree_project_deletes_only_its_own_folder", async () => {
    const main = await project("main");
    git(main, "init", "-q");
    commit(main);
    const linked = join(work, "linked");
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    git(main, "worktree", "add", "-q", "-b", "kodel/r_9", join(tmp, "r_9"));
    await registryOf([["linked", linked]]);
    const planned = await admin({ agentsAtWork: none }).planDelete("linked");
    expect(planned).toEqual({ ok: true, plan: { id: "linked", root: linked, worktrees: [] } });
  });

  test("rmfiles_each_guard_refuses_and_deletes_nothing", async () => {
    await mkdir(join(home, ".git"));
    await checkout("real");
    await symlink(join(work, "real"), join(work, "link"));
    await mkdir(join(work, "nogit"));
    await checkout("outer");
    await checkout("outer/inner");
    await checkout("../state/inside");
    await registryOf([
      ["root", "/"],
      ["home", home],
      ["above", tmp],
      ["state", join(base, "inside")],
      ["link", join(work, "link")],
      ["nogit", join(work, "nogit")],
      ["outer", join(work, "outer")],
      ["inner", join(work, "outer", "inner")],
      ["missing", join(work, "missing")],
      ["under-link", join(work, "link", ".git")],
    ]);
    const before = await tree(tmp);
    const registry = await registryText();
    const a = admin({ agentsAtWork: none });
    const refusals: Record<string, [number, string]> = {
      root: [422, "path_protected"],
      home: [422, "path_protected"],
      above: [422, "path_protected"],
      state: [422, "path_in_state_base"],
      link: [422, "path_is_symlink"],
      nogit: [422, "not_a_checkout"],
      outer: [409, "holds_project"],
      inner: [409, "holds_project"],
      missing: [409, "folder_missing"],
      "under-link": [422, "path_is_symlink"],
    };
    for (const [id, [status, code]] of Object.entries(refusals)) {
      const answer = await a.planDelete(id);
      expect([id, answer.ok ? "ok" : `${answer.status} ${answer.code}`]).toEqual([
        id,
        `${status} ${code}`,
      ]);
    }
    expect(await a.planDelete("nope")).toMatchObject({ status: 404, code: "unknown_project" });
    // The same guards hold at the delete itself, for a plan that no longer holds.
    expect(await a.deleteFiles({ id: "gone", root: home, worktrees: [] })).toMatchObject({
      ok: false,
      code: "path_protected",
    });
    expect(await tree(tmp)).toEqual(before);
    expect(await registryText()).toBe(registry);
  });

  test("rmfiles_a_folder_that_holds_the_state_base_is_never_deleted", async () => {
    const root = await checkout("holds");
    const inner = join(root, "node-state");
    await registryOf([["holds", root]], inner);
    const answer = await admin({ base: inner, agentsAtWork: none }).planDelete("holds");
    expect(answer).toMatchObject({ ok: false, status: 422, code: "path_in_state_base" });
  });

  test("rmfiles_refuses_while_an_agent_of_the_project_is_at_work", async () => {
    const root = await checkout("busy");
    await registryOf([["busy", root]]);
    const at = (found: { names: string[]; unreadable: number }) => async (given: string) => {
      expect(given).toBe(root);
      return found;
    };
    const busy = admin({ agentsAtWork: at({ names: ["kw-r_1", "kx-w2"], unreadable: 0 }) });
    const answer = await busy.planDelete("busy");
    expect(answer).toMatchObject({ ok: false, status: 409, code: "agents_at_work" });
    expect(!answer.ok && answer.message).toContain("kw-r_1, kx-w2");
    // An agent that started between the plan and the delete stops the delete too.
    expect(await busy.remove("busy")).toEqual({ ok: true });
    expect(await busy.deleteFiles({ id: "busy", root, worktrees: [] })).toMatchObject({
      code: "agents_at_work",
    });
    // When the node cannot tell, it deletes nothing: no port, a port that fails, a record it cannot read.
    for (const a of [
      admin(),
      admin({ agentsAtWork: () => Promise.reject(new Error("no")) }),
      admin({ agentsAtWork: at({ names: [], unreadable: 1 }) }),
    ]) {
      expect(await a.deleteFiles({ id: "busy", root, worktrees: [] })).toMatchObject({
        status: 409,
        code: "agents_unknown",
      });
    }
    expect(await exists(join(root, ".git"))).toBe(true);
  });

  test("rmfiles_agents_at_work_are_the_records_that_have_not_ended", () => {
    const entry = (
      id: string,
      state: "running" | "starting" | "exited" | "killed",
      extra: Record<string, unknown> = {},
    ) => ({ id, name: `k-${id}`, status: { state, ...extra }, ...extra });
    expect(
      agentsAtWorkOf([
        entry("a", "running"),
        entry("b", "starting"),
        entry("c", "exited"),
        { ...entry("d", "exited"), status: { state: "exited", childAlive: true } },
        { ...entry("e", "running"), problem: "CANNOT_READ" },
      ] as Parameters<typeof agentsAtWorkOf>[0]),
    ).toEqual({ names: ["k-a", "k-b", "k-d"], unreadable: 1 });
  });
});

describe("engines", () => {
  test("onboard_engines_are_the_probe_of_the_node_environment", async () => {
    let seen: { platform: string; environment: Record<string, string | undefined> } | undefined;
    const a = admin({
      platform: "linux",
      environment: { PATH: "/only" },
      probe: async (options) => {
        seen = options;
        return [{ name: "claude", found: false, problem: "claude is not on the PATH of the node" }];
      },
    });
    expect(await a.engines()).toEqual({
      ok: true,
      engines: [{ name: "claude", found: false, problem: "claude is not on the PATH of the node" }],
    });
    expect(seen).toEqual({ platform: "linux", environment: { PATH: "/only" } });
  });
});

describe("settings", () => {
  // TASK-SCVH: the person's settings of a project are kept by the node under its state base, never in the project.
  const registered = async (config = "version: 1\n") => {
    const root = await project("app", config);
    await addProject(base, { root, id: "app" });
    return root;
  };

  test("task_scvh_settings_default_to_home_and_local_with_no_file", async () => {
    await registered();
    // the registration wrote the project's identity there; a read writes nothing more
    const before = await tree(base);
    const answer = await admin().settings("app");
    expect(answer).toMatchObject({
      ok: true,
      settings: {
        tasks: {
          store: "home",
          sources: [
            { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
          ],
          default_create: "local",
        },
      },
      adapters: ["local"],
    });
    expect(answer.ok && answer.tasks_folder).toContain(join(base, "projects", "app"));
    expect(await tree(base)).toEqual(before);
  });

  test("ph1ids_v1_projects_carry_uuid_and_repositories", async () => {
    const root = await registered();
    const [entry] = (await readRegistry(base)).projects;
    expect(entry?.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // the settings under the state base hold the same uuid, the host's first epoch and the checkout as its one repository
    const identity = await readProjectIdentity(root, { ...process.env, KODEL_STATE_DIR: base });
    expect(identity).toMatchObject({
      uuid: entry?.uuid,
      epoch: 1,
      repositories: [{ name: "app", primary: true }],
    });
    // the registry entry carries it too
    expect(entry?.uuid).toBe(identity?.uuid);
  });

  test("task_scvh_settings_are_written_under_the_state_base_and_never_in_the_project", async () => {
    const root = await registered();
    const before = await tree(root);
    const answer = await admin().setSettings("app", {
      tasks: { store: "project", sources: [{ kind: "local", prefix: "APP" }] },
    });
    expect(answer).toMatchObject({
      ok: true,
      settings: {
        tasks: {
          store: "project",
          sources: [
            {
              kind: "local",
              name: "local",
              prefix: "APP",
              options: {},
              create: "agent",
              transition: "agent",
            },
          ],
          default_create: "local",
        },
      },
      tasks_folder: join(root, ".kodel", "tasks"),
    });
    expect(await tree(root)).toEqual(before);
    expect(await readFile(join(root, ".kodel", "config.yaml"), "utf8")).toBe("version: 1\n");
    const files = (await tree(join(base, "projects", "app"))).filter((p) =>
      p.includes("settings.yaml:"),
    );
    expect(files).toHaveLength(1);
    const back = await admin().settings("app");
    expect(back).toMatchObject({ settings: { tasks: { store: "project" } } });
    // Only the keys given change.
    expect(await admin().setSettings("app", { tasks: { store: "home" } })).toMatchObject({
      settings: { tasks: { store: "home", sources: [{ prefix: "APP" }] } },
    });
  });

  const SERVE = [
    "version: 1",
    "# how the node takes tasks",
    "serve:",
    "  stalled_after_s: 600",
    "  start:",
    "    - pipeline: fix   # bugs first",
    "      engine: codex",
    "      match: { priority: [high] }",
    "    - pipeline: dev",
    "",
  ].join("\n");
  /** Pipelines in the place the project reads them from, so that a rule can name them. */
  const withPipelines = async (...names: string[]) => {
    const view = await admin().settings("app");
    if (!view.ok) throw new Error("no settings");
    await mkdir(view.pipelines.folder, { recursive: true });
    for (const name of names) {
      await writeFile(
        join(view.pipelines.folder, `${name}.yaml`),
        PIPELINE.replace("name: one", `name: ${name}`),
      );
    }
  };
  const nodeConfig = () => readFile(join(base, "projects", "app", "config.yaml"), "utf8");

  test("pscr_e_settings_read_the_serve_start_rules_in_order", async () => {
    await registered(SERVE);
    expect(await admin().settings("app")).toMatchObject({
      ok: true,
      settings: {
        serve: {
          start: [
            { pipeline: "fix", engine: "codex", match: { priority: ["high"] } },
            { pipeline: "dev" },
          ],
        },
      },
    });
    // No rule written is not an empty list (`docs/serve.md`, "No `start` at all").
    await rm(join(base, "projects", "app", "config.yaml"));
    const none = await admin().settings("app");
    expect(none.ok && none.settings.serve).toEqual({});
  });

  test("pscr_e_settings_write_the_serve_start_rules_and_keep_their_engine", async () => {
    const root = await registered(SERVE);
    await withPipelines("fix", "dev");
    const before = await tree(root);
    const answer = await admin().setSettings("app", {
      serve: {
        start: [
          { pipeline: "dev", match: { source: ["local"], approval: "any" } },
          { pipeline: "fix", engine: "codex", match: { priority: ["high"] } },
        ],
      },
    });
    expect(answer).toMatchObject({
      ok: true,
      settings: {
        serve: {
          start: [
            { pipeline: "dev", match: { source: ["local"], approval: "any" } },
            { pipeline: "fix", engine: "codex" },
          ],
        },
      },
    });
    const text = await nodeConfig();
    // The rest of the block and the comments of the file stay; the checkout is not touched.
    expect(text).toContain("# how the node takes tasks");
    expect(text).toContain("stalled_after_s: 600");
    expect(text.indexOf("pipeline: dev")).toBeLessThan(text.indexOf("pipeline: fix"));
    expect(await tree(root)).toEqual(before);
    // A change of another key keeps the rules.
    await admin().setSettings("app", { agents: { max_runs: 2 } });
    expect((await admin().settings("app")).ok && (await nodeConfig())).toContain("pipeline: dev");
    // An empty list is written as one (start nothing); null takes the key away (no rule).
    expect(await admin().setSettings("app", { serve: { start: [] } })).toMatchObject({
      settings: { serve: { start: [] } },
    });
    expect(await nodeConfig()).toContain("start: []");
    const cleared = await admin().setSettings("app", { serve: { start: null } });
    expect(cleared.ok && cleared.settings.serve).toEqual({});
    expect(await nodeConfig()).not.toContain("start");
    expect(await nodeConfig()).toContain("stalled_after_s: 600");
  });

  test("pscr_e_a_bad_serve_start_rule_is_refused_with_the_schema_words", async () => {
    await registered(SERVE);
    await withPipelines("fix", "dev");
    const was = await nodeConfig();
    expect(
      await admin().setSettings("app", { serve: { start: [{ pipeline: "nope" }] } }),
    ).toMatchObject({ ok: false, status: 422, code: "settings_invalid" });
    expect(
      await admin().setSettings("app", {
        serve: { start: [{ pipeline: "dev", match: { source: ["jira"] } }] },
      }),
    ).toMatchObject({ ok: false, status: 422, code: "settings_invalid" });
    expect(
      await admin().setSettings("app", {
        serve: { start: [{ pipeline: "dev", match: { colour: ["red"] } }] },
      } as never),
    ).toMatchObject({ ok: false, status: 400 });
    expect(await nodeConfig()).toBe(was);
  });

  test("yx58_a_save_of_the_settings_keeps_the_grants_of_connectors", async () => {
    await registered();
    const file = join(base, "projects", "app", "settings.yaml");
    await writeFile(file, "version: 3\nconnectors:\n  github:\n    tools: [get_*]\n");
    expect(await admin().setSettings("app", { tasks: { store: "project" } })).toMatchObject({
      ok: true,
    });
    expect(await readFile(file, "utf8")).toContain("github:");
  });

  test("ph1exec_the_limits_of_a_projects_agents_are_set_at_the_host", async () => {
    const root = await registered();
    expect(await admin().settings("app")).toMatchObject({
      settings: { agents: { max_runs: 1, max_parallel: 8 } },
    });
    // Only the keys given change, and a change of the tasks keeps the limits (and the other way round).
    expect(await admin().setSettings("app", { agents: { max: 3, max_runs: 2 } })).toMatchObject({
      ok: true,
      settings: { agents: { max: 3, max_runs: 2, max_parallel: 8 } },
    });
    expect(await admin().setSettings("app", { tasks: { store: "project" } })).toMatchObject({
      settings: { tasks: { store: "project" }, agents: { max: 3, max_runs: 2 } },
    });
    // `max: null` takes the cap away.
    const cleared = await admin().setSettings("app", { agents: { max: null } });
    expect(cleared.ok && cleared.settings.agents).toEqual({ max_runs: 2, max_parallel: 8 });
    expect(cleared.ok && cleared.settings.tasks.store).toBe("project");
    // Out of bounds, or a key the host does not keep: refused, nothing written.
    for (const agents of [{ max: 0 }, { max_runs: 65 }, { max_workers: 2 }, {}]) {
      expect(await admin().setSettings("app", { agents } as never)).toMatchObject({
        ok: false,
        code: "bad_request",
      });
    }
    expect(await readFile(join(root, ".kodel", "config.yaml"), "utf8")).toBe("version: 1\n");
  });

  test("e2e_settings_a_patch_of_the_pipelines_alone_is_kept", async () => {
    await registered();
    // What the window sends when only the place of the pipelines changed.
    const answer = await admin().setSettings("app", { pipelines: { store: "project" } });
    expect(answer).toMatchObject({ ok: true, settings: { pipelines: { store: "project" } } });
    expect(await admin().settings("app")).toMatchObject({
      settings: { pipelines: { store: "project" } },
    });
  });

  test("e2e_left_13_a_switch_of_the_place_brings_the_pipelines_over_at_the_persons_word", async () => {
    const root = await registered();
    const homeDir = join(base, "projects", "app", "pipelines");
    await mkdir(homeDir, { recursive: true });
    await writeFile(join(homeDir, "dev.yaml"), "version: 1\n# dev\n");
    await writeFile(join(homeDir, "notes.txt"), "not a pipeline\n");
    // Chosen on the machine first, then moved to the project with bring: the file is copied, the old one stays.
    await admin().setSettings("app", { pipelines: { store: "home" } });
    const answer = await admin().setSettings("app", {
      pipelines: { store: "project", bring: true },
    });
    expect(answer).toMatchObject({
      ok: true,
      pipelines: { in_project: ["dev"], on_machine: ["dev"] },
    });
    expect(await readFile(join(root, ".kodel", "pipelines", "dev.yaml"), "utf8")).toBe(
      "version: 1\n# dev\n",
    );
    expect(existsSync(join(root, ".kodel", "pipelines", "notes.txt"))).toBe(false);
    // Back to the machine, whose folder has its own: nothing is written over.
    await writeFile(join(root, ".kodel", "pipelines", "dev.yaml"), "version: 1\n# changed\n");
    await admin().setSettings("app", { pipelines: { store: "home", bring: true } });
    expect(await readFile(join(homeDir, "dev.yaml"), "utf8")).toBe("version: 1\n# dev\n");
  });

  test("e2e_left_13_a_switch_without_bring_moves_nothing", async () => {
    const root = await registered();
    const homeDir = join(base, "projects", "app", "pipelines");
    await mkdir(homeDir, { recursive: true });
    await writeFile(join(homeDir, "dev.yaml"), "version: 1\n");
    await admin().setSettings("app", { pipelines: { store: "home" } });
    await admin().setSettings("app", { pipelines: { store: "project" } });
    expect(existsSync(join(root, ".kodel", "pipelines", "dev.yaml"))).toBe(false);
  });

  test("task_scvh_settings_of_a_project_of_the_node_live_in_its_folder", async () => {
    await registered("version: 1\nstorage: home\nproject_id: app-k3f9a2x1\n");
    await admin().setSettings("app", { tasks: { sources: [{ kind: "local", prefix: "APP" }] } });
    const text = await readFile(join(base, "projects", "app", "settings.yaml"), "utf8");
    expect(text).toContain("prefix: APP");
    expect(text).toContain("version: 3");
  });

  test("task_scvh_settings_refuse_what_the_tracker_would_not_read_and_write_nothing", async () => {
    await registered();
    // the registration wrote the project's identity; a refused change writes nothing more
    const before = await tree(base);
    const a = admin();
    for (const patch of [
      { tasks: { sources: [{ kind: "trello", prefix: "TR" }] } },
      { tasks: { sources: [{ kind: "local", prefix: "kdl" }] } },
      { tasks: { sources: [{ kind: "local", options: { prefx: "KDL" } }] } },
      { tasks: { default_create: "nowhere" } },
    ]) {
      expect({ patch, answer: await a.setSettings("app", patch) }).toMatchObject({
        patch,
        answer: { ok: false, status: 422, code: "settings_invalid" },
      });
    }
    for (const patch of [
      {},
      { tasks: { store: "elsewhere" } },
      { tasks: { enabled: true } },
      { decisions: {} },
      { storage: "project" },
      { tasks: true },
    ]) {
      expect({
        patch,
        answer: await a.setSettings("app", patch as never),
      }).toMatchObject({ patch, answer: { ok: false, status: 400, code: "bad_request" } });
    }
    expect(await tree(base)).toEqual(before);
  });

  test("task_scvh_settings_of_an_unknown_project_are_refused", async () => {
    expect(await admin().settings("nope")).toMatchObject({ status: 404, code: "unknown_project" });
    expect(await admin().setSettings("nope", { tasks: { store: "home" } })).toMatchObject({
      status: 404,
      code: "unknown_project",
    });
  });

  test("task_scvh_a_settings_file_that_does_not_read_is_named", async () => {
    await registered();
    await admin().setSettings("app", { tasks: { store: "project" } });
    await writeFile(
      join(base, "projects", "app", "settings.yaml"),
      "version: 3\ntasks:\n  enabled: true\n",
    );
    const answer = await admin().settings("app");
    expect(answer).toMatchObject({ ok: false, status: 422, code: "settings_invalid" });
    expect(!answer.ok && answer.message).toContain("tasks.enabled: unknown key");
  });
});

describe("add of a linked worktree", () => {
  test("onboard_add_of_a_linked_worktree_names_its_main_checkout_and_writes_nothing", async () => {
    // The main checkout has its config, not yet committed: the worktree has none, and writing one there would
    // register one folder and set up another.
    const main = join(work, "main");
    await mkdir(main);
    git(main, "init", "-q");
    commit(main);
    await mkdir(join(main, ".kodel"));
    await writeFile(join(main, ".kodel", "config.yaml"), "version: 1\n");
    const linked = join(work, "linked-wt");
    git(main, "worktree", "add", "-q", linked);
    const a = admin();
    const checked = await a.check(linked);
    expect(checked).toMatchObject({ ok: true, check: { problem: expect.stringContaining(main) } });
    expect(checked.ok && checked.check.init).toBeUndefined();
    const added = await a.add({ path: linked });
    expect(added).toMatchObject({ ok: false, status: 422, code: "not_project_root" });
    expect(await readdir(linked)).not.toContain(".kodel");
    expect((await readRegistry(base)).projects).toEqual([]);
  });
});

describe("clone", () => {
  /** A git that "clones" by making the folder it names last, and keeps what it was given. */
  const cloningGit =
    (seen: { args: string[]; cwd: string; env?: Record<string, string> }[]): GitRun =>
    async (args, cwd, _timeout, env) => {
      seen.push({ args, cwd, ...(env === undefined ? {} : { env }) });
      if (args.includes("clone")) await mkdir(join(cwd, args[args.length - 1] ?? "x"));
      return { kind: "exit", code: 0, stdout: "", stderr: "" };
    };

  test("clone_takes_only_a_network_address_git_reads_as_one", () => {
    for (const ok of [
      "https://github.com/owner/repo",
      "https://github.com/owner/repo.git",
      "http://git.local/a/b",
      "ssh://git@github.com/owner/repo.git",
      "git://host/repo",
      "git@github.com:owner/repo.git",
    ]) {
      expect([ok, repositoryUrlProblem(ok)]).toEqual([ok, undefined]);
    }
    for (const bad of [
      "",
      "-uhttps://x/y",
      "ext::sh -c touch% /tmp/pwned",
      "file:///etc",
      "/Users/me/repo",
      "../repo",
      "https://github.com/owner/repo\nx",
      "https://host",
      "https://github.com/a b",
      `https://h/${"x".repeat(3000)}`,
    ]) {
      expect([bad, repositoryUrlProblem(bad) === undefined]).toEqual([bad, false]);
    }
  });

  test("sync_a_checkout_the_node_cloned_is_kept_up_to_date_a_folder_is_not", async () => {
    // A git that "clones" by making a repository in the folder it names last; everything else is the real git.
    const cloning: GitRun = async (args, cwd) => {
      const folder = join(cwd, args[args.length - 1] ?? "x");
      await mkdir(folder);
      git(folder, "init", "-q");
      commit(folder);
      return { kind: "exit", code: 0, stdout: "", stderr: "" };
    };
    const cloned = await admin({ git: cloning }).clone({
      url: "https://github.com/owner/repo.git",
      path: work,
    });
    expect(cloned.ok).toBe(true);
    const added = await admin().add({ path: join(work, "repo") });
    expect(added.ok).toBe(true);
    const id = added.ok ? added.project.id : "";
    const settings = await admin().settings(id);
    expect(settings.ok && settings.settings.sync).toEqual({ enabled: true, interval_s: 60 });

    const folder = await project("mine");
    const other = await admin().add({ path: folder });
    const mine = await admin().settings(other.ok ? other.project.id : "");
    expect(mine.ok && mine.settings.sync).toEqual({ enabled: false, interval_s: 60 });

    // The person sets it either way, and the interval with it.
    const set = await admin().setSettings(other.ok ? other.project.id : "", {
      sync: { enabled: true, interval_s: 300 },
    });
    expect(set.ok && set.settings.sync).toEqual({ enabled: true, interval_s: 300 });
    const tooOften = await admin().setSettings(other.ok ? other.project.id : "", {
      sync: { interval_s: 1 },
    });
    expect(tooOften).toMatchObject({ ok: false, code: "bad_request" });
  });

  test("branch_the_person_sets_the_branch_work_starts_from", async () => {
    const folder = await project("app");
    git(folder, "init", "-q", "-b", "main");
    commit(folder);
    const added = await admin().add({ path: folder });
    const id = added.ok ? added.project.id : "";
    const file = join(base, "projects", id, "settings.yaml");
    const name = /name: (\S+)/.exec(await readFile(file, "utf8"))?.[1] ?? "";
    expect(await readFile(file, "utf8")).toContain("default_branch: main");
    const set = await admin().setSettings(id, {
      repositories: [{ name, default_branch: "alpha" }],
    });
    expect(set.ok).toBe(true);
    expect(await readFile(file, "utf8")).toContain("default_branch: alpha");
    expect(
      await admin().setSettings(id, { repositories: [{ name: "nope", default_branch: "x" }] }),
    ).toMatchObject({ ok: false, code: "settings_invalid" });
    expect(
      await admin().setSettings(id, { repositories: [{ name, default_branch: "-x" }] }),
    ).toMatchObject({ ok: false, code: "settings_invalid" });
  });

  test("clone_names_the_folder_as_git_does", () => {
    expect(cloneFolderName("https://github.com/owner/repo.git")).toBe("repo");
    expect(cloneFolderName("git@github.com:owner/my-app.git")).toBe("my-app");
    expect(cloneFolderName("https://github.com/owner/repo/")).toBe("repo");
    expect(cloneFolderName("https://github.com/owner/.git")).toBeUndefined();
  });

  test("clone_runs_git_with_no_prompt_into_a_new_folder_and_registers_nothing", async () => {
    const seen: { args: string[]; cwd: string; env?: Record<string, string> }[] = [];
    const answer = await admin({ git: cloningGit(seen) }).clone({
      url: "https://github.com/owner/repo.git",
      path: work,
    });
    expect(answer).toEqual({
      ok: true,
      path: join(work, "repo"),
      url: "https://github.com/owner/repo.git",
    });
    const call = seen.find((c) => c.args.includes("clone"));
    expect(call?.cwd).toBe(work);
    expect(call?.args.slice(-3)).toEqual(["--", "https://github.com/owner/repo.git", "repo"]);
    expect(call?.args).toContain("protocol.ext.allow=never");
    expect(call?.env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    });
    expect(await registryText()).toBe("");
    const named = await admin({ git: cloningGit(seen) }).clone({
      url: "https://github.com/owner/repo.git",
      path: work,
      name: "other",
    });
    expect(named).toEqual({
      ok: true,
      path: join(work, "other"),
      url: "https://github.com/owner/repo.git",
    });
  });

  test("clone_refuses_before_git_runs", async () => {
    await mkdir(join(work, "taken"));
    await writeFile(join(work, "file"), "x");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ url: "https://h/o/taken", path: work }, 409, "path_exists"],
      [{ url: "file:///x/y", path: work }, 422, "bad_url"],
      [{ url: "https://h/o/r", path: work, name: "../up" }, 422, "bad_name"],
      [{ url: "https://h/o/r", path: "relative/dir" }, 422, "path_not_usable"],
      [{ url: "https://h/o/r", path: join(work, "file", "below") }, 422, "path_not_usable"],
      [{ url: "https://h/o/r", path: join(work, "file") }, 422, "path_not_usable"],
      [{ url: "https://h/o/r", path: base }, 422, "path_not_usable"],
      [{ url: "https://h/o/r" }, 400, "bad_request"],
    ];
    for (const [input, status, code] of cases) {
      const seen: { args: string[]; cwd: string }[] = [];
      const answer = await admin({ git: cloningGit(seen) }).clone(input as never);
      expect([input, answer]).toMatchObject([input, { ok: false, status, code }]);
      expect([input, seen]).toEqual([input, []]);
    }
  });

  test("psbc_clone_gives_a_token_to_git_only_through_its_environment", async () => {
    const seen: { args: string[]; cwd: string; env?: Record<string, string> }[] = [];
    const token = "github_pat_ABCDEF0123456789";
    const answer = await admin({ git: cloningGit(seen) }).clone({
      url: "https://github.com/owner/private.git",
      path: work,
      token,
    });
    expect(answer).toEqual({
      ok: true,
      path: join(work, "private"),
      url: "https://github.com/owner/private.git",
      secret: "GITHUB_TOKEN",
    });
    const call = seen.find((c) => c.args.includes("clone"));
    // The machine's helpers are set aside, ours reads the variable; the token is in no argument.
    const helpers = (call?.args ?? []).filter((a) => a.startsWith("credential.helper="));
    expect(helpers[0]).toBe("credential.helper=");
    expect(helpers[1]).toBe(`credential.helper=${envCredentialHelper("KODEL_CLONE_TOKEN")}`);
    expect(JSON.stringify(call?.args)).not.toContain(token);
    expect(call?.env?.KODEL_CLONE_TOKEN).toBe(token);
    // The checkout's config names the variable of the host's secret, never the token.
    const config = seen.filter((c) => c.args[0] === "config");
    expect(config.map((c) => c.args.at(-1))).toEqual(["", envCredentialHelper("GITHUB_TOKEN")]);
    expect(JSON.stringify(config)).not.toContain(token);
  });

  test("psbc_clone_records_a_helper_that_names_the_agents_variable_never_its_value", async () => {
    const seen: { args: string[]; cwd: string; env?: Record<string, string> }[] = [];
    const token = "github_pat_ABCDEF0123456789";
    const answer = await admin({ git: cloningGit(seen) }).clone({
      url: "https://github.com/owner/private.git",
      path: work,
      token,
      token_env: "GITHUB_TOKEN",
    });
    expect(answer.ok).toBe(true);
    const config = seen.filter((c) => c.args[0] === "config");
    expect(config.map((c) => c.args)).toEqual([
      ["config", "--local", "--add", "credential.https://github.com.helper", ""],
      [
        "config",
        "--local",
        "--add",
        "credential.https://github.com.helper",
        envCredentialHelper("GITHUB_TOKEN"),
      ],
    ]);
    expect(config.every((c) => c.cwd === join(work, "private"))).toBe(true);
    expect(JSON.stringify(config)).not.toContain(token);
  });

  test("psbc_env_credential_helper_answers_get_from_the_variable_and_nothing_else", () => {
    const helper = envCredentialHelper("GITHUB_TOKEN").slice(1);
    // git runs a helper that starts with ! as a shell command, with the operation appended.
    const run = (op: string, env: Record<string, string>) =>
      spawnSync("sh", ["-c", `${helper} ${op}`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", ...env },
      }).stdout;
    expect(run("get", { GITHUB_TOKEN: "tok-123" })).toBe(
      "username=x-access-token\npassword=tok-123\n",
    );
    // Empty or unset: git goes on as without the helper; `store` and `erase` keep nothing.
    expect(run("get", {})).toBe("");
    expect(run("store", { GITHUB_TOKEN: "tok-123" })).toBe("");
    expect(run("erase", { GITHUB_TOKEN: "tok-123" })).toBe("");
  });

  test("psbc_clone_refuses_a_token_it_cannot_keep_out_of_the_address", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ url: "git://h/o/r", path: work, token: "t" }, "only over https"],
      [{ url: "http://h/o/r", path: work, token: "t" }, "only over https"],
      [{ url: "https://u:p@h/o/r", path: work, token: "t" }, "its own field"],
      [{ url: "https://h/o/r", path: work, token: "" }, "one word"],
      [{ url: "https://h/o/r", path: work, token: "a b" }, "one word"],
      [{ url: "https://h/o/r", path: work, token: "a\nb" }, "one word"],
      [{ url: "https://h/o/r", path: work, token: "t", token_env: "lower" }, "GITHUB_TOKEN"],
      [{ url: "https://h/o/r", path: work, token: "t", token_env: "KODEL_X" }, "GITHUB_TOKEN"],
      [{ url: "https://h/o/r", path: work, token: "t", token_env: "GIT_ASKPASS" }, "GITHUB_TOKEN"],
    ];
    for (const [input, words] of cases) {
      const seen: { args: string[]; cwd: string }[] = [];
      const answer = await admin({ git: cloningGit(seen) }).clone(input as never);
      expect([input, answer]).toMatchObject([input, { ok: false, status: 422, code: "bad_token" }]);
      expect(answer.ok === false && answer.message).toContain(words);
      expect(seen).toEqual([]);
    }
  });

  test("clone_says_why_git_failed_in_its_own_words_never_the_address", async () => {
    const secret = "https://user:ghp_SECRET123@github.com/o/r.git";
    const failing =
      (stderr: string): GitRun =>
      async () => ({ kind: "exit", code: 128, stdout: "", stderr });
    for (const [stderr, code] of [
      [`fatal: Authentication failed for '${secret}'`, "clone_auth"],
      ["git@github.com: Permission denied (publickey).", "clone_auth"],
      [`fatal: repository '${secret}' not found`, "clone_not_found"],
      ["fatal: unable to access 'x': Could not resolve host: github.com", "clone_unreachable"],
      ["fatal: something else", "clone_failed"],
    ] as const) {
      const answer = await admin({ git: failing(stderr) }).clone({ url: secret, path: work });
      expect([stderr, answer]).toMatchObject([stderr, { ok: false, status: 422, code }]);
      expect(JSON.stringify(answer)).not.toContain("SECRET");
      expect(cloneFailure(stderr).code).toBe(code);
    }
    const slow: GitRun = async () => ({ kind: "timeout" });
    expect(await admin({ git: slow }).clone({ url: secret, path: work })).toMatchObject({
      ok: false,
      status: 504,
      code: "clone_timeout",
    });
  });
});
