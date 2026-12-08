// TASK-WS: taking a workspace away by its record, by a person and by the node's sweep; `ws:<id>` names its copy.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkspaceId, workspaceIdOf } from "@kodel-ai/pipeline-core";
import { DEFAULT_WORKTREE } from "../src/config";
import {
  liveUsersAmong,
  removeWorkspace,
  sweepWorkspaces,
  type WorkspaceOccupant,
} from "../src/workspace-lifecycle";
import {
  createWorkspaceRecord,
  readWorkspaceRecord,
  updateWorkspaceRecord,
} from "../src/workspace-records";
import { localWorkspaces } from "../src/workspaces";
import { GitWorktreeProvider } from "../src/worktree";

const RUN = "r_0000000bb_0001";
const WEEK = 168 * 3_600_000;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  });

async function fixture() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-life-")));
  const base = join(top, "state");
  const repo = join(top, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "one");
  const made = await new GitWorktreeProvider(repo, DEFAULT_WORKTREE, { stateBase: base }).prepare({
    runId: RUN,
  });
  if (made?.workspace === undefined) throw new Error("no workspace");
  // A commit of the run, so a deleted branch would lose something.
  writeFileSync(join(made.path, "b.txt"), "b\n");
  git(made.path, "add", ".");
  git(made.path, "commit", "-q", "-m", "work");
  const occupant = (live: boolean): WorkspaceOccupant[] => [
    { user: { kind: "run", runId: RUN }, path: made.path, live },
  ];
  return { top, base, repo, made, id: made.workspace, occupant };
}

const branchExists = (repo: string, branch: string) => {
  try {
    git(repo, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

describe("TASK-WS taking a workspace away", () => {
  test("tws_rm_refuses_while_a_run_works_there", async () => {
    const f = await fixture();
    const liveUsers = async (r: Parameters<typeof liveUsersAmong>[0]) =>
      liveUsersAmong(r, f.occupant(true));
    const refused = await removeWorkspace(f.base, f.id, { liveUsers });
    expect(refused).toMatchObject({
      ok: false,
      code: "in_use",
      users: [{ kind: "run", runId: RUN }],
    });
    expect(existsSync(f.made.path)).toBe(true);
    expect(readWorkspaceRecord(f.base, f.id)?.status).toBe("ready");
    // The person's --force takes it away all the same.
    expect((await removeWorkspace(f.base, f.id, { liveUsers, force: true })).ok).toBe(true);
    expect(existsSync(f.made.path)).toBe(false);
  });

  test("tws_rm_keeps_the_branch_unless_asked", async () => {
    const f = await fixture();
    const liveUsers = async () => [];
    expect((await removeWorkspace(f.base, f.id, { liveUsers })).ok).toBe(true);
    expect(existsSync(f.made.path)).toBe(false);
    expect(readWorkspaceRecord(f.base, f.id)?.status).toBe("deleted");
    expect(branchExists(f.repo, `kodel/${RUN}`)).toBe(true);
    expect(git(f.repo, "worktree", "list")).not.toContain(RUN);
    // A second removal finds nothing to remove.
    expect(await removeWorkspace(f.base, f.id, { liveUsers })).toMatchObject({ code: "unknown" });

    const g = await fixture();
    expect((await removeWorkspace(g.base, g.id, { liveUsers, deleteBranch: true })).ok).toBe(true);
    expect(branchExists(g.repo, `kodel/${RUN}`)).toBe(false);
  });

  test("tws_rm_never_removes_the_checkout", async () => {
    const f = await fixture();
    const repo = readWorkspaceRecord(f.base, f.id)?.repos[0];
    if (repo === undefined) throw new Error("no repo");
    // A record that names a folder holding the checkout is refused, not followed.
    const forged = createWorkspaceRecord(f.base, {
      project: f.repo,
      path: f.top,
      owner: { kind: "run", runId: RUN },
      repos: [repo],
    });
    const result = await removeWorkspace(f.base, forged.id, { liveUsers: async () => [] });
    expect(result).toMatchObject({ ok: false, code: "failed" });
    expect(existsSync(join(f.repo, "a.txt"))).toBe(true);
    expect(readWorkspaceRecord(f.base, forged.id)?.status).toBe("failed");
  });

  test("tws_sweep_takes_only_idle_workspaces_nobody_uses", async () => {
    const f = await fixture();
    const later = Date.now() + WEEK + 60_000;
    // In use: kept, and its idle time starts again.
    const kept = await sweepWorkspaces(f.base, f.repo, {
      liveUsers: async (r) => liveUsersAmong(r, f.occupant(true)),
      now: () => later,
    });
    expect(kept).toEqual([]);
    expect(Date.parse(readWorkspaceRecord(f.base, f.id)?.last_activity_at ?? "")).toBe(later);
    // Not idle long enough: kept.
    const idle = async (r: Parameters<typeof liveUsersAmong>[0]) =>
      liveUsersAmong(r, f.occupant(false));
    expect(
      await sweepWorkspaces(f.base, f.repo, { liveUsers: idle, now: () => later + 1_000 }),
    ).toEqual([]);
    // A week idle with nobody in it: taken away, its branch kept.
    expect(
      await sweepWorkspaces(f.base, f.repo, { liveUsers: idle, now: () => later + WEEK + 1 }),
    ).toEqual([f.id]);
    expect(existsSync(f.made.path)).toBe(false);
    expect(branchExists(f.repo, `kodel/${RUN}`)).toBe(true);
    // Another project's records are not this project's sweep.
    const g = await fixture();
    await updateWorkspaceRecord(
      g.base,
      g.id,
      (r) => r,
      () => new Date(0),
    );
    expect(await sweepWorkspaces(g.base, f.repo, { liveUsers: async () => [] })).toEqual([]);
  });
});

describe("TASK-WS ws:<id> names a copy", () => {
  test("tws_ws_id_names_the_copy_of_its_run", async () => {
    const f = await fixture();
    const ref = parseWorkspaceId(`ws:${f.id}`);
    expect(ref).toEqual({ kind: "ws", id: f.id });
    expect(workspaceIdOf(ref)).toBe(`ws:${f.id}`);
    expect(() => parseWorkspaceId("ws:../x")).toThrow();
    const adapters = localWorkspaces({
      root: f.repo,
      others: async () => [
        { ref: { kind: "run", runId: RUN }, path: f.made.path, workspace: f.id },
      ],
      environment: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    const place = await adapters.place(ref);
    expect(place).toMatchObject({
      id: `run:${RUN}`,
      kind: "run",
      workspace: f.id,
      root: f.made.path,
    });
    const rows = await adapters.files.workspaces();
    expect(rows.find((r) => r.id === `run:${RUN}`)?.workspace).toBe(f.id);
    await expect(
      adapters.place({ kind: "ws", id: "00000000-0000-4000-8000-000000000000" }),
    ).rejects.toThrow(/no workspace/);
  });
});
