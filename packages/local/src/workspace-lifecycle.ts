/**
 * Taking a workspace away (TASK-WS): by a person (`kodel workspace rm`) or by the node's sweep of idle ones. Both go by
 * the node's record and ask first who still works in the folder: never under a live run or session, unless a person
 * says `--force`. The sweep keeps the branch (the commits of the work stay in the repository); a person may delete it
 * with the folder.
 */
import { rm } from "node:fs/promises";
import { dirname, sep } from "node:path";
import type { WorkspaceRecord, WorkspaceUser } from "@kodel-ai/pipeline-core";
import { git } from "./git";
import {
  listWorkspaceRecords,
  readWorkspaceRecord,
  updateWorkspaceRecord,
} from "./workspace-records";

/** Who works in a workspace now: the runs not ended and the sessions not over whose folder lies in it. */
export type LiveUsers = (record: WorkspaceRecord) => Promise<WorkspaceUser[]>;

/** A run or a session of the project, as the host and the session records tell them. */
export interface WorkspaceOccupant {
  user: WorkspaceUser;
  /** Its folder, resolved. */
  path: string;
  live: boolean;
}

const inside = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** The live users of a record among the occupants of its project. */
export const liveUsersAmong = (
  record: WorkspaceRecord,
  occupants: readonly WorkspaceOccupant[],
): WorkspaceUser[] =>
  occupants.filter((o) => o.live && inside(record.path, o.path)).map((o) => o.user);

/** The idle time after which the sweep takes a workspace away, as on Kodel Server. */
export const WORKSPACE_IDLE_MS = 168 * 3_600_000;

export type RemoveWorkspaceResult =
  | { ok: true; record: WorkspaceRecord }
  | { ok: false; code: "unknown"; message: string }
  | { ok: false; code: "in_use"; message: string; users: WorkspaceUser[] }
  | { ok: false; code: "failed"; message: string };

const label = (u: WorkspaceUser) => (u.kind === "run" ? `run ${u.runId}` : `session ${u.wid}`);

export async function removeWorkspace(
  stateBase: string,
  id: string,
  options: { liveUsers: LiveUsers; force?: boolean; deleteBranch?: boolean },
): Promise<RemoveWorkspaceResult> {
  const record = readWorkspaceRecord(stateBase, id);
  if (record === undefined || record.status === "deleted") {
    return {
      ok: false,
      code: "unknown",
      message: `there is no workspace ${id}: kodel workspace ls`,
    };
  }
  const users = await options.liveUsers(record);
  if (users.length > 0 && options.force !== true) {
    return {
      ok: false,
      code: "in_use",
      users,
      message: `workspace ${id} is in use by ${users.map(label).join(", ")}: end them first, or remove it anyway`,
    };
  }
  await updateWorkspaceRecord(stateBase, id, (r) => ({ ...r, status: "deleting" }));
  try {
    if (record.isolation === "clone") {
      // The clones are the workspace's own: they go with the folder, and so do their commits that were never
      // published (the node's mirror has only what it fetched). A record naming a folder that holds the state base or
      // the project's checkout is refused, never followed.
      if (inside(record.path, stateBase) || inside(record.path, record.project)) {
        throw new Error(`${record.path} holds the node's or the project's folders`);
      }
    }
    for (const repo of record.isolation === "clone" ? [] : record.repos) {
      const checkout = dirname(repo.common_dir);
      // The record names the folders; one that is the checkout itself or holds it is never removed.
      if (inside(record.path, checkout))
        throw new Error(`${record.path} holds the project's checkout`);
      const path = repo.clone_path === "." ? record.path : `${record.path}${sep}${repo.clone_path}`;
      await git(["worktree", "remove", "--force", path], checkout).catch(async () => {
        await rm(path, { recursive: true, force: true });
        await git(["worktree", "prune"], checkout).catch(() => undefined);
      });
      if (options.deleteBranch === true) {
        const branch = repo.branch.replace(/^refs\/heads\//, "");
        await git(["branch", "-D", "--end-of-options", branch], checkout).catch(() => undefined);
      }
    }
    await rm(record.path, { recursive: true, force: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateWorkspaceRecord(stateBase, id, (r) => ({
      ...r,
      status: "failed",
      error_message: message,
    })).catch(() => undefined);
    return {
      ok: false,
      code: "failed",
      message: `workspace ${id} could not be removed: ${message}`,
    };
  }
  const done = await updateWorkspaceRecord(stateBase, id, (r) => {
    const { error_message: _, ...rest } = r;
    return { ...rest, status: "deleted" };
  });
  return { ok: true, record: done ?? { ...record, status: "deleted" } };
}

/**
 * The sweep of a project's idle workspaces: one nobody has used for `idleMs` is taken away, its branch kept. One with
 * a live user is marked as used now, so its idle time counts from the last time anyone worked there.
 */
export async function sweepWorkspaces(
  stateBase: string,
  project: string,
  options: { liveUsers: LiveUsers; idleMs?: number; now?: () => number },
): Promise<string[]> {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? WORKSPACE_IDLE_MS;
  const removed: string[] = [];
  for (const record of listWorkspaceRecords(stateBase, project)) {
    if (record.status !== "ready") continue;
    const live = await options.liveUsers(record);
    if (live.length > 0) {
      await updateWorkspaceRecord(
        stateBase,
        record.id,
        (r) => r,
        () => new Date(now()),
      );
      continue;
    }
    if (now() - Date.parse(record.last_activity_at) < idleMs) continue;
    const result = await removeWorkspace(stateBase, record.id, { liveUsers: options.liveUsers });
    if (result.ok) removed.push(record.id);
  }
  return removed;
}
