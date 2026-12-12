/**
 * The node's set of objects for one project (`openProjectRuntime`, TASK-JEGN, TASK-WS), from the review of
 * 2026-12-11: a project whose settings name another uuid than the registry is not opened, and the sweep of idle
 * workspaces takes nothing away on a guess (a run or a list of sessions that cannot be read keeps every workspace).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspaceRecord,
  ensureProjectIdentity,
  LocalPipelineHost,
  readWorkspaceRecord,
} from "@kodel-ai/local";
import type { SessionListEntry } from "@kodel-ai/pipeline-core";
import type { RegistryEntry } from "@kodel-ai/pipeline-core/node";
import { openProjectRuntime, redactDeep, withRoot } from "../src/node/runtime";
import type { WebApi } from "../src/web/handler";
import type { NodeWebProject } from "../src/web/node-web";

type RunSummary = Awaited<ReturnType<LocalPipelineHost["runSummaries"]>>[number];

/** A host whose list of runs the test sets: a run whose state cannot be read is one with no state. */
class ListedHost extends LocalPipelineHost {
  listed: { runId: string; state?: { status: string; workdir?: string } }[] = [];
  override async runSummaries(): Promise<RunSummary[]> {
    return this.listed.map(
      (r) =>
        ({
          meta: { runId: r.runId },
          state: r.state,
        }) as unknown as RunSummary,
    );
  }
}

const R1 = "r_000000001_0001";
const DAY = 24 * 3_600_000;

let made: string[] = [];
let base: string;
let root: string;
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

