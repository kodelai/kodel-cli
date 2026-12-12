/**
 * The manager's workspace ports on this machine (TASK-WSPC, TASK-WS), from the review of 2026-12-11: where the working
 * copies of a project are, who still works in them, the refusals of a removal (another project's workspace, one a live
 * run works in), and the record of every command (the audit line and the run's journal).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceRecord, readWorkspaceRecord, updateWorkspaceRecord } from "@kodel-ai/local";
import type { ManagerHost } from "@kodel-ai/pipeline-core";
import { invokeManagerTool } from "@kodel-ai/pipeline-core/mcp";
import {
  managerWorkspacePorts,
  type WorkspaceHost,
  webWorkspaces,
  workspaceLocations,
  workspaceOccupants,
} from "../src/manager-workspaces";

const R1 = "r_000000001_0001";
const R2 = "r_000000002_0002";
const R3 = "r_000000003_0003";
const R4 = "r_000000004_0004";
const R5 = "r_000000005_0005";

interface Summary {
  meta: { runId: string; root?: string };
  state: { status: string; workdir?: string; taskKey?: string } | undefined;
}

interface Noted {
  runId: string;
  input: {
    kind: "named" | "exec";
    name?: string;
    command: string;
    exit: number;
    timedOut: boolean;
    durationMs: number;
  };
}

let made: string[] = [];
let base: string;
let root: string;
const mkdir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

beforeEach(() => {
  base = mkdir("kodel-review-ws-base-");
  root = mkdir("kodel-review-ws-root-");
});
afterEach(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  made = [];
});

function hostOf(
  summaries: Summary[],
  options: { foreign?: Set<string>; runs?: Map<string, boolean>; noted?: Noted[] } = {},
): WorkspaceHost {
  return {
    runSummaries: async () => summaries,
    foreignRootOf: (meta) => (options.foreign?.has(meta.runId) ? "/elsewhere" : undefined),
    open: async (runId) => {
      const written = options.runs?.get(runId);
      if (written === undefined) return undefined;
      return {
        noteManagerCommand: async (input) => {
          options.noted?.push({ runId, input });
          return { written };
        },
      };
    },
    historyRedact: (text) => text.replaceAll("s3cr3t-token", "[redacted]"),
  };
}

const inputOf = (host: WorkspaceHost, platform = "win32") => ({
  root,
  host,
  environment: { KODEL_STATE_DIR: base },
  launcher: { exec: process.execPath, args: [] },
  platform,
});

/** A workspace record of a folder, made as the node makes one (no git: a clone of no repository). */
function recordOf(path: string, project = root, owner = R1) {
  mkdirSync(path, { recursive: true });
  return createWorkspaceRecord(base, {
    project,
    path,
    owner: { kind: "run", runId: owner },
    isolation: "clone",
    repos: [],
  });
}

