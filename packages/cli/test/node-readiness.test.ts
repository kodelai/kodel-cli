/**
 * Whether a node can work on its own (stage 2, task 2.2; `docs/daemon.md`, "On a server"): the machine, the engines
 * (installed, signed in), and each project (git reaches origin, its folder is trusted, an agent can start), each line
 * with what to do on the node's machine; never what a program printed. And the route: every paired device, a remote
 * one too, may read it; an MCP token may not.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginPlace } from "@kodel-ai/local";
import type { EngineView, NodeReadiness, ReadinessItem } from "@kodel-ai/node-client";
import type { Exec } from "../src/claude-worker";
import type { GitAnswer, GitRun } from "../src/node/project-admin";
import {
  checkReadiness,
  createReadiness,
  type ReadinessOptions,
  type ReadinessProject,
  shownAddress,
} from "../src/node/readiness";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest } from "../src/web/handler";
import { sourceOf } from "./web-source";

const ok = (stdout = ""): GitAnswer => ({ kind: "exit", code: 0, stdout, stderr: "" });
const failed = (stderr: string, code = 128): GitAnswer => ({
  kind: "exit",
  code,
  stdout: "",
  stderr,
});

/** git: its version, origin's address, and what ls-remote answers. */
function fakeGit(answers: {
  version?: GitAnswer;
  remote?: GitAnswer;
  reach?: GitAnswer;
}): GitRun & { envs: (Record<string, string> | undefined)[] } {
  const envs: (Record<string, string> | undefined)[] = [];
  const run = async (args: string[], _cwd: string, _t: number, env?: Record<string, string>) => {
    if (args[0] === "--version") return answers.version ?? ok("git version 2.43.0\n");
    if (args[0] === "remote") return answers.remote ?? ok("git@github.com:acme/app.git\n");
    envs.push(env);
    return answers.reach ?? ok("abc\tHEAD\n");
  };
  return Object.assign(run, { envs });
}

const CLAUDE: EngineView = {
  name: "claude",
  found: true,
  path: "/usr/bin/claude",
  version: "2.1.335",
};
const NO_CODEX: EngineView = { name: "codex", found: false, problem: "not on PATH" };

/** claude's sign-in probe answers `loggedIn`; anything else run is a failure of the test. */
const authExec =
  (loggedIn: boolean | "silent"): Exec =>
  async (file, args) => {
    expect(file).toBe("claude");
    expect(args).toEqual(["auth", "status", "--json"]);
    return {
      stdout: loggedIn === "silent" ? "" : JSON.stringify({ loggedIn, email: "me@example.com" }),
      stderr: "",
      code: 0,
    };
  };

const project = (
  id: string,
  over: Partial<{ trusted: boolean; preflight: { ok: true } | { ok: false; reason: string } }> = {},
): ReadinessProject => ({
  id,
  open: async () => ({
    root: `/srv/${id}`,
    worktreesDir: `/srv/${id}/.kodel/worktrees`,
    preflight: async () => over.preflight ?? { ok: true },
  }),
});

const HOME = "/home/kodel";
function options(over: Partial<ReadinessOptions> = {}): ReadinessOptions {
  return {
    platform: "linux",
    environment: { HOME, PATH: "/usr/bin" },
    projects: async () => [project("app")],
    probe: async () => [CLAUDE, NO_CODEX],
    exec: authExec(true),
    git: fakeGit({}),
    readText: async () =>
      JSON.stringify({ projects: { "/srv": { hasTrustDialogAccepted: true } } }),
    now: () => 1_000,
    ...over,
  };
}

const items = (r: NodeReadiness): ReadinessItem[] => r.groups.flatMap((g) => g.items);
const byId = (r: NodeReadiness, id: string) => items(r).find((i) => i.id === id);

