/**
 * The agent of a session a person starts by hand (the web UI's Worker mode): what the launcher gives it. The server of
 * its kodel tools is the worker role's, with no decision tool and no run; the deny rules of its engine are the ones
 * every worker has; nobody wakes it; the first message is the person's. The checks before a start are the ones the
 * agent of a run meets.
 */
import { describe, expect, test } from "bun:test";
import {
  DECISION_TOOLS,
  ROLE_TOOLS,
  SessionError,
  type SessionListEntry,
} from "@kodel-ai/pipeline-core";
import { HISTORY_TOOLS, TOOLS } from "@kodel-ai/pipeline-core/mcp";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import { AGENT_PROFILES } from "../src/agent-profiles";
import type { Exec } from "../src/claude-worker";
import type { StartSessionInput } from "../src/worker-launcher";
import {
  createSessionWorkerLauncher,
  type SessionLauncherDeps,
} from "../src/worker-launcher-session";

const ROOT = "/proj";
const BASE = "/home/u/.kodel";
const SERVED = [...TOOLS.map((t) => t.name), ...HISTORY_TOOLS.map((t) => t.name)];
const ENV: Record<string, string | undefined> = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/u",
  CLAUDE_CONFIG_DIR: "/home/u/.claude",
  ANTHROPIC_API_KEY: "sk-ant-test",
  KODEL_STATE_DIR: "/home/u/state",
};

const exec =
  (loggedIn = true): Exec =>
  async () => ({
    stdout: JSON.stringify({ loggedIn, authMethod: "oauth" }),
    stderr: "",
    code: 0,
  });

function deps(adapter: ScriptedSessionAdapter, over: Partial<SessionLauncherDeps> = {}) {
  return {
    adapter,
    self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
    root: ROOT,
    stateBase: BASE,
    environment: ENV,
    rules: [],
    servedTools: SERVED,
    which: async () => "/usr/bin/engine",
    exec: exec(),
    platform: "darwin",
    clock: () => 1_000,
    uuid: () => "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c",
    ...over,
  } satisfies SessionLauncherDeps;
}

const input = (over: Partial<StartSessionInput> = {}): StartSessionInput => ({
  wid: "w0abcdef1",
  workdir: "/proj/.kodel/worktrees/w0abcdef1",
  text: "fix the login timeout",
  engine: "claude",
  settings: { worker: "sdk" },
  worker: { task: "T-1", title: "fix the login timeout", branch: "kodel/w0abcdef1", shared: false },
  ...over,
});

describe("a session started by hand", () => {
  test("wrk_session_serves_worker_role_without_run", async () => {
    const adapter = new ScriptedSessionAdapter();
    const started = await createSessionWorkerLauncher(deps(adapter)).startSession?.(input());
    expect(started?.name).toBe("kx-w0abcdef1");
    const spec = adapter.specs[0];
    expect(spec).toMatchObject({
      name: "kx-w0abcdef1",
      mode: "sdk",
      cwd: "/proj/.kodel/worktrees/w0abcdef1",
      startedBy: { by: "person", via: "web" },
      worker: { task: "T-1", branch: "kodel/w0abcdef1", shared: false },
      sdk: { engine: "claude", permissions: "dontAsk", prompt: "fix the login timeout" },
    });
    // the first message is the person's; nobody wakes the agent, for there is no run to watch
    expect(spec?.sdk?.person_first).toBe(true);
    expect(spec?.sdk?.wake).toBeUndefined();
    // its kodel server is the worker's, with no decision tool (`--no-decisions`) and no run named anywhere
    const argv = (spec?.argv ?? []).join(" ");
    expect(argv).toContain('"--role","worker"');
    expect(argv).toContain("--no-decisions");
    expect(argv).not.toMatch(/r_[0-9a-z]{9}_[0-9a-z]{4}/);
    // what it may call: the worker's tools, none that decides; the decision tools are denied besides
    const allowed = /--allowedTools (\S+)/.exec(argv)?.[1] ?? "";
    expect(allowed).toContain("mcp__kodel__pipeline_next_step");
    for (const tool of DECISION_TOOLS) {
      expect(allowed).not.toContain(`mcp__kodel__${tool}`);
      expect(argv).toContain(`--disallowedTools mcp__kodel__pipeline_decide_gate`);
    }
    // the role itself: a worker's list, whatever the project says, has no tool that decides for a person
    for (const tool of DECISION_TOOLS) expect(ROLE_TOOLS.worker).not.toContain(tool);
  });

  test("wrk_session_gets_engine_deny_rules", async () => {
    for (const engine of ["claude", "codex", "opencode"]) {
      const profile = AGENT_PROFILES[engine];
      const adapter = new ScriptedSessionAdapter();
      const launcher = createSessionWorkerLauncher(deps(adapter));
      await launcher.startSession?.(input({ engine }));
      const spec = adapter.specs[0];
      expect(spec?.sdk?.engine, engine).toBe(engine);
      // the rules a worker of a run gets: the profile's list is in the start, and the start reads back as a worker's
      const denied = profile?.denylist(ROOT, BASE) ?? [];
      const text = JSON.stringify(spec);
      if (engine === "claude") {
        for (const rule of denied) {
          expect(text, `${engine}: ${rule}`).toContain(JSON.stringify(rule).slice(1, -1));
        }
      }
      // opencode writes its rules into a permission object, deny first: the run's records are among the paths
      if (engine === "opencode") expect(text).toMatch(/deny[\s\S]*\.kodel\/runs/);
      // codex has no list: it refuses what a worker may not at the holder; the argv is checked the same for all three
      expect(denied.length > 0 || engine === "codex", engine).toBe(true);
      expect(
        profile?.workerArgvProblem(spec?.argv ?? [], { mechanism: "sdk", program: engine }),
        engine,
      ).toBeUndefined();
      expect(text, engine).toMatch(/role.{1,12}worker/);
    }
  });

  test("wrk_start_preflight_refusals", async () => {
    const refused = async (over: Partial<SessionLauncherDeps>, given = input()) => {
      const adapter = new ScriptedSessionAdapter();
      const error = await createSessionWorkerLauncher(deps(adapter, over))
        .startSession?.(given)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      // nothing was spawned, whatever the reason
      expect(adapter.starts).toBe(0);
      return error instanceof Error ? error.message : String(error);
    };
    expect(await refused({ platform: "win32" })).toContain("Windows");
    expect(await refused({ which: async () => undefined })).toContain("was not found on PATH");
    expect(await refused({ exec: exec(false) })).toContain("is not signed in");
    expect(await refused({}, input({ settings: { worker: "print" } }))).toContain(
      "is not set to worker: sdk",
    );
    expect(await refused({}, input({ settings: undefined }))).toContain(
      "is not set to worker: sdk",
    );
    expect(await refused({}, input({ engine: "nonesuch" }))).toContain("no profile");
    expect(
      await refused({
        rules: [{ name: "r", pattern: /x/, replace: () => "y" }] as SessionLauncherDeps["rules"],
      }),
    ).toContain("redaction rule");
    // a config whose mcp block does not resolve gives the agent no server: refused, not started without one
    expect(
      await refused({
        servedTools: async () => {
          throw new Error("mcp.roles names a tool that is not one");
        },
      }),
    ).toContain("mcp.roles");
  });

  test("wrk_launcher_failure_is_the_adapters_own", async () => {
    const adapter = new ScriptedSessionAdapter();
    adapter.failStart = { code: "NAME_TAKEN" };
    const error = await createSessionWorkerLauncher(deps(adapter))
      .startSession?.(input())
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe("NAME_TAKEN");
    void ({} as SessionListEntry);
  });
});