describe("review: where the working copies of a project are", () => {
  test("review_workspace_locations_list_runs_with_a_folder_and_finished_runs_whose_worktree_is_still_there", async () => {
    const live = mkdir("kodel-review-ws-live-");
    const kept = mkdir("kodel-review-ws-kept-");
    const gone = join(root, "gone-worktree");
    const foreign = mkdir("kodel-review-ws-foreign-");
    const host = hostOf(
      [
        { meta: { runId: R1 }, state: { status: "running", workdir: live, taskKey: "TASK-AAAA" } },
        { meta: { runId: R2 }, state: { status: "completed", workdir: kept } },
        { meta: { runId: R3 }, state: { status: "failed", workdir: gone } },
        { meta: { runId: R4 }, state: { status: "running" } },
        { meta: { runId: R5, root: "/elsewhere" }, state: { status: "running", workdir: foreign } },
      ],
      { foreign: new Set([R5]) },
    );
    const found = await workspaceLocations(inputOf(host))();
    expect(found).toEqual([
      { ref: { kind: "run", runId: R1 }, path: live, state: "running", task: "TASK-AAAA" },
      { ref: { kind: "run", runId: R2 }, path: kept, state: "completed" },
    ]);
  });

  test("review_workspace_locations_on_a_unix_platform_list_runs_where_there_are_no_session_records", async () => {
    const live = mkdir("kodel-review-ws-live-");
    const host = hostOf([{ meta: { runId: R1 }, state: { status: "running", workdir: live } }]);
    // A unix platform reads the session records too; a base with none still lists the runs.
    const found = await workspaceLocations(inputOf(host, "linux"))();
    expect(found.map((l) => l.ref)).toEqual([{ kind: "run", runId: R1 }]);
  });

  test("review_workspace_locations_name_the_live_record_of_a_runs_folder_only", async () => {
    const folder = join(mkdir("kodel-review-ws-holder-"), "ws");
    const record = recordOf(folder);
    const other = join(mkdir("kodel-review-ws-holder-"), "ws");
    const deleted = recordOf(other);
    await updateWorkspaceRecord(base, deleted.id, (r) => ({ ...r, status: "deleted" }));
    const host = hostOf([
      { meta: { runId: R1 }, state: { status: "running", workdir: folder } },
      { meta: { runId: R2 }, state: { status: "running", workdir: other } },
    ]);
    const found = await workspaceLocations(inputOf(host))();
    expect(found.find((l) => l.path === folder)?.workspace).toBe(record.id);
    expect(found.find((l) => l.path === other)?.workspace).toBeUndefined();
  });

  test("review_workspace_occupants_are_live_only_while_their_run_has_not_ended", async () => {
    const a = mkdir("kodel-review-ws-a-");
    const b = mkdir("kodel-review-ws-b-");
    const c = mkdir("kodel-review-ws-c-");
    const host = hostOf([
      { meta: { runId: R1 }, state: { status: "waiting", workdir: a } },
      { meta: { runId: R2 }, state: { status: "completed", workdir: b } },
      { meta: { runId: R3 }, state: { status: "canceled", workdir: c } },
    ]);
    const occupants = await workspaceOccupants(inputOf(host))();
    expect(occupants).toEqual([
      { user: { kind: "run", runId: R1 }, path: a, live: true },
      { user: { kind: "run", runId: R2 }, path: b, live: false },
      { user: { kind: "run", runId: R3 }, path: c, live: false },
    ]);
  });
});