describe("the readiness of a node", () => {
  test("task_fhxb_server_node_an_engine_too_old_for_a_background_agent_is_a_problem", async () => {
    const r = await checkReadiness(
      options({ probe: async () => [{ ...CLAUDE, version: "2.1.259" }, NO_CODEX] }),
    );
    expect(r.ready).toBe(false);
    expect(byId(r, "engine:claude")).toMatchObject({
      state: "problem",
      value: "2.1.259: older than 2.1.332, which a background agent needs",
      fix: "on the node: `claude update`",
    });
  });

  test("server_node_ready_when_git_an_engine_and_every_project_hold", async () => {
    const r = await checkReadiness(options());
    expect(r.ready).toBe(true);
    expect(r.groups.map((g) => g.title)).toEqual(["This machine", "Engines", "app"]);
    expect(byId(r, "git")).toMatchObject({ state: "ok", value: "2.43.0" });
    expect(byId(r, "engine:claude")).toMatchObject({ state: "ok", value: "2.1.335" });
    expect(byId(r, "signed_in:claude")?.state).toBe("ok");
    // An engine that is not installed is not set up, not a problem.
    expect(byId(r, "engine:codex")).toMatchObject({ state: "off", value: "not installed" });
    expect(byId(r, "signed_in:codex")).toBeUndefined();
    expect(byId(r, "repo:app")).toMatchObject({
      state: "ok",
      value: "git@github.com:acme/app.git",
    });
    expect(byId(r, "trust:app:claude")?.state).toBe("ok");
    expect(byId(r, "start:app")?.state).toBe("ok");
    expect(r.checked_at).toBe(1_000);
  });

  test("server_node_signed_out_engine_is_a_problem_with_its_login_and_never_its_account", async () => {
    const r = await checkReadiness(options({ exec: authExec(false) }));
    expect(r.ready).toBe(false);
    const signedIn = byId(r, "signed_in:claude");
    expect(signedIn?.state).toBe("problem");
    expect(signedIn?.fix).toContain("claude auth login");
    // No engine can start an agent: said once, on its own line.
    expect(byId(r, "engine:any")?.state).toBe("problem");
    expect(JSON.stringify(r)).not.toContain("me@example.com");
  });

  test("server_node_engine_that_does_not_say_is_unknown_and_not_a_problem", async () => {
    const r = await checkReadiness(options({ exec: authExec("silent") }));
    expect(byId(r, "signed_in:claude")?.state).toBe("unknown");
    expect(byId(r, "engine:any")).toBeUndefined();
    expect(r.ready).toBe(true);
  });

  test("server_node_no_engine_installed_and_no_git_are_problems", async () => {
    const r = await checkReadiness(
      options({
        probe: async () => [NO_CODEX],
        git: fakeGit({ version: { kind: "missing" }, remote: { kind: "missing" } }),
      }),
    );
    expect(byId(r, "git")?.state).toBe("problem");
    expect(byId(r, "engine:any")?.state).toBe("problem");
    expect(byId(r, "repo:app")?.state).toBe("problem");
    expect(r.ready).toBe(false);
  });

  test("server_node_git_reach_asks_for_nothing_and_says_kodels_words", async () => {
    const git = fakeGit({
      remote: ok("https://bot:ghp_secret123@github.com/acme/app.git\n"),
      reach: failed(
        "remote: Invalid username or password.\nfatal: Authentication failed for 'https://bot:ghp_secret123@github.com/acme/app.git/'",
      ),
    });
    const r = await checkReadiness(options({ git }));
    const repo = byId(r, "repo:app");
    expect(repo?.state).toBe("problem");
    expect(repo?.value).toBe("https://github.com/acme/app.git: git could not sign in");
    expect(repo?.fix).toContain("deploy key");
    expect(JSON.stringify(r)).not.toContain("ghp_secret123");
    expect(JSON.stringify(r)).not.toContain("Invalid username");
    // No prompt can wait for a person who is not there.
    expect(git.envs[0]).toMatchObject({ GIT_TERMINAL_PROMPT: "0" });
    expect(git.envs[0]?.GIT_SSH_COMMAND).toContain("BatchMode=yes");
  });

  test("server_node_git_reach_names_an_unreachable_host_a_missing_repository_and_a_timeout", async () => {
    const reached = async (reach: GitAnswer) =>
      byId(await checkReadiness(options({ git: fakeGit({ reach }) })), "repo:app");
    expect(
      (await reached(failed("fatal: unable to access: Could not resolve host")))?.value,
    ).toContain("could not reach the host");
    expect((await reached(failed("ERROR: Repository not found.")))?.value).toContain(
      "no repository there",
    );
    expect((await reached({ kind: "timeout" }))?.value).toContain("did not answer");
    // An empty repository answers with 2: it is reached.
    expect((await reached(failed("", 2)))?.state).toBe("ok");
  });

  test("server_node_project_without_origin_is_unknown_not_a_problem", async () => {
    const r = await checkReadiness(
      options({ git: fakeGit({ remote: failed("error: No such remote 'origin'", 2) }) }),
    );
    expect(byId(r, "repo:app")).toMatchObject({
      state: "unknown",
      value: "the project has no remote named origin",
    });
    expect(r.ready).toBe(true);
  });

  test("server_node_untrusted_folder_is_unknown_and_a_refused_start_is_a_problem", async () => {
    const r = await checkReadiness(
      options({
        readText: async () => JSON.stringify({ projects: {} }),
        projects: async () => [
          project("app", {
            preflight: { ok: false, reason: "claude is not signed in (claude auth status)" },
          }),
        ],
      }),
    );
    const trust = byId(r, "trust:app:claude");
    expect(trust?.state).toBe("unknown");
    expect(trust?.value).toContain("would ask first");
    expect(trust?.fix).toContain("start `claude` in /srv/app once");
    expect(byId(r, "start:app")).toMatchObject({
      state: "problem",
      value: "claude is not signed in (claude auth status)",
    });
    expect(byId(r, "start:app")?.fix).toContain("kodel --root /srv/app agent doctor");
    expect(r.ready).toBe(false);
  });

  test("server_node_project_that_does_not_open_is_one_problem_and_the_others_go_on", async () => {
    const broken: ReadinessProject = {
      id: "gone",
      open: async () => {
        throw new Error("the folder /srv/gone is gone");
      },
    };
    const r = await checkReadiness(options({ projects: async () => [broken, project("app")] }));
    const gone = r.groups.find((g) => g.project === "gone");
    expect(gone?.items).toHaveLength(1);
    expect(gone?.items[0]).toMatchObject({
      state: "problem",
      value: "the folder /srv/gone is gone",
    });
    expect(byId(r, "start:app")?.state).toBe("ok");
  });

  test("psbc_a_secret_near_or_past_its_end_is_a_row_of_its_project", async () => {
    const state = await mkdtemp(join(tmpdir(), "kodel-ready-secrets-"));
    const root = await mkdtemp(join(tmpdir(), "kodel-ready-root-"));
    try {
      const environment = { HOME, PATH: "/usr/bin", KODEL_STATE_DIR: state };
      const place = await pluginPlace(root, environment);
      const day = 24 * 60 * 60 * 1000;
      const now = 100 * day;
      await place.secrets.set("OLD_TOKEN", {
        value: "v1-old-value",
        expires_at: now - day,
        by: "local",
        at: 1,
      });
      await place.secrets.set("SOON_TOKEN", {
        value: "v2-soon-value",
        expires_at: now + 3 * day,
        by: "local",
        at: 1,
      });
      await place.secrets.set("FAR_TOKEN", {
        value: "v3-far-value",
        expires_at: now + 90 * day,
        by: "local",
        at: 1,
      });
      await place.secrets.set("NO_END", { value: "v4-no-end-value", by: "local", at: 1 });
      const open: ReadinessProject = {
        id: "app",
        open: async () => ({
          root,
          worktreesDir: join(root, ".kodel/worktrees"),
          preflight: async () => ({ ok: true }),
        }),
      };
      const r = await checkReadiness(
        options({ environment, now: () => now, projects: async () => [open] }),
      );
      expect(byId(r, "secret:app:OLD_TOKEN")).toMatchObject({ state: "problem" });
      expect(byId(r, "secret:app:OLD_TOKEN")?.value).toContain("expired on");
      expect(byId(r, "secret:app:SOON_TOKEN")).toMatchObject({ state: "unknown" });
      expect(byId(r, "secret:app:FAR_TOKEN")).toBeUndefined();
      expect(byId(r, "secret:app:NO_END")).toBeUndefined();
      for (const v of ["v1-old-value", "v2-soon-value", "v3-far-value", "v4-no-end-value"]) {
        expect(JSON.stringify(r)).not.toContain(v);
      }
      expect(r.ready).toBe(false);
    } finally {
      await rm(state, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

  test("server_node_windows_runs_no_agents", async () => {
    let probed = false;
    const r = await checkReadiness(
      options({
        platform: "win32",
        probe: async () => {
          probed = true;
          return [CLAUDE];
        },
      }),
    );
    expect(byId(r, "platform")?.state).toBe("problem");
    expect(probed).toBe(false);
    expect(byId(r, "start:app")).toBeUndefined();
  });

  test("server_node_one_check_at_a_time_and_an_answer_kept_ten_seconds", async () => {
    let clock = 1_000;
    let runs = 0;
    const readiness = createReadiness(
      options({
        now: () => clock,
        probe: async () => {
          runs++;
          return [CLAUDE];
        },
      }),
    );
    const [a, b] = await Promise.all([readiness.check(), readiness.check()]);
    expect(a).toBe(b);
    expect(runs).toBe(1);
    clock += 5_000;
    await readiness.check();
    expect(runs).toBe(1);
    clock += 6_000;
    await readiness.check();
    expect(runs).toBe(2);
  });

  test("e2e_left_10_the_check_is_served_a_group_at_a_time_and_a_slow_project_holds_back_no_other", async () => {
    let release: () => void = () => undefined;
    const slow: ReadinessProject = {
      id: "slow",
      open: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              root: "/srv/slow",
              worktreesDir: "/srv/slow/.kodel/worktrees",
              preflight: async () => ({ ok: true }),
            });
        }),
    };
    let probes = 0;
    const readiness = createReadiness(
      options({
        projects: async () => [project("app"), slow],
        probe: async () => {
          probes++;
          return [CLAUDE];
        },
      }),
    );
    const machine = await readiness.machine();
    expect(machine.projects).toEqual(["app", "slow"]);
    expect(machine.groups.map((g) => g.project)).toEqual(machine.groups.map(() => undefined));
    // The slow project's group is still checked while the other one answers.
    const late = readiness.project("slow");
    const app = await readiness.project("app");
    expect(app?.project).toBe("app");
    expect(app?.items.some((i) => i.id === "start:app")).toBe(true);
    release();
    expect((await late)?.project).toBe("slow");
    expect(await readiness.project("nowhere")).toBeUndefined();
    // The engines are probed once for the machine and every project.
    expect(probes).toBe(1);
  });

  test("server_node_shown_address_drops_a_user_and_password_but_keeps_an_ssh_login", () => {
    expect(shownAddress("https://u:p@host/a.git")).toBe("https://host/a.git");
    expect(shownAddress("https://token@host/a.git\n")).toBe("https://host/a.git");
    expect(shownAddress("git@github.com:acme/app.git")).toBe("git@github.com:acme/app.git");
    expect(shownAddress("ssh://git@host/a.git")).toBe("ssh://host/a.git");
  });
});

