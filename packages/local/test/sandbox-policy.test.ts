// TASK-M4CA: the policy of the `disk` sandbox, its Seatbelt profile and bubblewrap argv, and the registry block.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRegistry, registryText, sandboxOf } from "@kodel-ai/pipeline-core/node";
import {
  buildBwrapArgv,
  buildDiskPolicy,
  buildSeatbeltProfile,
  createSandbox,
  DiskSandbox,
  detectDiskBackend,
  engineAccessFor,
  engineLogin,
  engineSignedIn,
  engineStartEnv,
  gitAccessOf,
  packageRootOf,
  programFolders,
  quoteSbpl,
  SandboxUnavailableError,
  sandboxReadiness,
  validatePersonPaths,
} from "../src/sandbox";

const fixture = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "m4ca-policy-")));
  const home = join(root, "home");
  const base = join(home, ".kodel");
  const repo = join(home, "code", "repo");
  mkdirSync(base, { recursive: true });
  mkdirSync(repo, { recursive: true });
  return { root, home, base, repo };
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    stdio: "pipe",
  }).toString();

describe("TASK-M4CA disk policy", () => {
  test("m4ca_policy_closes_home_and_state_base_and_opens_the_area", () => {
    const f = fixture();
    const policy = buildDiskPolicy({
      platform: "darwin",
      stateBase: f.base,
      homeDir: f.home,
      area: f.repo,
    });
    expect(policy.denyRead).toEqual([f.home, f.base, "/Volumes"]);
    expect(policy.allowReadWrite).toContain(f.repo);
    expect(policy.allowReadWrite).toContain(policy.privateHome);
    expect(policy.privateHome.startsWith(join(f.base, "sandbox", "homes"))).toBe(true);
    // The node's socket lives in the closed state base and is opened by nothing.
    const sock = join(f.base, "run", "node.sock");
    expect([...policy.allowRead, ...policy.allowReadWrite].some((p) => sock.startsWith(p))).toBe(
      false,
    );
  });

  test("m4ca_policy_refuses_an_area_that_holds_the_home_or_the_state_base", () => {
    const f = fixture();
    const input = { platform: "linux" as const, stateBase: f.base, homeDir: f.home };
    expect(() => buildDiskPolicy({ ...input, area: f.home })).toThrow(/whole home/);
    expect(() => buildDiskPolicy({ ...input, area: f.root })).toThrow(/whole home/);
    expect(() => buildDiskPolicy({ ...input, area: join(f.base, "x") })).toThrow(/state base/);
    expect(() => buildDiskPolicy({ ...input, area: "relative" })).toThrow(/absolute/);
    expect(() => buildDiskPolicy({ ...input, area: `${f.repo}\nx` })).toThrow(/control/);
    expect(() => buildDiskPolicy({ ...input, stateBase: "/etc", area: f.repo })).toThrow(/system/);
  });

  test("m4ca_person_paths_never_open_home_root_or_state_base", () => {
    const f = fixture();
    const ctx = { stateBase: f.base, homeDir: f.home };
    expect(() => validatePersonPaths({ readPaths: ["/"], writePaths: [] }, ctx)).toThrow(/"\/"/);
    expect(() => validatePersonPaths({ readPaths: [f.home], writePaths: [] }, ctx)).toThrow(/home/);
    expect(() => validatePersonPaths({ readPaths: [], writePaths: [f.base] }, ctx)).toThrow(
      /state base/,
    );
    expect(() =>
      validatePersonPaths({ readPaths: [join(f.base, "projects")], writePaths: [] }, ctx),
    ).toThrow(/state base/);
    expect(
      validatePersonPaths({ readPaths: [join(f.home, "tools")], writePaths: [] }, ctx),
    ).toEqual({ readPaths: [join(f.home, "tools")], writePaths: [] });
  });

  test("m4ca_worktree_opens_only_the_git_paths_a_commit_writes", () => {
    const f = fixture();
    git(f.repo, "init", "-q", "-b", "main");
    writeFileSync(join(f.repo, "a.txt"), "a");
    git(f.repo, "add", ".");
    git(f.repo, "commit", "-q", "-m", "a");
    const wt = join(f.repo, ".kodel", "worktrees", "r1");
    git(f.repo, "worktree", "add", "-q", "-b", "kodel/r1", wt);
    const access = gitAccessOf(wt);
    expect(access.checkout).toBe(f.repo);
    const dotGit = join(f.repo, ".git");
    expect(access.write).toContain(join(dotGit, "objects"));
    expect(access.write).toContain(join(dotGit, "worktrees", "r1"));
    expect(access.write).toContain(join(dotGit, "refs", "heads", "kodel"));
    expect(access.write).not.toContain(join(dotGit, "hooks"));
    expect(access.write).not.toContain(join(dotGit, "config"));
    const policy = buildDiskPolicy({
      platform: "linux",
      stateBase: f.base,
      homeDir: f.home,
      area: wt,
      checkout: access.checkout,
      gitWrite: access.write,
    });
    expect(policy.allowRead).toContain(f.repo);
    expect(policy.allowReadWrite).toContain(wt);
  });

  test("m4ca_main_checkout_keeps_its_hooks_and_config_read_only", () => {
    const f = fixture();
    git(f.repo, "init", "-q");
    const sandbox = new DiskSandbox({
      stateBase: f.base,
      homeDir: f.home,
      backend: { ok: true, kind: "seatbelt", platform: "darwin" },
      pathEnv: "",
    });
    const policy = sandbox.policyFor(f.repo);
    expect(policy.readOnly).toEqual([
      join(f.repo, ".git", "hooks"),
      join(f.repo, ".git", "config"),
    ]);
    expect(buildSeatbeltProfile(policy)).toContain(
      `(deny file-write* (subpath ${quoteSbpl(join(f.repo, ".git", "hooks"))})`,
    );
  });

  test("m4ca_engine_signin_is_its_own_folder_in_the_state_base", () => {
    const f = fixture();
    // claude's folder stays the private home's: its token comes in the environment.
    expect(engineAccessFor("claude", { stateBase: f.base })).toEqual({
      readPaths: [],
      writePaths: [],
      links: [],
      env: {},
    });
    expect(engineAccessFor("codex", { stateBase: f.base }).env.CODEX_HOME).toBe(
      join(f.base, "engines", "codex"),
    );
    expect(engineAccessFor("opencode", { stateBase: f.base }).links[0]?.target).toBe(
      join(f.base, "engines", "opencode", "opencode", "auth.json"),
    );
    expect(engineAccessFor("other", { stateBase: f.base }).writePaths).toEqual([]);
    expect(engineSignedIn(f.base, "claude", {})).toBe(false);
    expect(engineSignedIn(f.base, "claude", { ANTHROPIC_API_KEY: "k" })).toBe(true);
    mkdirSync(join(f.base, "engines", "claude"), { recursive: true });
    writeFileSync(join(f.base, "engines", "claude", "oauth-token"), "tok-123\n");
    expect(engineSignedIn(f.base, "claude", {})).toBe(true);
    expect(engineStartEnv(f.base, "claude")).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "tok-123" });
    expect(engineStartEnv(f.base, "codex")).toEqual({});
    expect(engineLogin(f.base, "codex")?.env).toEqual({
      CODEX_HOME: join(f.base, "engines", "codex"),
    });
  });

  test("m4ca_program_folders_open_path_dirs_in_home_and_link_targets", () => {
    const f = fixture();
    const bin = join(f.home, ".local", "bin");
    const versions = join(f.home, ".local", "share", "claude", "versions");
    const pkg = join(f.home, ".bun", "install", "global", "node_modules", "opencode-ai", "bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(versions, { recursive: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(versions, "2.1.0"), "");
    writeFileSync(join(pkg, "opencode"), "");
    symlinkSync(join(versions, "2.1.0"), join(bin, "claude"));
    symlinkSync(join(pkg, "opencode"), join(bin, "opencode"));
    const folders = programFolders({
      pathEnv: `${bin}:/usr/bin:${f.home}`,
      home: f.home,
      platform: "darwin",
    });
    expect(folders).toContain(bin);
    expect(folders).toContain(versions);
    expect(folders).toContain(
      join(f.home, ".bun", "install", "global", "node_modules", "opencode-ai"),
    );
    expect(folders).not.toContain(f.home);
    expect(folders).not.toContain(join(f.home, ".local"));
    expect(folders).not.toContain("/usr/bin");
    expect(packageRootOf("/a/node_modules/@s/p/bin/x")).toBe("/a/node_modules/@s/p");
    expect(packageRootOf("/a/b/c")).toBeUndefined();
  });
});