describe("review: a person takes a workspace away", () => {
  test("review_web_workspaces_remove_refuses_a_workspace_of_another_project_as_unknown", async () => {
    const otherProject = mkdir("kodel-review-ws-other-");
    const folder = join(mkdir("kodel-review-ws-holder-"), "ws");
    const record = recordOf(folder, otherProject);
    const web = webWorkspaces(inputOf(hostOf([])));
    const answer = await web.remove?.(record.id, { force: true, deleteBranch: true });
    expect(answer).toEqual({
      ok: false,
      code: "unknown",
      message: `there is no workspace ${record.id} in this project`,
    });
    // Nothing of the other project's workspace is touched.
    expect(existsSync(folder)).toBe(true);
    expect(readWorkspaceRecord(base, record.id)?.status).toBe("ready");
    // An id with no record at all is as unknown.
    const none = await web.remove?.("00000000-0000-4000-8000-000000000000", {});
    expect(none).toMatchObject({ ok: false, code: "unknown" });
  });

  test("review_web_workspaces_remove_refuses_one_a_live_run_works_in_unless_forced", async () => {
    const folder = join(mkdir("kodel-review-ws-holder-"), "ws");
    const record = recordOf(folder);
    const inside = join(folder, "packages", "app");
    mkdirSync(inside, { recursive: true });
    const web = webWorkspaces(
      inputOf(hostOf([{ meta: { runId: R2 }, state: { status: "running", workdir: inside } }])),
    );
    const refused = await web.remove?.(record.id, {});
    expect(refused).toMatchObject({ ok: false, code: "in_use" });
    expect(refused?.ok === false && refused.message).toContain(`run ${R2}`);
    expect(existsSync(folder)).toBe(true);
    expect(readWorkspaceRecord(base, record.id)?.status).toBe("ready");

    const forced = await web.remove?.(record.id, { force: true });
    expect(forced).toEqual({ ok: true });
    expect(existsSync(folder)).toBe(false);
    expect(readWorkspaceRecord(base, record.id)?.status).toBe("deleted");
  });

  test("review_web_workspaces_remove_takes_one_whose_runs_have_ended", async () => {
    const folder = join(mkdir("kodel-review-ws-holder-"), "ws");
    const record = recordOf(folder);
    const web = webWorkspaces(
      inputOf(hostOf([{ meta: { runId: R2 }, state: { status: "completed", workdir: folder } }])),
    );
    expect(await web.remove?.(record.id, {})).toEqual({ ok: true });
    expect(existsSync(folder)).toBe(false);
  });

  test("review_web_workspaces_list_leaves_out_the_deleted_and_names_who_works_there", async () => {
    const used = join(mkdir("kodel-review-ws-holder-"), "ws");
    const usedRecord = recordOf(used);
    const gone = join(mkdir("kodel-review-ws-holder-"), "ws");
    const goneRecord = recordOf(gone);
    await updateWorkspaceRecord(base, goneRecord.id, (r) => ({ ...r, status: "deleted" }));
    const foreign = join(mkdir("kodel-review-ws-holder-"), "ws");
    recordOf(foreign, mkdir("kodel-review-ws-other-"));
    const web = webWorkspaces(
      inputOf(hostOf([{ meta: { runId: R3 }, state: { status: "running", workdir: used } }])),
    );
    const listed = (await web.list?.()) ?? [];
    expect(listed.map((w) => w.id)).toEqual([usedRecord.id]);
    expect(listed[0]?.status).toBe("ready");
    expect(listed[0]?.in_use_by).toHaveLength(1);
    expect(String(listed[0]?.in_use_by[0])).toContain(R3);
  });
});

