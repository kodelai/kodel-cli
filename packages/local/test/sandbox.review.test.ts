/**
 * Review 2026-12-11, component local-sandbox: the gaps the global review found in the sandbox of what a node starts.
 * `commandSandbox` (registry TTL, override, fail closed), the `docker` sandbox with a fake docker (mounts, the `ready`
 * cache, the shim's environment, `reach`, `endpoint`), the git grant of a worktree, bwrap and Seatbelt hardening, the
 * sweep of private homes and containers, and the environment of a session child.
 *
 * The tests marked `test.skip` show a finding of the review that still holds; each says what to enable it with.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_SANDBOX_DEFAULTS } from "@kodel-ai/pipeline-core";
import { parseRegistry, registryText } from "@kodel-ai/pipeline-core/node";
import { PUSH_TOKEN_ENV, pushCommand } from "../src/code-runner";
import { registryFile } from "../src/node/registry-file";
import {
  AREA_MARKER,
  buildBwrapArgv,
  buildDiskPolicy,
  buildSeatbeltProfile,
  bwrapBaseArgs,
  commandSandbox,
  containerName,
  createDockerSandbox,
  type DockerRunResult,
  detectDiskBackend,
  detectDockerBackend,
  engineHomeOf,
  gitAccessOf,
  NoneSandbox,
  PRIVATE_HOMES,
  privateHomeFor,
  SandboxUnavailableError,
  SHIM_MARKER,
  sweepDockerContainers,
  sweepDockerEnvFiles,
  sweepPrivateHomes,
} from "../src/sandbox";
import {
  SECRET_NAMES_ENV,
  sessionEnv,
  setSuppliedVariables,
  setWithheldVariables,
  suppliedIn,
  withheldIn,
} from "../src/session-env";
import { HARDENED_GIT } from "../src/workspace-clones";

const fixture = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-sandbox-")));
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

const committedRepo = (repo: string) => {
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "a");
};

const UUID = "0b7e8a3c-1d2e-4f50-8a9b-0c1d2e3f4a5b";
const writeRegistry = (base: string, sandbox: Record<string, unknown>) =>
  writeFileSync(
    registryFile(base),
    registryText(
      parseRegistry({
        version: 3,
        projects: [{ id: "p", uuid: UUID, path: "/p" }],
        executor: { sandbox },
      }),
    ),
  );

describe("review commandSandbox", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("review_command_sandbox_reads_the_registry_and_keeps_one_sandbox_per_settings", () => {
    const f = fixture();
    writeRegistry(f.base, { mode: "none" });
    const of = commandSandbox({ stateBase: f.base, env: {}, homeDir: f.home });
    const first = of();
    expect(first).toBeInstanceOf(NoneSandbox);
    expect(first.mode).toBe("none");
    expect(of()).toBe(first);
  });

  test("review_command_sandbox_environment_override_wins_over_the_registry", () => {
    const f = fixture();
    // No registry: its default is `disk`; the environment's `none` is the mode in force.
    const of = commandSandbox({ stateBase: f.base, env: { KODEL_SANDBOX: "none" } });
    expect(of().mode).toBe("none");
  });

  test("review_command_sandbox_refuses_on_an_unreadable_registry", () => {
    const f = fixture();
    writeFileSync(registryFile(f.base), "version: 3\nprojects: [\n");
    const of = commandSandbox({ stateBase: f.base, env: {} });
    expect(() => of()).toThrow();
  });

  test("review_command_sandbox_refuses_a_bad_mode_in_the_environment", () => {
    const f = fixture();
    writeRegistry(f.base, { mode: "none" });
    const of = commandSandbox({ stateBase: f.base, env: { KODEL_SANDBOX: "nope" } });
    expect(() => of()).toThrow(/not a sandbox mode/);
  });

  test("review_command_sandbox_rereads_the_registry_after_its_ttl_only", () => {
    const f = fixture();
    const t0 = new Date("2026-12-11T10:00:00Z");
    setSystemTime(t0);
    writeRegistry(f.base, { mode: "none" });
    const of = commandSandbox({ stateBase: f.base, env: {} });
    expect(of().mode).toBe("none");
    // The person breaks the registry: within the TTL the settings read before still apply.
    writeFileSync(registryFile(f.base), "version: 3\nprojects: [\n");
    setSystemTime(new Date(t0.getTime() + 4_000));
    expect(of().mode).toBe("none");
    // Past the TTL the file is read again, and a file that cannot be read refuses the command.
    setSystemTime(new Date(t0.getTime() + 6_000));
    expect(() => of()).toThrow();
  });

  test("review_command_sandbox_docker_without_a_working_backend_fails_closed", () => {
    const f = fixture();
    // The commands' sandbox asks the real docker, so the outcome depends on this machine: either way it is never
    // a quiet fall back to another mode.
    writeRegistry(f.base, { mode: "docker", docker: { image: "kodel/agent:1" } });
    const of = commandSandbox({ stateBase: f.base, env: {} });
    let error: unknown;
    try {
      of();
    } catch (e) {
      error = e;
    }
    // Either docker is missing here, or it does not have the image: never a quiet `none`.
    if (error === undefined) {
      expect(of().mode).toBe("docker");
    } else {
      expect(error).toBeInstanceOf(SandboxUnavailableError);
      expect((error as SandboxUnavailableError).mode).toBe("docker");
    }
  });
});

/** A fake docker: records every command; containers are made by `run` and forgotten by `rm`. */
const fakeDocker = (
  opts: { inspect?: (name: string) => DockerRunResult; runCode?: number } = {},
) => {
  const calls: string[][] = [];
  const run = (args: readonly string[]): DockerRunResult => {
    calls.push([...args]);
    if (args[0] === "inspect") {
      const name = args[args.length - 1] as string;
      return opts.inspect?.(name) ?? { code: 1, stdout: "", stderr: "No such object" };
    }
    if (args[0] === "run") return { code: opts.runCode ?? 0, stdout: "id\n", stderr: "boom" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const of = (verb: string) => calls.filter((c) => c[0] === verb);
  const mounts = () =>
    (of("run").at(-1) ?? []).flatMap((a, i, all) => (all[i - 1] === "--mount" ? [a] : []));
  return { run, calls, of, mounts };
};

const settings = { image: "kodel/agent:1", ...DOCKER_SANDBOX_DEFAULTS };

const dockerFixture = (
  deps: ReturnType<typeof fakeDocker>,
  platform: NodeJS.Platform = "linux",
) => {
  const f = fixture();
  const sandbox = createDockerSandbox(
    { stateBase: f.base, settings, homeDir: f.home },
    { run: deps.run, platform, uid: 501, gid: 20, execPath: "/usr/bin/node", docker: "docker" },
  );
  return { ...f, sandbox };
};

const mountOf = (path: string, readOnly: boolean) =>
  `type=bind,source=${path},target=${path}${readOnly ? ",readonly" : ""}`;

describe("review docker sandbox with a fake docker", () => {
  test("review_docker_mounts_the_area_and_private_home_and_never_the_home_or_state_base", () => {
    const d = fakeDocker();
    const f = dockerFixture(d);
    f.sandbox.wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo });
    const mounts = d.mounts();
    expect(mounts).toContain(mountOf(f.repo, false));
    expect(mounts).toContain(mountOf(privateHomeFor(f.base, f.repo), false));
    for (const closed of [f.home, f.base, f.root, "/"]) {
      expect(mounts.some((m) => m.startsWith(`type=bind,source=${closed},`))).toBe(false);
    }
    expect(mounts.some((m) => m.includes("docker.sock"))).toBe(false);
    // The home says which area it is, so the sweep keeps it while the area is there.
    expect(readFileSync(join(privateHomeFor(f.base, f.repo), AREA_MARKER), "utf8")).toBe(
      `${f.repo}\n`,
    );
  });

  test("review_docker_shim_gets_the_client_env_and_the_agent_env_goes_only_to_a_private_file", () => {
    const d = fakeDocker();
    const f = dockerFixture(d);
    const wrapped = f.sandbox.wrap({
      argv: ["sh", "-c", "echo hi"],
      cwd: f.repo,
      env: { REVIEW_AGENT_SECRET: "s3cr3t-review" },
      area: f.repo,
    });
    expect(Object.values(wrapped.env)).not.toContain("s3cr3t-review");
    expect(Object.keys(wrapped.env)).not.toContain("REVIEW_AGENT_SECRET");
    expect(wrapped.cwd).toBe(privateHomeFor(f.base, f.repo));
    const at = wrapped.argv.indexOf(SHIM_MARKER);
    expect(at).toBe(2);
    expect(wrapped.argv.slice(at + 1, at + 3)).toEqual(["docker", containerName(f.repo)]);
    const envFile = wrapped.argv[at + 4] as string;
    expect(envFile.startsWith(join(f.base, "sandbox", "docker-env"))).toBe(true);
    expect(readFileSync(envFile, "utf8")).toContain("REVIEW_AGENT_SECRET=s3cr3t-review");
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    // The command is the last of the argv, after the exec's own options.
    expect(wrapped.argv.slice(-3)).toEqual(["sh", "-c", "echo hi"]);
  });

  test("review_docker_makes_the_container_once_and_again_after_release", async () => {
    const d = fakeDocker();
    const f = dockerFixture(d);
    const spec = { argv: ["true"], cwd: f.repo, env: {}, area: f.repo };
    f.sandbox.wrap(spec);
    f.sandbox.wrap(spec);
    expect(d.of("run")).toHaveLength(1);
    expect(d.of("inspect")).toHaveLength(1);
    await f.sandbox.release(f.repo);
    expect(d.of("rm").some((c) => c.includes(containerName(f.repo)))).toBe(true);
    f.sandbox.wrap(spec);
    expect(d.of("inspect")).toHaveLength(2);
    expect(d.of("run")).toHaveLength(2);
  });

  test("review_docker_reuses_a_running_container_of_the_same_config_and_replaces_another", () => {
    const first = fakeDocker();
    const f = dockerFixture(first);
    f.sandbox.wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo });
    const runArgs = first.of("run")[0] ?? [];
    const cfg = runArgs
      .find((a) => a.startsWith("kodel.cfg="))
      ?.slice("kodel.cfg=".length) as string;
    expect(cfg).toMatch(/^[0-9a-f]{12}$/);

    const opts = { run: undefined, platform: "linux" as const, uid: 501, gid: 20 };
    const same = fakeDocker({ inspect: () => ({ code: 0, stdout: `true ${cfg}\n`, stderr: "" }) });
    createDockerSandbox(
      { stateBase: f.base, settings, homeDir: f.home },
      { ...opts, run: same.run },
    ).wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo });
    expect(same.of("run")).toHaveLength(0);
    expect(same.of("rm")).toHaveLength(0);

    const other = fakeDocker({
      inspect: () => ({ code: 0, stdout: "true 000000000000\n", stderr: "" }),
    });
    createDockerSandbox(
      { stateBase: f.base, settings, homeDir: f.home },
      { ...opts, run: other.run },
    ).wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo });
    expect(other.of("rm")).toHaveLength(1);
    expect(other.of("run")).toHaveLength(1);
  });

  test("review_docker_a_container_that_does_not_start_refuses_the_command", () => {
    const d = fakeDocker({ runCode: 125 });
    const f = dockerFixture(d);
    expect(() => f.sandbox.wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo })).toThrow(
      /did not start/,
    );
    // Not taken as ready: the next start tries again.
    expect(() => f.sandbox.wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo })).toThrow(
      /did not start/,
    );
    expect(d.of("run")).toHaveLength(2);
  });

  test("review_docker_endpoint_and_reach_refuse_what_they_cannot_serve", async () => {
    const mac = dockerFixture(fakeDocker(), "darwin");
    expect(mac.sandbox.endpoint(mac.repo)).toEqual({
      listen: "127.0.0.1",
      connect: "host.docker.internal",
    });
    const d = fakeDocker();
    d.run = (args) => {
      d.calls.push([...args]);
      return { code: 0, stdout: "not-an-ip\n", stderr: "" };
    };
    const linux = dockerFixture(d, "linux");
    expect(() => linux.sandbox.endpoint(linux.repo)).toThrow(/address of the host/);
    const reach = linux.sandbox.reach?.bind(linux.sandbox);
    expect(reach).toBeDefined();
    for (const port of [0, -1, 65536, 1.5]) {
      await expect(reach?.(linux.repo, port) ?? Promise.resolve()).rejects.toThrow(/not a port/);
    }
  });

  // Bug (review 2026-12-11): DockerSandbox.policyOf has no main-checkout rule, so .git/hooks and .git/config stay writable; enable with the fix
  test.skip("review_docker_main_checkout_keeps_its_hooks_and_config_read_only", () => {
    const d = fakeDocker();
    const f = dockerFixture(d);
    git(f.repo, "init", "-q");
    f.sandbox.wrap({ argv: ["true"], cwd: f.repo, env: {}, area: f.repo });
    const mounts = d.mounts();
    expect(mounts).toContain(mountOf(join(f.repo, ".git", "hooks"), true));
    expect(mounts).toContain(mountOf(join(f.repo, ".git", "config"), true));
  });

  // Bug (review 2026-12-11): every engine's sign-in folder is mounted writable into every container; enable with the fix
  test.skip("review_docker_mounts_only_the_sign_in_of_the_engine_it_starts", () => {
    const d = fakeDocker();
    const f = dockerFixture(d);
    f.sandbox.wrap({ argv: ["claude"], cwd: f.repo, env: {}, area: f.repo, engine: "claude" });
    const mounts = d.mounts();
    expect(mounts.some((m) => m.includes(engineHomeOf(f.base, "codex")))).toBe(false);
    expect(mounts.some((m) => m.includes(engineHomeOf(f.base, "opencode")))).toBe(false);
  });

  // Bug (review 2026-12-11): the `ready` cache is never checked again, so a container removed outside (sweep) is not made again until restart; enable with the fix
  test.skip("review_docker_a_container_removed_outside_is_made_again", () => {
    const d = fakeDocker();
    const f = dockerFixture(d);
    const spec = { argv: ["true"], cwd: f.repo, env: {}, area: f.repo };
    f.sandbox.wrap(spec);
    // `docker rm` by the sweep, or by a person: the fake answers `inspect` with "No such object" again.
    f.sandbox.wrap(spec);
    expect(d.of("run")).toHaveLength(2);
  });
});

