/**
 * Where a run or a session works (RWSP), as the line under a feed's header and the Workspace window tell it. Pure: the
 * words and the short forms, from the node's answer.
 */
import type { WorkspacePlace, WorkspaceRepo } from "@kodel-ai/node-client";

/** A press on the line under a feed's header opens the Workspace window: `detail` names the workspace and its project. */
export const WORKSPACE_WINDOW_EVENT = "kodel:workspace-window";
export interface WorkspaceWindowDetail {
  project: string;
  /** `run:<id>` or `session:<wid>`. */
  ws: string;
}

/** The title of a Workspace window: `run r_0my3`, `session k3f9`. */
export function workspaceTitle(ws: string): string {
  if (ws.startsWith("run:")) return `run ${ws.slice(4)}`;
  if (ws.startsWith("session:")) return `session ${ws.slice(8)}`;
  return ws === "main" ? "the project's checkout" : ws;
}

export const runWorkspace = (runId: string): string => `run:${runId}`;
export const sessionWorkspace = (wid: string): string => `session:${wid}`;

/** A home folder (`/Users/x`, `/home/x`, `/root`) as `~`. */
export function homeShort(path: string): string {
  const m = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)(?=\/|$)/.exec(path);
  return m ? `~${path.slice(m[0].length)}` : path;
}

/** A folder short enough for one line: its home as `~`, and past `max` characters only its last two parts. */
export function shortRoot(path: string, max = 40): string {
  const home = homeShort(path);
  if (home.length <= max) return home;
  const parts = home.split("/").filter((p) => p !== "");
  return parts.length <= 2 ? home : `…/${parts.slice(-2).join("/")}`;
}

/** The kind of a working copy in a few words. */
export function placementWords(place: WorkspacePlace): string {
  switch (place.machine.kind) {
    case "worktree":
      return "git worktree";
    case "checkout":
      return place.kind === "main" ? "the project's checkout" : "the project's checkout itself";
    case "folder":
      return "a folder outside git";
    case "container":
      return "a container";
    case "runner":
      return "a runner";
  }
}

/** The repository a feed's line speaks of: the one at the root, else the first. */
export const mainRepo = (place: WorkspacePlace): WorkspaceRepo | undefined =>
  place.repos.find((r) => r.path === "") ?? place.repos[0];

/** `kodel/GH-12` and what it started from, as the line shows them. */
export function branchWords(repo: WorkspaceRepo): { branch: string; base?: string } {
  return {
    branch: repo.branch ?? (repo.head ? `detached @ ${repo.head}` : "detached"),
    ...(repo.base === undefined ? {} : { base: repo.base.ref }),
  };
}

/** `2 uncommitted`, `1 file not committed`: none says nothing. */
export function uncommittedWords(n: number, long = false): string | undefined {
  if (n <= 0) return undefined;
  if (!long) return `${n} uncommitted`;
  return `${n} ${n === 1 ? "file" : "files"} not committed`;
}

/** `3 commits ahead`, `1 behind`: what the branch did since it forked, and what its base did since. */
export function aheadWords(repo: WorkspaceRepo): string | undefined {
  const parts: string[] = [];
  if (repo.ahead !== undefined && repo.ahead > 0) {
    parts.push(`${repo.ahead} ${repo.ahead === 1 ? "commit" : "commits"} ahead`);
  }
  if (repo.behind !== undefined && repo.behind > 0) parts.push(`${repo.behind} behind`);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** What the workspace is in a few words: a session in a run's copy says whose. */
export function sharedWords(place: WorkspacePlace): string | undefined {
  if (place.shared === undefined) return undefined;
  if (place.shared === "main") return "in the project's checkout itself";
  if (place.shared.startsWith("run:")) return `in the worktree of run ${place.shared.slice(4)}`;
  return `in the copy of ${place.shared}`;
}