beforeEach(() => {
  base = temp("kodel-review-rt-base-");
  root = temp("kodel-review-rt-root-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  writeFileSync(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  made = [];
});

interface Opened {
  logs: string[];
  webs: Map<string, NodeWebProject>;
  host: ListedHost;
}

async function open(
  options: {
    uuid?: string;
    sessions?: () => Promise<SessionListEntry[]>;
    webs?: Map<string, NodeWebProject>;
  } = {},
) {
  const environment = { KODEL_STATE_DIR: base };
  const identity = await ensureProjectIdentity(root, environment);
  const entry: RegistryEntry = { id: "proj", uuid: options.uuid ?? identity.uuid, path: root };
  const opened: Opened = {
    logs: [],
    webs: options.webs ?? new Map(),
    host: new ListedHost({ root, heartbeatMs: 0, environment }),
  };
  const sessions = options.sessions;
  const runtime = await openProjectRuntime({
    entry,
    scope: {
      project: async () => ({ root, dataDir: join(root, ".kodel"), via: "explicit" as const }),
      host: async () => opened.host,
      storagePlace: async () => {
        throw new Error("no storage place in this test");
      },
      openWorkerLauncher: async () => {
        throw new Error("no launcher in this test");
      },
      ...(sessions === undefined ? {} : { sessionAdapter: async () => ({ list: sessions }) }),
    },
    web: async () => ({
      api: {} as WebApi,
      work: { pending: () => false, wait: async () => undefined, stop: async () => undefined },
      redact: (text) => text,
    }),
    // No agent launcher is opened on Windows: the runtime is built without one.
    platform: "win32",
    environment,
    base,
    launcher: { exec: process.execPath, args: [] },
    version: "0.0.0-test",
    log: (line) => opened.logs.push(line),
    webs: opened.webs,
  });
  return { runtime, ...opened };
}

/** A workspace of the project nobody used for eight days: the sweep's to take away when nobody works there. */
function idleWorkspace(): { id: string; path: string } {
  const path = join(temp("kodel-review-rt-ws-"), "ws");
  mkdirSync(path, { recursive: true });
  const record = createWorkspaceRecord(
    base,
    {
      project: root,
      path,
      owner: { kind: "run", runId: R1 },
      isolation: "clone",
      repos: [],
    },
    () => new Date(Date.now() - 8 * DAY),
  );
  return { id: record.id, path };
}

const session = (
  wid: string,
  cwd: string,
  state: SessionListEntry["status"]["state"],
  problem?: SessionListEntry["problem"],
): SessionListEntry => ({
  id: `a_${wid}_x`,
  name: `kx-${wid}`,
  cwd,
  status: { state },
  ...(problem === undefined ? {} : { problem }),
});

describe("review: a project the node opens", () => {
  test("review_runtime_refuses_a_project_whose_settings_name_another_uuid", async () => {
    const webs = new Map<string, NodeWebProject>();
    let error: unknown;
    try {
      await open({ uuid: "00000000-0000-4000-8000-000000000000", webs });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("the registry 00000000-0000-4000-8000-000000000000");
    expect(message).toContain("kodel project rm");
    expect(webs.size).toBe(0);
  });

  test("review_runtime_puts_its_project_in_the_pages_view_and_takes_it_out_when_it_closes", async () => {
    const { runtime, webs } = await open();
    expect([...webs.keys()]).toEqual(["proj"]);
    await runtime.close(10);
    expect(webs.size).toBe(0);
  });

  test("review_runtime_report_and_drive_do_nothing_without_a_launcher", async () => {
    const { runtime } = await open();
    await runtime.report?.();
    await runtime.drive?.();
    expect(() => runtime.serveWith({} as never, undefined)).toThrow("no agents run on Windows");
  });
});

describe("review: the sweep of idle workspaces", () => {
  test("review_sweep_takes_away_an_idle_workspace_nobody_works_in", async () => {
    const ws = idleWorkspace();
    const { runtime } = await open({ sessions: async () => [] });
    expect(await runtime.sweepWorkspaces?.()).toEqual([ws.id]);
    expect(existsSync(ws.path)).toBe(false);
  });

  test("review_sweep_keeps_a_workspace_a_live_run_or_session_works_in", async () => {
    const byRun = idleWorkspace();
    const bySession = idleWorkspace();
    const { runtime, host } = await open({
      sessions: async () => [session("w00000001", bySession.path, "running")],
    });
    host.listed = [{ runId: R1, state: { status: "waiting", workdir: join(byRun.path) } }];
    expect(await runtime.sweepWorkspaces?.()).toEqual([]);
    expect(existsSync(byRun.path)).toBe(true);
    expect(existsSync(bySession.path)).toBe(true);
    // Its idle time counts again from now.
    const touched = readWorkspaceRecord(base, byRun.id);
    expect(Date.parse(touched?.last_activity_at ?? "0")).toBeGreaterThan(Date.now() - DAY);
  });

  test("review_sweep_takes_away_a_workspace_whose_run_and_session_are_over", async () => {
    const ws = idleWorkspace();
    const { runtime, host } = await open({
      sessions: async () => [session("w00000001", ws.path, "exited")],
    });
    host.listed = [{ runId: R1, state: { status: "completed", workdir: ws.path } }];
    expect(await runtime.sweepWorkspaces?.()).toEqual([ws.id]);
  });

  test("review_sweep_keeps_every_workspace_when_a_run_cannot_be_read", async () => {
    const ws = idleWorkspace();
    const { runtime, host, logs } = await open({ sessions: async () => [] });
    host.listed = [{ runId: R1 }];
    expect(await runtime.sweepWorkspaces?.()).toEqual([]);
    expect(existsSync(ws.path)).toBe(true);
    expect(readWorkspaceRecord(base, ws.id)?.status).toBe("ready");
    expect(logs.some((l) => l.includes(`run ${R1} cannot be read`))).toBe(true);
  });

  test("review_sweep_keeps_every_workspace_when_the_sessions_cannot_be_listed", async () => {
    const ws = idleWorkspace();
    const { runtime, logs } = await open({
      sessions: async () => {
        throw new Error("the session records are locked");
      },
    });
    expect(await runtime.sweepWorkspaces?.()).toEqual([]);
    expect(existsSync(ws.path)).toBe(true);
    expect(logs.some((l) => l.includes("the idle workspaces were not swept"))).toBe(true);
  });

  test("review_sweep_keeps_a_workspace_whose_session_record_cannot_be_read", async () => {
    const ws = idleWorkspace();
    const { runtime } = await open({
      sessions: async () => [session("w00000001", ws.path, "lost", "CANNOT_READ")],
    });
    expect(await runtime.sweepWorkspaces?.()).toEqual([]);
    expect(existsSync(ws.path)).toBe(true);
  });

  test("review_sweep_keeps_every_workspace_when_a_session_record_says_neither_its_name_nor_its_folder", async () => {
    const ws = idleWorkspace();
    const { runtime, logs } = await open({
      sessions: async () => [
        { id: "a_000000009_x", status: { state: "lost" }, problem: "CANNOT_READ" },
      ],
    });
    expect(await runtime.sweepWorkspaces?.()).toEqual([]);
    expect(existsSync(ws.path)).toBe(true);
    expect(logs.some((l) => l.includes("cannot be read"))).toBe(true);
  });
});

describe("review: what leaves the runtime", () => {
  test("review_redact_deep_redacts_every_string_and_keeps_the_shape", () => {
    const redact = (t: string) => t.replaceAll("tok", "***");
    expect(redactDeep({ a: "tok", b: ["x tok", 3, null, { c: "tok" }], d: true }, redact)).toEqual({
      a: "***",
      b: ["x ***", 3, null, { c: "***" }],
      d: true,
    });
  });

  test("review_with_root_names_the_project_in_a_kodel_command_and_quotes_a_path_with_spaces", () => {
    const item = { command: "kodel gate r_000000001_0001 --approve" } as Parameters<
      typeof withRoot
    >[0];
    expect(withRoot(item, "/p/etude").command).toBe(
      "kodel --root /p/etude gate r_000000001_0001 --approve",
    );
    expect(withRoot(item, "/p/it's here").command).toBe(
      "kodel --root '/p/it'\\''s here' gate r_000000001_0001 --approve",
    );
    const already = { command: "kodel --root /x gate" } as Parameters<typeof withRoot>[0];
    expect(withRoot(already, "/p").command).toBe("kodel --root /x gate");
    const other = { command: "git status" } as Parameters<typeof withRoot>[0];
    expect(withRoot(other, "/p").command).toBe("git status");
  });
});
