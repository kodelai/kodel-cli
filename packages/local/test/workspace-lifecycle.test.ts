// TASK-WS: taking a workspace away by its record, by a person and by the node's sweep; `ws:<id>` names its copy.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkspaceId, workspaceIdOf } from "@kodel-ai/pipeline-core";
import { DEFAULT_WORKTREE } from "../src/config";
import { forwardTarget } from "../src/forwards";
import {
  liveUsersAmong,
  removeWorkspace,
  sweepWorkspaces,
  type WorkspaceOccupant,
} from "../src/workspace-lifecycle";
import {
  createWorkspaceRecord,
  joinWorkspace,
  listWorkspaceRecords,
  readWorkspaceRecord,
  updateWorkspaceRecord,
  workspaceOfFolder,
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

describe("review taking a workspace and taking it away do not cross", () => {
  test("review_a_workspace_joined_while_its_users_were_asked_is_not_taken_away", async () => {
    const f = await fixture();
    // The sweep asks who works there; a new run joins it in between.
    const result = await removeWorkspace(f.base, f.id, {
      liveUsers: async () => {
        await joinWorkspace(f.base, f.id, { kind: "run", runId: "r_0000000cc_0001" });
        return [];
      },
    });
    expect(result).toMatchObject({
      ok: false,
      code: "in_use",
      users: [{ kind: "run", runId: "r_0000000cc_0001" }],
    });
    expect(existsSync(f.made.path)).toBe(true);
    expect(readWorkspaceRecord(f.base, f.id)?.status).toBe("ready");
    // A person's --force does not wait for that.
    const forced = await removeWorkspace(f.base, f.id, {
      force: true,
      liveUsers: async () => {
        await joinWorkspace(f.base, f.id, { kind: "run", runId: "r_0000000dd_0001" });
        return [];
      },
    });
    expect(forced.ok).toBe(true);
  });

  test("review_a_workspace_joined_after_the_sweep_found_it_idle_is_kept", async () => {
    const f = await fixture();
    let asked = 0;
    // A run starts in it after the sweep listed it as idle, before the run counts as live anywhere.
    const removed = await sweepWorkspaces(f.base, f.repo, {
      liveUsers: async () => {
        asked += 1;
        if (asked === 1) {
          await joinWorkspace(f.base, f.id, { kind: "run", runId: "r_0000000cc_0001" });
        }
        return [];
      },
      now: () => Date.now() + 2 * WEEK,
    });
    expect(removed).toEqual([]);
    expect(existsSync(f.made.path)).toBe(true);
    expect(readWorkspaceRecord(f.base, f.id)?.status).toBe("ready");
  });

  test("review_a_workspace_being_taken_away_is_not_joined", async () => {
    const f = await fixture();
    for (const status of ["deleting", "failed", "preparing", "deleted"] as const) {
      await updateWorkspaceRecord(f.base, f.id, (r) => ({ ...r, status }));
      expect(
        await joinWorkspace(f.base, f.id, { kind: "run", runId: "r_0000000cc_0001" }),
        status,
      ).toBeUndefined();
    }
    expect(readWorkspaceRecord(f.base, f.id)?.users).toEqual([{ kind: "run", runId: RUN }]);
    // One a run took after it was found free is not taken again.
    await updateWorkspaceRecord(f.base, f.id, (r) => ({ ...r, status: "ready" }));
    const asFound = readWorkspaceRecord(f.base, f.id);
    await joinWorkspace(f.base, f.id, { kind: "run", runId: "r_0000000cc_0001" });
    expect(
      await joinWorkspace(
        f.base,
        f.id,
        { kind: "run", runId: "r_0000000dd_0001" },
        undefined,
        asFound,
      ),
    ).toBeUndefined();
    // A session that joined since is not a run: it works beside the run.
    const again = readWorkspaceRecord(f.base, f.id);
    await joinWorkspace(f.base, f.id, { kind: "session", wid: "wabcd1234" });
    expect(
      await joinWorkspace(
        f.base,
        f.id,
        { kind: "run", runId: "r_0000000dd_0001" },
        undefined,
        again,
      ),
    ).toBeDefined();
  });

  test("review_a_task_s_workspace_being_taken_away_is_not_reused", async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-reuse-")));
    const base = join(top, "state");
    const repo = join(top, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "one");
    const provider = new GitWorktreeProvider(repo, DEFAULT_WORKTREE, { stateBase: base });
    const free = { busy: async () => false };
    const first = await provider.prepare({ runId: RUN, task: "KDL-1", reuse: free });
    const second = await provider.prepare({
      runId: "r_0000000bb_0002",
      task: "KDL-1",
      reuse: free,
    });
    expect(second?.workspace).toBe(first?.workspace as string);
    // The sweep marked it: the next run of the task gets a workspace of its own.
    await updateWorkspaceRecord(base, first?.workspace as string, (r) => ({
      ...r,
      status: "deleting",
    }));
    const third = await provider.prepare({ runId: "r_0000000bb_0003", task: "KDL-1", reuse: free });
    expect(third?.created).toBe(true);
    expect(third?.workspace).not.toBe(first?.workspace as string);
    expect(readWorkspaceRecord(base, first?.workspace as string)?.users).not.toContainEqual({
      kind: "run",
      runId: "r_0000000bb_0003",
    });
  });

  test("review_a_folder_whose_record_this_kodel_cannot_read_is_not_taken_for_one_without", async () => {
    const f = await fixture();
    const text = readFileSync(join(f.base, "workspaces", `${f.id}.json`), "utf8");
    writeFileSync(join(f.base, "workspaces", `${f.id}.json`), text.replace('"v": 1', '"v": 2'));
    expect(() => workspaceOfFolder(f.base, f.made.path)).toThrow("upgrade kodel");
    // A folder no such record holds is answered as before.
    expect(workspaceOfFolder(f.base, f.repo)).toBeUndefined();
    writeFileSync(
      join(f.base, "workspaces", `${f.id}.json`),
      text.replace('"isolation": "worktree"', '"isolation": "x"'),
    );
    expect(() => workspaceOfFolder(f.base, f.made.path)).toThrow("cannot be read");
  });

  test("left_a_record_that_is_there_but_cannot_be_read_is_never_taken_for_none", async () => {
    const f = await fixture();
    const file = join(f.base, "workspaces", `${f.id}.json`);
    const text = readFileSync(file, "utf8");
    // No file: none.
    expect(readWorkspaceRecord(f.base, "00000000-0000-4000-8000-000000000000")).toBeUndefined();
    expect(readWorkspaceRecord(f.base, "../x")).toBeUndefined();
    writeFileSync(file, text.replace('"v": 1', '"v": 2'));
    expect(() => readWorkspaceRecord(f.base, f.id)).toThrow("upgrade kodel");
    writeFileSync(file, text.replace('"isolation": "worktree"', '"isolation": "x"'));
    expect(() => readWorkspaceRecord(f.base, f.id)).toThrow("cannot be read");
    // The list shows what it can read; a join refuses; a removal refuses and leaves the folder.
    expect(listWorkspaceRecords(f.base)).toEqual([]);
    await expect(joinWorkspace(f.base, f.id, { kind: "run", runId: RUN })).rejects.toThrow(
      "cannot be read",
    );
    const removed = await removeWorkspace(f.base, f.id, { liveUsers: async () => [] });
    expect(removed).toMatchObject({ ok: false, code: "failed" });
    expect(existsSync(f.made.path)).toBe(true);
    expect(forwardTarget(f.base, f.id, 1)).toMatchObject({ ok: false });
    // A record the node cannot open at all may hold any folder: a start there refuses.
    writeFileSync(file, text);
    chmodSync(file, 0o000);
    try {
      expect(() => workspaceOfFolder(f.base, f.made.path)).toThrow("cannot be read");
      expect(() => readWorkspaceRecord(f.base, f.id)).toThrow("cannot be read");
      await expect(
        new GitWorktreeProvider(f.repo, DEFAULT_WORKTREE, { stateBase: f.base }).prepare({
          runId: "r_0000000bb_0009",
          callerCwd: f.made.path,
        }),
      ).rejects.toThrow("cannot be read");
    } finally {
      chmodSync(file, 0o600);
    }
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