describe("TASK-M4CA Seatbelt and bubblewrap", () => {
  test("m4ca_seatbelt_closes_sockets_lsopen_and_pasteboard", () => {
    const f = fixture();
    const profile = buildSeatbeltProfile(
      buildDiskPolicy({ platform: "darwin", stateBase: f.base, homeDir: f.home, area: f.repo }),
    );
    expect(profile.startsWith("(version 1)\n(allow default)\n(deny file-write*)\n")).toBe(true);
    expect(profile).toContain(`(deny file-read* (subpath ${quoteSbpl(f.home)})`);
    expect(profile).toContain("(deny network-outbound (remote unix-socket))");
    expect(profile).toContain("(deny lsopen)");
    expect(profile).toContain('(deny mach-lookup (global-name "com.apple.pasteboard.1"))');
    expect(profile).not.toContain("/dev/ttys");
    // The one folder of the user's cache folder the system's TLS stack writes (codex), not the cache folder itself.
    expect(profile).toContain('(regex #"^/private/var/folders/[^/]+/[^/]+/C/mds/")');
    expect(profile).not.toMatch(/C\/"\)|C\/\[\^\/\]\+\/"/);
    // The deny of reading comes before the allows that reopen the area.
    expect(profile.indexOf("(deny file-read*")).toBeLessThan(
      profile.indexOf("(allow file-read* file-write*"),
    );
  });

  test("m4ca_seatbelt_quotes_and_refuses_control_characters", () => {
    expect(quoteSbpl('/a"b\\c')).toBe('"/a\\"b\\\\c"');
    expect(() => quoteSbpl("/a\nb")).toThrow(/control/);
  });

  test("m4ca_bwrap_mounts_no_home_and_keeps_the_command_after_the_separator", () => {
    const f = fixture();
    git(f.repo, "init", "-q");
    const policy = buildDiskPolicy({
      platform: "linux",
      stateBase: f.base,
      homeDir: f.home,
      area: f.repo,
    });
    const argv = buildBwrapArgv(policy, { argv: ["--privileged", "x"], cwd: f.repo });
    const sep = argv.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    expect(argv.slice(sep + 1).slice(-2)).toEqual(["--privileged", "x"]);
    const before = argv.slice(0, sep);
    expect(before).not.toContain(f.home);
    expect(before).not.toContain(f.base);
    expect(before).toContain("--die-with-parent");
    // A parent is mounted before its child.
    const area = before.lastIndexOf(f.repo);
    const homeOf = before.lastIndexOf(policy.privateHome);
    expect(area).toBeGreaterThan(0);
    expect(homeOf).toBeGreaterThan(0);
  });

  test("m4ca_unavailable_backend_fails_closed", () => {
    const f = fixture();
    const detect = {
      platform: "linux" as const,
      probe: () => ({ ok: false, stderr: "no", missing: true }),
    };
    expect(detectDiskBackend(detect)).toMatchObject({
      ok: false,
      reason: "bubblewrap (bwrap) is not installed",
    });
    expect(() =>
      createSandbox(
        { settings: { mode: "disk", read_paths: [], write_paths: [] }, stateBase: f.base, env: {} },
        { detect },
      ),
    ).toThrow(SandboxUnavailableError);
    expect(
      sandboxReadiness(
        { settings: { mode: "disk", read_paths: [], write_paths: [] }, env: {} },
        { detect },
      ),
    ).toMatchObject({ mode: "disk", ok: false });
    expect(
      sandboxReadiness(
        {
          settings: { mode: "disk", read_paths: [], write_paths: [] },
          env: { KODEL_SANDBOX: "none" },
        },
        { detect },
      ),
    ).toEqual({ mode: "none", ok: true, overridden: true });
    expect(() =>
      createSandbox({
        settings: { mode: "disk", read_paths: [], write_paths: [] },
        stateBase: f.base,
        env: { KODEL_SANDBOX: "nope" },
      }),
    ).toThrow(/not a sandbox mode/);
  });
});