describe("the route", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kodel-readiness-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const req = (headers: Record<string, string>): WebRequest => ({
    method: "GET",
    path: "/v1/node/readiness",
    query: new URLSearchParams(),
    headers: { host: "node.example:4317", ...headers },
    ip: "203.0.113.7",
    peer: "203.0.113.7",
  });

  async function node(readiness?: { check(): Promise<NodeReadiness> }) {
    const devices = new DeviceStore(join(dir, "web"));
    const handler = createHandler({
      source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
      devices,
      assets: { html: "", js: "", css: "" },
      secureCookie: true,
      audit: () => undefined,
      remoteUrl: true,
      ...(readiness === undefined ? {} : { readiness }),
    });
    const paired = await devices.redeemPairing((await devices.createPairing()).code, "laptop");
    if (!paired) throw new Error("the pairing failed");
    return { handler, credential: paired.credential };
  }

  test("server_node_readiness_reaches_a_remote_paired_device_only", async () => {
    const answer: NodeReadiness = { ready: true, checked_at: 1, groups: [] };
    const { handler, credential } = await node({ check: async () => answer });
    const read = await handler.handle(req({ authorization: `Bearer ${credential}` }));
    expect(read.status).toBe(200);
    expect(JSON.parse(String(read.body))).toEqual({ ok: true, readiness: answer });
    expect((await handler.handle(req({}))).status).toBe(401);
    expect((await handler.handle(req({ authorization: "Bearer kodel_notadevice" }))).status).toBe(
      401,
    );
  });

  test("server_node_readiness_is_not_found_where_the_node_does_not_check", async () => {
    const { handler, credential } = await node();
    const read = await handler.handle(req({ authorization: `Bearer ${credential}` }));
    expect(read.status).toBe(404);
  });
});
