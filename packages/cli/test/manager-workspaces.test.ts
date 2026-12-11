/**
 * The workspace ports of a project on this machine (`manager-workspaces.ts`): what the audit keeps of a manager's
 * command, whose workspace may be taken away, and who is asked before it is (fail closed). Over a fake host of runs
 * and a state base of its own; no session runs.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceRecord, readWorkspaceRecord } from "@kodel-ai/local";
import type { SessionListEntry } from "@kodel-ai/pipeline-core";
import {
  handSessionOccupants,
  managerWorkspacePorts,
  type WorkspaceHost,
  webWorkspaces,
  workspaceOccupants,
} from "../src/manager-workspaces";

const R1 = "r_000000001_0001";

let made: string[] = [];
let base: string;
let root: string;
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

beforeEach(() => {
  base = temp("kodel-mws-base-");
  root = temp("kodel-mws-root-");
});
afterEach(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  made = [];
});

function hostOf(
  runs: { runId: string; state?: { status: string; workdir?: string } }[],
): WorkspaceHost {
  return {
    runSummaries: async () => runs.map((r) => ({ meta: { runId: r.runId }, state: r.state })),
    open: async () => undefined,
    historyRedact: (text) => text.replaceAll("s3cr3t-token", "[REDACTED]"),
  };
}

function inputOf(host: WorkspaceHost, project = root) {
  return {
    root: project,
    host,
    environment: { KODEL_STATE_DIR: base },
    launcher: { exec: process.execPath, args: ["kodel"] },
    platform: process.platform,
  };
}

function workspaceOf(project: string): { id: string; path: string } {
  const path = join(temp("kodel-mws-ws-"), "ws");
  mkdirSync(path, { recursive: true });
  const record = createWorkspaceRecord(base, {
    project,
    path,
    owner: { kind: "run", runId: R1 },
    isolation: "clone",
    repos: [],
  });
  return { id: record.id, path };
}

describe("review: the audit of a manager's command", () => {
  test("review_manager_exec_command_is_redacted_in_the_audit", async () => {
    const ports = managerWorkspacePorts({ ...inputOf(hostOf([])), dataDir: root, now: () => 0 });
    await ports.recordCommand?.({
      kind: "exec",
      command: "curl -H 'Authorization: Bearer s3cr3t-token' https://x",
      workspace: "main",
      exit: 0,
      timedOut: false,
      durationMs: 1,
    });
    const audit = readFileSync(join(base, "web", "audit.log"), "utf8");
    expect(audit).toContain("[REDACTED]");
    expect(audit).not.toContain("s3cr3t-token");
  });
});

describe("review: taking a workspace away", () => {
  test("review_a_workspace_of_another_project_is_unknown_here", async () => {
    const other = temp("kodel-mws-other-");
    const ws = workspaceOf(other);
    const result = await webWorkspaces(inputOf(hostOf([]))).remove?.(ws.id, {});
    expect(result).toMatchObject({ ok: false, code: "unknown" });
    expect(existsSync(ws.path)).toBe(true);
    expect(readWorkspaceRecord(base, ws.id)?.status).toBe("ready");
  });

  test("review_a_run_that_cannot_be_read_keeps_the_workspace_unless_removed_anyway", async () => {
    const ws = workspaceOf(root);
    const web = webWorkspaces(inputOf(hostOf([{ runId: R1 }])));
    const refused = await web.remove?.(ws.id, {});
    expect(refused).toMatchObject({ ok: false, code: "in_use" });
    expect(refused?.ok === false && refused.message).toContain(`run ${R1} cannot be read`);
    expect(existsSync(ws.path)).toBe(true);
    // The list a person reads still shows it.
    expect((await web.list?.())?.map((w) => w.id)).toEqual([ws.id]);
    expect(await web.remove?.(ws.id, { force: true })).toEqual({ ok: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("review_a_live_run_in_the_workspace_keeps_it", async () => {
    const ws = workspaceOf(root);
    const web = webWorkspaces(
      inputOf(hostOf([{ runId: R1, state: { status: "running", workdir: ws.path } }])),
    );
    expect(await web.remove?.(ws.id, {})).toMatchObject({ ok: false, code: "in_use" });
    const over = webWorkspaces(
      inputOf(hostOf([{ runId: R1, state: { status: "completed", workdir: ws.path } }])),
    );
    expect(await over.remove?.(ws.id, {})).toEqual({ ok: true });
  });

  test("review_occupants_refuse_when_a_run_cannot_be_read_and_the_lenient_list_leaves_it_out", async () => {
    const host = hostOf([{ runId: R1 }]);
    await expect(workspaceOccupants(inputOf(host))()).rejects.toThrow("cannot be read");
    expect(await workspaceOccupants(inputOf(host), { lenient: true })()).toEqual([]);
  });
});

describe("review: the sessions started by hand as users of a folder", () => {
  const row = (over: Partial<SessionListEntry>): SessionListEntry => ({
    id: "a_000000001_x",
    status: { state: "running" },
    ...over,
  });

  test("review_a_session_record_that_cannot_be_read_still_works_in_its_folder", () => {
    const found = handSessionOccupants([
      row({
        name: "kx-w00000001",
        cwd: "/nowhere/a",
        status: { state: "lost" },
        problem: "CANNOT_READ",
      }),
      row({ name: "kx-w00000002", cwd: "/nowhere/b", status: { state: "exited" } }),
      // A session of a run is not one started by hand.
      row({ name: "kw-r_000000001_0001", cwd: "/nowhere/c", problem: "FOREIGN" }),
    ]);
    expect(found).toEqual([
      { user: { kind: "session", wid: "w00000001" }, path: "/nowhere/a", live: true },
      { user: { kind: "session", wid: "w00000002" }, path: "/nowhere/b", live: false },
    ]);
  });

  test("review_a_record_that_names_no_session_refuses_the_whole_list", () => {
    expect(() =>
      handSessionOccupants([row({ status: { state: "lost" }, problem: "CANNOT_READ" })]),
    ).toThrow("cannot be read");
    expect(() => handSessionOccupants([row({ name: "kx-w00000003", problem: "FOREIGN" })])).toThrow(
      "cannot be read",
    );
  });
});
