import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProject, loadConfig, type ProjectConfig, readRegistry } from "@kodel-ai/local";
import type { RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { BasicConfigOptions } from "../src/init/basic";
import {
  type AdminFs,
  type AdminOptions,
  cloneFailure,
  cloneFolderName,
  createNodeAdmin,
  type GitRun,
  gitEnvironment,
  gitRunner,
  repositoryUrlProblem,
  SETTINGS_TEMP_PREFIX,
  warningsOf,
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

let basics = 0;

/** The basic config as a stand-in for STEP-3's writer: the same exclusive create, a fixed `project_id`. */
async function fakeBasic(root: string, options: BasicConfigOptions): Promise<{ created: boolean }> {
  await mkdir(join(root, ".kodel"), { recursive: true });
  basics += 1;
  const storage =
    options.storage === "home"
      ? `storage: home\nproject_id: test-id-${String(basics).padStart(4, "0")}\n`
      : "";
  try {
    await writeFile(
      join(root, ".kodel", "config.yaml"),
      `version: 1\n${storage}tasks:\n  enabled: ${options.tasks}\n`,
      { flag: "wx" },
    );
    return { created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { created: false };
    throw error;
  }
}

let defaults: ProjectConfig;
beforeEach(async () => {
  defaults = await loadConfig(join(tmp, "no-config"));
});

/** A stand-in for STEP-11's parser: the defaults with the switches these tests look at. */
const fakeParse = (text: string): ProjectConfig => ({
  ...defaults,
  tasks: { ...defaults.tasks, enabled: /enabled: true/.test(text.split("tasks:")[1] ?? "") },
  decisions: {
    ...defaults.decisions,
    agent: { ...defaults.decisions.agent, start_task: /start_task: true/.test(text) },
  },
  serve: {
    ...defaults.serve,
    enabled: /serve:\n {2}enabled: true/.test(text),
    start: /approval: any/.test(text)
      ? [{ pipeline: "one", match: { approval: "any" } }]
      : defaults.serve.start,
  },
});

/** A stand-in for STEP-11's edit: the value after `tasks:` only, or `tasks` added at the end. */
function fakeEdit(bytes: Uint8Array, on: boolean) {
  const text = Buffer.from(bytes).toString("utf8");
  if (text.includes("&")) return { ok: false as const, reason: "an anchor in tasks" };
  let next: string;
  const at = text.match(/^tasks:\n {2}enabled: (true|false)/m);
  if (at !== null) next = text.replace(/^(tasks:\n {2}enabled: )(true|false)/m, `$1${on}`);
  else if (!on) next = text;
  else next = `${text}tasks:\n  enabled: true\n`;
  const changed = next !== text;
  return {
    ok: true as const,
    bytes: changed ? Buffer.from(next) : bytes,
    changed,
    config: fakeParse(next),
  };
}

const admin = (extra: Partial<AdminOptions> = {}) =>
  createNodeAdmin({
    base,
    home,
    environment: {},
    writeBasicConfig: fakeBasic,
    parseConfig: fakeParse,
    editTasksEnabled: fakeEdit,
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
  test("onboard_check_reports_git_kodel_tasks_pipelines_and_what_add_will_do", async () => {
    const a = admin();
    const configured = await project("configured", "version: 1\ntasks:\n  enabled: true\n");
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
        tasks: true,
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
        init: { git: true, kodel: true, storage: "home" },
      },
    });

    const bare = join(work, "repo");
    await mkdir(bare);
    git(bare, "init", "-q");
    expect((await a.check(bare)).ok && (await a.check(bare))).toMatchObject({
      check: { git: true, kodel: false, init: { git: false, kodel: true, storage: "home" } },
    });

    const inner = join(bare, "packages", "app");
    await mkdir(inner, { recursive: true });
    const answer = await a.check(inner);
    expect(answer).toMatchObject({
      ok: true,
      check: { root: inner, git: true, repo_root: bare, init: { git: false, kodel: true } },
    });

    const off = await project("off", "version: 1\ntasks:\n  enabled: false\n");
    expect(await a.check(off)).toMatchObject({
      check: { tasks: false, init: { git: true, kodel: false } },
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
      ["~/code", /starts with ~/],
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
        state: "off",
        reason: "the node has not looked at it yet",
        serve: false,
      },
      init: { git: true, kodel: true },
    });
    expect((await lstat(join(empty, ".git"))).isDirectory()).toBe(true);
    expect(await readFile(join(empty, ".kodel", "config.yaml"), "utf8")).toContain(
      "enabled: false",
    );
    expect((await readdir(empty)).sort()).toEqual([".git", ".kodel"]);
    expect(await readdir(join(empty, ".kodel"))).toEqual(["config.yaml"]);
    expect(() => git(empty, "rev-parse", "HEAD")).toThrow();
    expect((await readRegistry(base)).projects).toEqual([
      { id: "new-app", path: empty, serve: false },
    ]);
  });

  test("onboard_add_with_the_real_basic_config_writes_what_init_writes (needs STEP-3)", async () => {
    const empty = join(work, "real-basic");
    await mkdir(empty);
    const answer = await createNodeAdmin({ base, home, environment: {} }).add({ path: empty });
    expect(answer).toMatchObject({ ok: true, init: { git: true, kodel: true } });
    const text = await readFile(join(empty, ".kodel", "config.yaml"), "utf8");
    expect(text).toContain("storage: home\nproject_id: ");
    expect(text).toMatch(/enabled: false/);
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
    const shared = await project("shared", "version: 1\nstorage: home\nproject_id: shared-0001\n");
    git(shared, "init", "-q");
    await addProject(base, { root: shared, id: "shared" });
    const clone = await project("clone", "version: 1\nstorage: home\nproject_id: shared-0001\n");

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
        "serve not boolean",
        { path: fresh, serve: "yes" as unknown as boolean },
        400,
        "bad_request",
      ],
      ["registered", { path: taken }, 409, "already_registered"],
      ["taken id", { path: fresh, id: "taken" }, 409, "id_taken"],
      ["bad id", { path: fresh, id: "Bad_Id" }, 422, "bad_id"],
      ["not the root", { path: join(nested, "inner") }, 422, "not_project_root"],
      ["git missing", { path: fresh }, 422, "git_missing", { git: missingGit }],
      ["git hangs", { path: fresh }, 422, "git_unusable", { git: hungGit }],
      ["same history", { path: clone }, 409, "same_history"],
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
    expect(await admin().add({ path: three, serve: true })).toMatchObject({
      ok: true,
      project: { id: "three", serve: true },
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
    let created = 0;
    const basic: AdminOptions["writeBasicConfig"] = async (root, options) => {
      const made = await fakeBasic(root, options);
      if (made.created) created += 1;
      return made;
    };
    const [a, b] = await Promise.all([
      admin({ afterChecks: hold, writeBasicConfig: basic }).add({ path: folder }),
      admin({ afterChecks: hold, writeBasicConfig: basic }).add({ path: `${spelled}/` }),
    ]);
    const codes = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(codes).toEqual(["already_registered", "ok"]);
    expect((await readRegistry(base)).projects).toHaveLength(1);
    expect(await readdir(join(folder, ".kodel"))).toEqual(["config.yaml"]);
    expect(created).toBe(1);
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
    const written = await readFile(join(folder, ".kodel", "config.yaml"), "utf8");
    await rm(join(base, "projects.yaml.lock"));
    expect(await admin().add({ path: folder })).toMatchObject({
      ok: true,
      init: { git: false, kodel: false },
    });
    expect(await readFile(join(folder, ".kodel", "config.yaml"), "utf8")).toBe(written);
  }, 15_000);

  test("onboard_add_keeps_history_found_in_dot_kodel_visible", async () => {
    for (const history of ["runs", "sessions.jsonl", "proposals", "tasks"]) {
      const folder = join(work, `h-${history.replace(".", "-")}`);
      await mkdir(join(folder, ".kodel"), { recursive: true });
      if (history.endsWith(".jsonl")) await writeFile(join(folder, ".kodel", history), "{}\n");
      else await mkdir(join(folder, ".kodel", history));
      expect(await admin().check(folder)).toMatchObject({
        check: { kodel: false, init: { kodel: true, storage: "project" } },
      });
      let asked: BasicConfigOptions | undefined;
      const answer = await admin({
        writeBasicConfig: (root, options) => {
          asked = options;
          return fakeBasic(root, options);
        },
      }).add({ path: folder });
      expect(answer).toMatchObject({ ok: true, init: { kodel: true } });
      expect(asked).toEqual({ tasks: false, storage: "project" });
      const text = await readFile(join(folder, ".kodel", "config.yaml"), "utf8");
      expect(text).not.toContain("storage");
      expect(text).not.toContain("project_id");
    }
  });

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

    // The config that appeared between the check and the write is the one `same_history` reads.
    const first = await project("first", "version: 1\nstorage: home\nproject_id: twin-0001\n");
    await addProject(base, { root: first, id: "first" });
    const second = join(work, "second");
    await mkdir(second);
    git(second, "init", "-q");
    const answer = await admin({
      afterChecks: async (root) => {
        await mkdir(join(root, ".kodel"));
        await writeFile(
          join(root, ".kodel", "config.yaml"),
          "version: 1\nstorage: home\nproject_id: twin-0001\n",
        );
      },
    }).add({ path: second });
    expect(answer).toMatchObject({ ok: false, status: 409, code: "same_history" });
    expect(await readFile(join(second, ".kodel", "config.yaml"), "utf8")).toContain("twin-0001");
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

describe("remove and serve", () => {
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

  test("onboard_serve_toggle_writes_the_registry_like_the_command", async () => {
    const root = await project("app");
    await addProject(base, { root, id: "app" });
    let clock = 1_000;
    const realNow = Date.now;
    Date.now = () => clock;
    try {
      expect(await admin().serve("app", true)).toMatchObject({
        ok: true,
        project: { id: "app", serve: true },
      });
      const first = (await readRegistry(base)).projects[0];
      expect(first).toMatchObject({ serve: true, serve_on_at: 1_000 });
      expect(await admin().serve("app", false)).toMatchObject({
        ok: true,
        project: { serve: false },
      });
      expect((await readRegistry(base)).projects[0]?.serve_on_at).toBeUndefined();
      clock = 2_000;
      await admin().serve("app", true);
      expect((await readRegistry(base)).projects[0]).toMatchObject({
        serve: true,
        serve_on_at: 2_000,
      });
    } finally {
      Date.now = realNow;
    }
    expect(await admin().serve("nope", true)).toMatchObject({
      status: 404,
      code: "unknown_project",
    });
  });

  test("onboard_registry_that_cannot_be_read_is_refused_with_503", async () => {
    await writeFile(join(base, "projects.yaml"), "version: [\n");
    const a = admin();
    expect(await a.has("x")).toMatchObject({ status: 503, code: "registry_unreadable" });
    expect(await a.remove("x")).toMatchObject({ status: 503, code: "registry_unreadable" });
    expect(await a.serve("x", true)).toMatchObject({ status: 503, code: "registry_unreadable" });
    expect(await a.settings("x", { tasks: true })).toMatchObject({ code: "registry_unreadable" });
    const empty = join(work, "e");
    await mkdir(empty);
    expect(await a.add({ path: empty })).toMatchObject({ code: "registry_unreadable" });
    const answer = await a.check(empty);
    expect(!answer.ok && answer.message).not.toContain(base);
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
  async function registered(config: string, serve = false): Promise<string> {
    const root = await project("app", config);
    await addProject(base, { root, id: "app", serve });
    return root;
  }
  const configFile = (root: string) => join(root, ".kodel", "config.yaml");

  test("onboard_settings_takes_only_the_allow_list", async () => {
    const root = await registered("version: 1\ntasks:\n  enabled: false\n");
    const before = await readFile(configFile(root), "utf8");
    const bad: unknown[] = [
      {},
      [],
      null,
      { tasks: null },
      { tasks: 1 },
      { tasks: "yes" },
      { decisions: {} },
      { storage: "project" },
      { project_id: "x" },
      { serve: {} },
      { mcp: {} },
      { engines: {} },
      { tasks: true, serve: {} },
      { "secret\u0007key": true },
    ];
    for (const patch of bad) {
      const answer = await admin().settings("app", patch as { tasks: boolean });
      expect({ patch, answer }).toMatchObject({
        patch,
        answer: { ok: false, status: 400, code: "bad_request" },
      });
      const message = answer.ok ? "" : answer.message;
      for (const key of [
        "decisions",
        "storage",
        "project_id",
        "serve",
        "mcp",
        "engines",
        "secret",
      ]) {
        expect(message).not.toContain(key);
      }
      expect(await readFile(configFile(root), "utf8")).toBe(before);
    }
    expect(await admin().settings("nope", { tasks: true })).toMatchObject({
      status: 404,
      code: "unknown_project",
    });
    expect(await admin().settings("app", { tasks: true })).toEqual({
      ok: true,
      settings: { tasks: true },
      warnings: [],
    });
    expect(await readFile(configFile(root), "utf8")).toBe("version: 1\ntasks:\n  enabled: true\n");
    expect(await admin().settings("app", { tasks: false })).toEqual({
      ok: true,
      settings: { tasks: false },
      warnings: [],
    });
    expect(await readFile(configFile(root), "utf8")).toBe(before);
  });

  test("onboard_settings_writes_through_a_temp_file_and_never_touches_git", async () => {
    const root = await registered("version: 1\ntasks:\n  enabled: false\n");
    const file = configFile(root);
    await chmod(file, 0o640);
    let gitRuns = 0;
    const spyGit: GitRun = async () => {
      gitRuns += 1;
      return { kind: "missing" };
    };
    const temps = async () =>
      (await readdir(join(root, ".kodel"))).filter((n) => n.startsWith(SETTINGS_TEMP_PREFIX));

    // A stale temp file is removed at the next edit; a fresh one (another edit's) is left.
    const stale = join(root, ".kodel", `${SETTINGS_TEMP_PREFIX}1-old`);
    const fresh = join(root, ".kodel", `${SETTINGS_TEMP_PREFIX}2-new`);
    await writeFile(stale, "x");
    await writeFile(fresh, "x");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(stale, old, old);
    expect(await admin({ git: spyGit }).settings("app", { tasks: true })).toMatchObject({
      ok: true,
    });
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect(await temps()).toEqual([`${SETTINGS_TEMP_PREFIX}2-new`]);
    await rm(fresh);

    // Changed between the second read and the rename (the hook) would be lost; changed before it is kept.
    const theirs = "version: 1\n# theirs\ntasks:\n  enabled: false\n";
    const raced = await admin({
      fs: {
        readFile: (() => {
          let reads = 0;
          return async (path: string) => {
            reads += 1;
            if (reads === 2) await writeFile(file, theirs);
            return readFile(path);
          };
        })(),
      },
    }).settings("app", { tasks: false });
    expect(raced).toMatchObject({ ok: false, status: 409, code: "settings_busy" });
    expect(await readFile(file, "utf8")).toBe(theirs);
    expect(await temps()).toEqual([]);

    let hooked = 0;
    expect(
      await admin({
        beforeRename: async () => {
          hooked += 1;
        },
      }).settings("app", { tasks: true }),
    ).toMatchObject({ ok: true });
    expect(hooked).toBe(1);

    for (const code of ["EPERM", "EBUSY"]) {
      const before = await readFile(file, "utf8");
      const answer = await admin({
        fs: { rename: async () => Promise.reject(Object.assign(new Error(code), { code })) },
      }).settings("app", { tasks: false });
      expect(answer).toMatchObject({ ok: false, status: 409, code: "settings_busy" });
      expect(await readFile(file, "utf8")).toBe(before);
      expect(await temps()).toEqual([]);
    }

    // The same value writes nothing.
    const writes: string[] = [];
    const quiet = await admin({
      fs: {
        writeNew: async (path: string) => {
          writes.push(path);
        },
      },
    }).settings("app", { tasks: true });
    expect(quiet).toMatchObject({ ok: true, settings: { tasks: true } });
    expect(writes).toEqual([]);
    expect(gitRuns).toBe(0);
  });

  test("onboard_settings_refuses_a_config_that_is_a_link_or_missing", async () => {
    const root = await registered("version: 1\n");
    const file = configFile(root);
    const outside = join(tmp, "outside.yaml");
    await writeFile(outside, "version: 1\n");
    await rm(file);
    await symlink(outside, file);
    expect(await admin().settings("app", { tasks: true })).toMatchObject({
      status: 422,
      code: "config_unusable",
    });
    expect(await readFile(outside, "utf8")).toBe("version: 1\n");
    await rm(file);
    expect(await admin().settings("app", { tasks: true })).toMatchObject({
      code: "config_unusable",
    });
    await mkdir(file);
    expect(await admin().settings("app", { tasks: true })).toMatchObject({
      code: "config_unusable",
    });
    await rm(join(root, ".kodel"), { recursive: true });
    const real = join(tmp, "real-kodel");
    await mkdir(real);
    await writeFile(join(real, "config.yaml"), "version: 1\n");
    await symlink(real, join(root, ".kodel"));
    expect(await admin().settings("app", { tasks: true })).toMatchObject({
      code: "config_unusable",
    });
    expect(await readFile(join(real, "config.yaml"), "utf8")).toBe("version: 1\n");
    await rm(join(root, ".kodel"));
    expect(await admin().settings("app", { tasks: true })).toMatchObject({
      code: "config_unusable",
    });

    // A form the edit refuses is `config_unusable`, and nothing is written.
    await rm(root, { recursive: true });
    const anchored = await project("app", "version: 1\ntasks: &t\n  enabled: false\n");
    expect(await admin().settings("app", { tasks: true })).toMatchObject({
      status: 422,
      code: "config_unusable",
    });
    expect(await readFile(configFile(anchored), "utf8")).toBe(
      "version: 1\ntasks: &t\n  enabled: false\n",
    );
  });

  test("onboard_settings_warns_about_dormant_settings_that_wake_up", async () => {
    const entry = (serve: boolean): RegistryEntry => ({ id: "app", path: "/x", serve });
    const config = (text: string) => fakeParse(text);
    const manager = "version: 1\ndecisions:\n  agent:\n    start_task: true\n";
    const serveAny =
      "version: 1\nserve:\n  enabled: true\n  start:\n    - pipeline: one\n      match:\n        approval: any\n";
    expect(warningsOf(config(manager), entry(false)).map((w) => w.code)).toEqual([
      "manager_may_start_tasks",
    ]);
    expect(warningsOf(config(serveAny), entry(true)).map((w) => w.code)).toEqual([
      "serve_may_start_tasks",
    ]);
    expect(warningsOf(config(serveAny), entry(false))).toEqual([]);
    expect(
      warningsOf(config(serveAny.replace("enabled: true", "enabled: false")), entry(true)),
    ).toEqual([]);
    expect(warningsOf(config("version: 1\n"), entry(true))).toEqual([]);

    const root = await registered(`${manager}tasks:\n  enabled: false\n`, true);
    const on = await admin().settings("app", { tasks: true });
    expect(on.ok && on.warnings.map((w) => w.code)).toEqual(["manager_may_start_tasks"]);
    const off = await admin().settings("app", { tasks: false });
    expect(off).toMatchObject({ ok: true, warnings: [] });
    expect(await readFile(configFile(root), "utf8")).toContain("enabled: false");
  });

  test("onboard_settings_edits_with_the_real_edit_and_parser (needs STEP-11)", async () => {
    const root = await registered("version: 1\n# keep me\ntasks:\n  enabled: false\n");
    const real = createNodeAdmin({ base, home, environment: {} });
    expect(await real.settings("app", { tasks: true })).toEqual({
      ok: true,
      settings: { tasks: true },
      warnings: [],
    });
    expect(await readFile(configFile(root), "utf8")).toBe(
      "version: 1\n# keep me\ntasks:\n  enabled: true\n",
    );
    expect(await real.check(root)).toMatchObject({ check: { tasks: true } });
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
    expect(answer).toEqual({ ok: true, path: join(work, "repo") });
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
    expect(named).toEqual({ ok: true, path: join(work, "other") });
  });

  test("clone_refuses_before_git_runs", async () => {
    await mkdir(join(work, "taken"));
    await writeFile(join(work, "file"), "x");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ url: "https://h/o/taken", path: work }, 409, "path_exists"],
      [{ url: "file:///x/y", path: work }, 422, "bad_url"],
      [{ url: "https://h/o/r", path: work, name: "../up" }, 422, "bad_name"],
      [{ url: "https://h/o/r", path: "relative/dir" }, 422, "path_not_usable"],
      [{ url: "https://h/o/r", path: join(work, "nope") }, 422, "path_not_usable"],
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