describe("review docker backend detection", () => {
  const answer =
    (probe: DockerRunResult, image: DockerRunResult = { code: 0, stdout: "[]", stderr: "" }) =>
    (args: readonly string[]): DockerRunResult => {
      if (args[0] === "version") return { code: 0, stdout: "27.0.0\n", stderr: "" };
      if (args[0] === "image") return image;
      return probe;
    };

  test("review_docker_detect_fails_closed_on_a_missing_image_or_tool", () => {
    expect(
      detectDockerBackend(settings, {
        run: answer({ code: 0, stdout: "", stderr: "" }, { code: 1, stdout: "", stderr: "" }),
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("not on this machine") });
    expect(
      detectDockerBackend(settings, {
        run: answer({ code: 0, stdout: "MISSING:kill\nMISSING:tr\n", stderr: "" }),
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("lacks kill, tr") });
    expect(
      detectDockerBackend(settings, {
        run: answer({ code: 127, stdout: "", stderr: "exec: sh: not found" }),
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("cannot run a shell") });
    expect(
      detectDockerBackend(
        { ...settings, image: "--privileged" },
        { run: answer({ code: 0, stdout: "", stderr: "" }) },
      ),
    ).toMatchObject({ ok: false });
    const ok = detectDockerBackend(settings, {
      run: answer({ code: 0, stdout: "OPTIONAL:git\n", stderr: "" }),
    });
    expect(ok).toMatchObject({ ok: true, kind: "docker", serverVersion: "27.0.0" });
    expect(ok.ok ? ok.warnings : []).toEqual(["the image kodel/agent:1 has no git"]);
  });

  // Bug (review 2026-12-11): the probe does not look for node, which `reach` needs inside the container; enable with the fix
  test.skip("review_docker_detect_names_an_image_without_node", () => {
    const calls: string[][] = [];
    const run = (args: readonly string[]): DockerRunResult => {
      calls.push([...args]);
      if (args[0] === "version") return { code: 0, stdout: "27.0.0\n", stderr: "" };
      if (args[0] === "image") return { code: 0, stdout: "[]", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    detectDockerBackend(settings, { run });
    const script = calls.find((c) => c[0] === "run")?.at(-1) ?? "";
    expect(script).toMatch(/\bnode\b/);
  });
});

describe("review git grant of a worktree", () => {
  const twoRuns = () => {
    const f = fixture();
    committedRepo(f.repo);
    const wt1 = join(f.repo, ".kodel", "worktrees", "r1");
    const wt2 = join(f.repo, ".kodel", "worktrees", "r2");
    git(f.repo, "worktree", "add", "-q", "-b", "kodel/r1", wt1);
    git(f.repo, "worktree", "add", "-q", "-b", "kodel/r2", wt2);
    return { ...f, wt1, wt2, dotGit: join(f.repo, ".git") };
  };

  test("review_git_grant_never_opens_refs_heads_head_or_the_other_worktrees_folder", () => {
    const f = twoRuns();
    const access = gitAccessOf(f.wt1);
    expect(access.write).toContain(join(f.dotGit, "worktrees", "r1"));
    expect(access.write).not.toContain(join(f.dotGit, "worktrees", "r2"));
    expect(access.write).not.toContain(join(f.dotGit, "refs", "heads"));
    expect(access.write).not.toContain(join(f.dotGit, "refs"));
    expect(access.write).not.toContain(f.dotGit);
    expect(access.write.some((p) => p === join(f.dotGit, "HEAD"))).toBe(false);
  });

  test("review_git_grant_of_a_branch_at_the_top_of_refs_heads_opens_no_refs", () => {
    const f = fixture();
    committedRepo(f.repo);
    const wt = join(f.repo, ".kodel", "worktrees", "top");
    git(f.repo, "worktree", "add", "-q", "-b", "top", wt);
    const access = gitAccessOf(wt);
    expect(access.write.some((p) => p.startsWith(join(f.repo, ".git", "refs")))).toBe(false);
    expect(access.write.some((p) => p.startsWith(join(f.repo, ".git", "logs")))).toBe(false);
  });

  // Bug (review 2026-12-11): the grant writes dirname(ref), so a run can rewrite the branch of another run (refs/heads/kodel/<other>); enable with the fix
  test.skip("review_git_grant_leaves_the_branch_of_another_run_closed", () => {
    const f = twoRuns();
    const access = gitAccessOf(f.wt1);
    const sibling = join(f.dotGit, "refs", "heads", "kodel", "r2");
    const siblingLog = join(f.dotGit, "logs", "refs", "heads", "kodel", "r2");
    const opens = (path: string) =>
      access.write.some((w) => path === w || path.startsWith(`${w}/`));
    expect(opens(sibling)).toBe(false);
    expect(opens(siblingLog)).toBe(false);
  });
});

describe("review bwrap and Seatbelt hardening", () => {
  const linuxPolicy = () => {
    const f = fixture();
    const area = join(f.repo, ".kodel", "worktrees", "r1");
    mkdirSync(area, { recursive: true });
    const policy = buildDiskPolicy({
      platform: "linux",
      stateBase: f.base,
      homeDir: f.home,
      area,
      checkout: f.repo,
      gitWrite: [],
    });
    return { ...f, area, policy };
  };

  test("review_bwrap_mounts_the_checkout_before_the_area_inside_it", () => {
    const f = linuxPolicy();
    const argv = buildBwrapArgv(f.policy, { argv: ["true"], cwd: f.area });
    const before = argv.slice(0, argv.indexOf("--"));
    const checkoutAt = before.findIndex(
      (a, i) => a === f.repo && before[i - 1] === "--ro-bind-try",
    );
    const areaAt = before.findIndex((a, i) => a === f.area && before[i - 1] === "--bind-try");
    expect(checkoutAt).toBeGreaterThan(0);
    expect(areaAt).toBeGreaterThan(checkoutAt);
    // The masks come before any opened folder, so a state base inside a system folder stays hidden.
    const firstOpened = before.indexOf("--bind-try");
    expect(firstOpened).toBeGreaterThan(0);
    for (const d of f.policy.maskDirs) {
      const maskAt = before.findIndex((a, i) => a === d && before[i - 1] === "--tmpfs");
      expect(maskAt).toBeGreaterThan(0);
      expect(maskAt).toBeLessThan(firstOpened);
    }
  });

  test("review_bwrap_proc_mode_picks_a_fresh_proc_or_binds_the_hosts", () => {
    const f = linuxPolicy();
    const proc = bwrapBaseArgs(f.policy, "proc");
    expect(proc.join(" ")).toContain("--proc /proc");
    expect(proc.join(" ")).not.toContain("--ro-bind /proc /proc");
    const bind = bwrapBaseArgs(f.policy, "bind");
    expect(bind.join(" ")).toContain("--ro-bind /proc /proc");
  });

  // Bug (review 2026-12-11): bwrap shares the host's PID namespace and /proc (and has no --new-session), so /proc/<pid>/root of the node is readable; enable with the fix
  test.skip("review_bwrap_isolates_pids_ipc_and_the_terminal", () => {
    const f = linuxPolicy();
    const args = bwrapBaseArgs(f.policy);
    for (const flag of ["--unshare-pid", "--unshare-ipc", "--new-session"]) {
      expect(args).toContain(flag);
    }
  });

  // Bug (review 2026-12-11): when only `--ro-bind /proc /proc` works, detect still accepts bwrap instead of failing closed; enable with the fix
  test.skip("review_bwrap_detect_refuses_a_machine_where_only_the_hosts_proc_can_be_mounted", () => {
    const state = detectDiskBackend({
      platform: "linux",
      probe: (_cmd, args) => ({ ok: args.includes("--ro-bind"), stderr: "" }),
    });
    expect(state.ok).toBe(false);
  });

  test("review_detect_on_linux_falls_back_to_bind_and_says_so", () => {
    const tried: string[][] = [];
    const state = detectDiskBackend({
      platform: "linux",
      probe: (_cmd, args) => {
        tried.push(args);
        return { ok: args.includes("--ro-bind"), stderr: "" };
      },
    });
    expect(state).toEqual({ ok: true, kind: "bwrap", platform: "linux", procMode: "bind" });
    expect(tried.length).toBe(3);
    expect(
      detectDiskBackend({ platform: "win32", probe: () => ({ ok: true, stderr: "" }) }),
    ).toMatchObject({ ok: false });
    expect(
      detectDiskBackend({
        platform: "darwin",
        probe: () => ({ ok: false, stderr: "sandbox_apply: Operation not permitted" }),
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("cannot apply a profile") });
  });

  test("review_seatbelt_reopens_only_after_closing_and_closes_sockets_last", () => {
    const f = fixture();
    const policy = buildDiskPolicy({
      platform: "darwin",
      stateBase: f.base,
      homeDir: f.home,
      area: f.repo,
    });
    const lines = buildSeatbeltProfile(policy).split("\n");
    const at = (prefix: string) => lines.findIndex((l) => l.startsWith(prefix));
    expect(at("(allow default)")).toBe(1);
    expect(at("(deny file-write*)")).toBeGreaterThan(at("(allow default)"));
    expect(at("(deny file-read*")).toBeGreaterThan(at("(deny file-write*)"));
    expect(at("(allow file-read* file-write*")).toBeGreaterThan(at("(deny file-read*"));
    expect(at("(deny network-outbound (remote unix-socket))")).toBeGreaterThan(
      at("(allow file-read* file-write*"),
    );
    expect(lines).toContain("(deny lsopen)");
    // `/dev/ttys*` (another terminal of the person) is not opened for writing.
    expect(lines.join("\n")).not.toContain("/dev/ttys");
  });

  // Bug (review 2026-12-11): `(allow default)` leaves job-creation open, so `launchctl submit` starts a job outside the profile; enable with the fix
  test.skip("review_seatbelt_closes_launchd_job_creation", () => {
    const f = fixture();
    const profile = buildSeatbeltProfile(
      buildDiskPolicy({ platform: "darwin", stateBase: f.base, homeDir: f.home, area: f.repo }),
    );
    expect(profile).toContain("(deny job-creation)");
  });
});

describe("review sweep of what a sandbox leaves", () => {
  const homes = (base: string) => join(base, PRIVATE_HOMES);
  const makeHome = (base: string, name: string, marker?: string) => {
    const dir = join(homes(base), name);
    mkdirSync(dir, { recursive: true });
    if (marker !== undefined) writeFileSync(join(dir, AREA_MARKER), marker);
    return dir;
  };

  test("review_sweep_keeps_a_young_unmarked_home_and_removes_an_old_one", () => {
    const f = fixture();
    const young = makeHome(f.base, "young");
    const old = makeHome(f.base, "old");
    const now = Date.now();
    const twoHoursAgo = (now - 2 * 60 * 60_000) / 1000;
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    const empty = makeHome(f.base, "empty-marker", "\n");
    expect(sweepPrivateHomes(f.base, now)).toBe(2);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
    // An empty marker names no area: removed at once, whatever its age.
    expect(existsSync(empty)).toBe(false);
  });

  // Bug (review 2026-12-11): an agent can keep its private home forever by writing any existing path (`/`) into `.area`; enable with the fix
  test.skip("review_sweep_does_not_trust_an_area_marker_the_agent_rewrote", () => {
    const f = fixture();
    const gone = join(f.home, "code", "gone");
    const dir = join(homes(f.base), privateHomeFor(f.base, gone).split("/").at(-1) as string);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, AREA_MARKER), "/\n");
    sweepPrivateHomes(f.base);
    expect(existsSync(dir)).toBe(false);
  });

  test("review_sweep_removes_only_env_files_older_than_a_minute", () => {
    const f = fixture();
    const dir = join(f.base, "sandbox", "docker-env");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "fresh.env"), "A=1\n");
    writeFileSync(join(dir, "stale.env"), "A=1\n");
    const now = Date.now();
    const old = (now - 5 * 60_000) / 1000;
    utimesSync(join(dir, "stale.env"), old, old);
    expect(sweepDockerEnvFiles(f.base, now)).toBe(1);
    expect(existsSync(join(dir, "fresh.env"))).toBe(true);
    expect(existsSync(join(dir, "stale.env"))).toBe(false);
  });

  test("review_sweep_removes_a_container_only_when_it_runs_nothing_but_its_sleep", () => {
    const f = fixture();
    const table: Record<string, { running: boolean; top?: DockerRunResult }> = {
      "kodel-area-busy": {
        running: true,
        top: { code: 0, stdout: "PID ARGS\n1 sleep 3600\n7 claude -p\n", stderr: "" },
      },
      "kodel-area-idle": {
        running: true,
        top: {
          code: 0,
          stdout: "PID ARGS\n1 /sbin/docker-init -- sh -c trap x\n9 sleep 3600\n",
          stderr: "",
        },
      },
      "kodel-area-mute": { running: true, top: { code: 1, stdout: "", stderr: "err" } },
      "kodel-area-stopped": { running: false },
    };
    const removed: string[] = [];
    const run = (args: readonly string[]): DockerRunResult => {
      const name = args[args.length - 1] as string;
      if (args[0] === "ps") {
        expect(args.join(" ")).toContain("label=kodel.node=");
        return { code: 0, stdout: `${Object.keys(table).join("\n")}\n`, stderr: "" };
      }
      if (args[0] === "inspect") {
        return { code: 0, stdout: `${table[name]?.running ? "true" : "false"}\n`, stderr: "" };
      }
      if (args[0] === "top")
        return table[args[1] as string]?.top ?? { code: 1, stdout: "", stderr: "" };
      if (args[0] === "rm") {
        removed.push(name);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    expect(sweepDockerContainers(f.base, { run })).toBe(2);
    expect(removed.sort()).toEqual(["kodel-area-idle", "kodel-area-stopped"]);
  });

  test("review_sweep_of_containers_does_nothing_when_docker_cannot_list", () => {
    const f = fixture();
    const calls: string[][] = [];
    const run = (args: readonly string[]): DockerRunResult => {
      calls.push([...args]);
      return { code: 1, stdout: "", stderr: "no daemon" };
    };
    expect(sweepDockerContainers(f.base, { run })).toBe(0);
    expect(calls.map((c) => c[0])).toEqual(["ps"]);
  });
});

describe("review environment of a session child", () => {
  afterEach(() => {
    setWithheldVariables([]);
    setSuppliedVariables([]);
  });

  test("review_session_env_drops_kodel_and_window_variables_and_forces_the_engine_flag", () => {
    const env = sessionEnv({ KODEL_ENGINE: "0", KODEL_SANDBOX: "none", EXTRA: "1" }, true, {
      PATH: "/bin",
      KODEL_STATE_BASE: "/x",
      TMUX: "/tmp/tmux",
      VSCODE_PID: "1",
      TERM_PROGRAM: "iTerm",
    });
    expect(env).toEqual({ PATH: "/bin", EXTRA: "1", KODEL_ENGINE: "1" });
  });

  test("review_session_env_withholds_a_plugin_variable_outside_its_project", () => {
    setWithheldVariables([{ name: "PLUGIN_TOKEN", passUnder: ["/w/proj"] }]);
    const base = { PATH: "/bin", PLUGIN_TOKEN: "t" };
    expect(sessionEnv(undefined, true, base, "/w/proj/sub").PLUGIN_TOKEN).toBe("t");
    expect(sessionEnv(undefined, true, base, "/w/project-b").PLUGIN_TOKEN).toBeUndefined();
    expect(sessionEnv(undefined, true, base, undefined).PLUGIN_TOKEN).toBeUndefined();
    expect(withheldIn("/w/proj")).toEqual(new Set());
    expect(withheldIn("/w/projX")).toEqual(new Set(["PLUGIN_TOKEN"]));
  });

  test("review_session_env_passes_a_project_secret_only_under_its_root_and_names_it", () => {
    setSuppliedVariables([
      { name: "API_KEY", root: "/w/a", value: "outer" },
      { name: "API_KEY", root: "/w/a/inner", value: "inner" },
      { name: "KODEL_X", root: "/w/a", value: "never" },
      { name: "EMPTY", root: "/w/a", value: "" },
    ]);
    expect(suppliedIn("/w/a/inner/x")).toEqual({ API_KEY: "inner" });
    expect(suppliedIn("/w/a/b")).toEqual({ API_KEY: "outer" });
    expect(suppliedIn("/w/ab")).toEqual({});
    expect(suppliedIn(undefined)).toEqual({});
    const env = sessionEnv(undefined, false, {}, "/w/a/b");
    expect(env).toEqual({ API_KEY: "outer", [SECRET_NAMES_ENV]: "API_KEY", KODEL_ENGINE: "1" });
    // A spec that sets the same name with another value: the name is no longer one of the secrets.
    expect(sessionEnv({ API_KEY: "mine" }, false, {}, "/w/a/b")[SECRET_NAMES_ENV]).toBeUndefined();
  });

  // Bug (review 2026-12-11): the folder is compared as a raw prefix, so `/w/a/../b` counts as inside `/w/a`; enable with the fix
  test.skip("review_session_env_canonicalizes_the_folder_before_comparing", () => {
    setSuppliedVariables([{ name: "API_KEY", root: "/w/a", value: "secret" }]);
    expect(suppliedIn("/w/a/../b")).toEqual({});
    setWithheldVariables([{ name: "PLUGIN_TOKEN", passUnder: ["/w/a"] }]);
    expect(withheldIn("/w/a/../b").has("PLUGIN_TOKEN")).toBe(true);
  });
});

describe("review push of a run's branch", () => {
  test("review_push_turns_hooks_off_and_scopes_the_token_to_github", () => {
    const c = pushCommand({
      branch: "kodel/r1",
      pushUrl: "https://github.com/acme/app.git",
      token: "ghs_review",
    });
    expect(c.args).toContain(`core.hooksPath=${devNull}`);
    expect(c.args).toContain("credential.helper=");
    expect(c.args.some((a) => a.startsWith("credential.https://github.com.helper="))).toBe(true);
    expect(c.args.at(-1)).toBe("HEAD:refs/heads/kodel/r1");
    expect(c.args.join(" ")).not.toContain("ghs_review");
    // The token goes only in the environment, to the helper scoped to github.com.
    expect(c.env[PUSH_TOKEN_ENV]).toBe("ghs_review");
    expect(c.env.GIT_TERMINAL_PROMPT).toBe("0");
    for (const pushUrl of ["git@github.com:acme/app.git", "https://gitlab.com/acme/app.git"]) {
      const other = pushCommand({ branch: "b", pushUrl, token: "t" });
      expect(Object.values(other.env)).not.toContain("t");
      expect(other.args.some((a) => a.startsWith("credential."))).toBe(false);
    }
  });

  // Bug (review 2026-12-11): the push that carries the token is not run with HARDENED_GIT (protocol.ext, submodules, proxy and TLS of the repository's config); enable with the fix
  test.skip("review_push_with_a_token_is_hardened", () => {
    const c = pushCommand({
      branch: "kodel/r1",
      pushUrl: "https://github.com/acme/app.git",
      token: "ghs_review",
    });
    for (let i = 0; i < HARDENED_GIT.length; i += 2) {
      expect(c.args).toContain(HARDENED_GIT[i + 1] as string);
    }
    expect(c.args).toContain("http.sslVerify=true");
  });
});