describe("TASK-M4CA registry", () => {
  const uuid = "0b7e8a3c-1d2e-4f50-8a9b-0c1d2e3f4a5b";
  const head = { version: 3, projects: [{ id: "p", uuid, path: "/p" }] };

  test("m4ca_registry_defaults_to_disk_and_round_trips_the_block", () => {
    expect(sandboxOf(parseRegistry(head)).mode).toBe("disk");
    const registry = parseRegistry({
      ...head,
      executor: {
        max_agents: 2,
        sandbox: { mode: "docker", read_paths: ["~/tools"], docker: { image: "kodel/agent:1" } },
      },
    });
    expect(sandboxOf(registry)).toEqual({
      mode: "docker",
      read_paths: ["~/tools"],
      write_paths: [],
      docker: { image: "kodel/agent:1", memory: "4g", pids: 1024, cpus: 2 },
    });
    expect(registryText(registry)).toContain("mode: docker");
    expect(parseRegistry(JSON.parse(JSON.stringify(registry)) as unknown)).toBeDefined();
  });

  test("m4ca_registry_refuses_a_bad_sandbox_block", () => {
    expect(() => parseRegistry({ ...head, executor: { sandbox: { mode: "vm" } } })).toThrow(/mode/);
    expect(() => parseRegistry({ ...head, executor: { sandbox: { mode: "docker" } } })).toThrow(
      /docker/,
    );
    expect(() =>
      parseRegistry({ ...head, executor: { sandbox: { mode: "disk", read_paths: ["rel"] } } }),
    ).toThrow(/absolute/);
    expect(() =>
      parseRegistry({ ...head, executor: { sandbox: { mode: "disk", extra: 1 } } }),
    ).toThrow(/unknown key/);
  });
});