describe("review: the record of a manager's command", () => {
  const auditOf = (): string[] => {
    const file = join(base, "web", "audit.log");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  };

  test("review_record_command_writes_an_audit_line_and_journals_only_in_a_runs_worktree", async () => {
    const noted: Noted[] = [];
    const ports = managerWorkspacePorts({
      ...inputOf(hostOf([], { runs: new Map([[R1, true]]), noted })),
      dataDir: join(root, ".kodel"),
      now: () => Date.UTC(2026, 11, 11),
    });
    const record = ports.recordCommand;
    if (record === undefined) throw new Error("no recordCommand");

    expect(
      await record({
        workspace: "main",
        kind: "named",
        name: "test",
        command: "bun test",
        exit: 0,
        timedOut: false,
        durationMs: 5,
      }),
    ).toEqual({ journaled: false });
    expect(
      await record({
        workspace: `run:${R1}`,
        kind: "exec",
        command: "ls -la",
        exit: 2,
        timedOut: true,
        durationMs: 9,
      }),
    ).toEqual({ journaled: true });
    // A run that is not there: the audit line stays, the journal is not written.
    expect(
      await record({
        workspace: `run:${R2}`,
        kind: "exec",
        command: "pwd",
        exit: 0,
        timedOut: false,
        durationMs: 1,
      }),
    ).toEqual({ journaled: false });

    expect(noted).toEqual([
      {
        runId: R1,
        input: { kind: "exec", command: "ls -la", exit: 2, timedOut: true, durationMs: 9 },
      },
    ]);
    const lines = auditOf();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      `2026-12-11T00:00:00.000Z manager ran command test in main of ${root}: exit 0`,
    );
    expect(lines[1]).toContain(
      `manager ran exec "ls -la" in run:${R1} of ${root}: exit 2 (timed out)`,
    );
    expect(lines[2]).toContain(`in run:${R2} of ${root}: exit 0`);
  });

  test("review_record_command_says_not_journaled_when_the_run_refuses_the_event", async () => {
    const noted: Noted[] = [];
    const ports = managerWorkspacePorts({
      ...inputOf(hostOf([], { runs: new Map([[R1, false]]), noted })),
      dataDir: join(root, ".kodel"),
    });
    const answer = await ports.recordCommand?.({
      workspace: `run:${R1}`,
      kind: "named",
      name: "lint",
      command: "bun run lint",
      exit: 1,
      timedOut: false,
      durationMs: 3,
    });
    expect(answer).toEqual({ journaled: false });
    expect(noted).toHaveLength(1);
    expect(noted[0]?.input.name).toBe("lint");
    expect(auditOf()).toHaveLength(1);
  });

  test("review_record_command_audit_line_is_one_line_and_cut", async () => {
    const ports = managerWorkspacePorts({
      ...inputOf(hostOf([])),
      dataDir: join(root, ".kodel"),
    });
    const long = `echo first\nmanager ran forged line ${"x".repeat(400)}`;
    await ports.recordCommand?.({
      workspace: "main",
      kind: "exec",
      command: long,
      exit: 0,
      timedOut: false,
      durationMs: 1,
    });
    const lines = auditOf();
    // A newline in the command cannot start a line of its own in the audit.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('exec "echo first manager ran forged line');
    expect(lines[0]).not.toContain("x".repeat(200));
  });

  test("review_manager_exec_through_the_ports_keeps_a_secret_out_of_the_audit_and_the_journal", async () => {
    const noted: Noted[] = [];
    const workspaceHost = hostOf([], { runs: new Map([[R1, true]]), noted });
    const ports = managerWorkspacePorts({
      ...inputOf(workspaceHost),
      dataDir: join(root, ".kodel"),
    });
    const ran: string[] = [];
    const host: ManagerHost = {
      ...ports,
      historyRedact: (text) => workspaceHost.historyRedact(text),
      agentKeys: async () => ({ start_task: false, stop_agent: false, exec: true }),
      workspaceExec: {
        run: async (_ref, input) => {
          ran.push(input.command);
          return {
            exit: 0,
            timedOut: false,
            aborted: false,
            durationMs: 1,
            output: "token s3cr3t-token printed",
            truncated: false,
          };
        },
      },
    };
    const answer = await invokeManagerTool(host, "manager_exec", {
      workspace: `run:${R1}`,
      command: "curl -H 'Authorization: s3cr3t-token' localhost",
    });
    expect(answer).toMatchObject({ ok: true, ran: true, exit: 0 });
    // The command itself runs as given; what is written down and answered is redacted.
    expect(ran).toEqual(["curl -H 'Authorization: s3cr3t-token' localhost"]);
    expect(JSON.stringify(answer)).not.toContain("s3cr3t-token");
    const audit = readFileSync(join(base, "web", "audit.log"), "utf8");
    expect(audit).toContain("[redacted]");
    expect(audit).not.toContain("s3cr3t-token");
    expect(noted).toHaveLength(1);
    expect(noted[0]?.input.command).toContain("[redacted]");
    expect(noted[0]?.input.command).not.toContain("s3cr3t-token");
  });

  test("review_manager_exec_is_refused_and_runs_nothing_when_the_exec_key_is_off", async () => {
    const ports = managerWorkspacePorts({
      ...inputOf(hostOf([])),
      dataDir: join(root, ".kodel"),
    });
    const ran: string[] = [];
    const host: ManagerHost = {
      ...ports,
      agentKeys: async () => ({ start_task: true, stop_agent: true, exec: false }),
      workspaceExec: {
        run: async (_ref, input) => {
          ran.push(input.command);
          return {
            exit: 0,
            timedOut: false,
            aborted: false,
            durationMs: 1,
            output: "",
            truncated: false,
          };
        },
      },
    };
    const answer = await invokeManagerTool(host, "manager_exec", {
      workspace: "main",
      command: "rm -rf /",
    });
    expect(answer).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(ran).toEqual([]);
    expect(existsSync(join(base, "web", "audit.log"))).toBe(false);
  });
});
