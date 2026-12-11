/**
 * Keeps the checkout of a project of the node up to date with `origin` (`sync` of the project's settings,
 * `docs/workspaces.md`, "Keeping the checkout up to date"): its main branch is fetched and, when the checkout is on that
 * branch with no change of its own, moved forward to it. Nothing else is ever done to the checkout: no other branch is
 * switched to, no change is overwritten, no history is rewritten. What could not be done is said, in kodel's words.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git";

/** A branch name as the catalog keeps it (`project-repositories.ts`). */
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const FETCH_TIMEOUT_MS = 60_000;

export type CheckoutSync =
  | { kind: "moved"; from: string; to: string }
  | { kind: "up_to_date" }
  /** The checkout is not on the main branch: it is fetched, not moved. */
  | { kind: "other_branch"; branch: string | undefined }
  /** The checkout has changes of its own to tracked files. */
  | { kind: "changes" }
  /** The checkout has commits that are not on origin's branch: a fast-forward is not possible. */
  | { kind: "diverged" }
  | { kind: "unreachable" }
  | { kind: "failed" };

/** One line for the node's log, in kodel's words: git's own may hold an address with a credential. */
export function describeCheckoutSync(branch: string, result: CheckoutSync): string {
  switch (result.kind) {
    case "moved":
      return `the checkout is brought up to date with origin/${branch} (${result.from.slice(0, 7)}..${result.to.slice(0, 7)})`;
    case "up_to_date":
      return `the checkout is up to date with origin/${branch}`;
    case "other_branch":
      return `the checkout is on ${result.branch ?? "no branch"}, not ${branch}: it is not brought up to date`;
    case "changes":
      return `the checkout has changes of its own: it is not brought up to date with origin/${branch}`;
    case "diverged":
      return `the checkout has commits that origin/${branch} has not: it is not brought up to date`;
    case "unreachable":
      return `origin could not be fetched: the checkout is not brought up to date with origin/${branch}`;
    case "failed":
      return `the checkout could not be brought up to date with origin/${branch}`;
  }
}

const revision = (root: string, ref: string) =>
  git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root).then(
    (r) => r.stdout.trim() || undefined,
    () => undefined,
  );

/** Fetches `branch` of origin into the checkout and moves the checkout forward to it when that is safe. */
export async function syncCheckout(root: string, branch: string): Promise<CheckoutSync> {
  if (!BRANCH.test(branch) || branch.includes("..")) return { kind: "failed" };
  // A hook the repository carries would run as the person: none runs, for the fetch or the merge.
  const hooks = await mkdtemp(join(tmpdir(), "kodel-hooks-"));
  const env = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: hooks,
  };
  try {
    const remote = `refs/remotes/origin/${branch}`;
    try {
      await git(
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--end-of-options",
          "origin",
          `+refs/heads/${branch}:${remote}`,
        ],
        root,
        env,
        undefined,
        FETCH_TIMEOUT_MS,
      );
    } catch {
      return { kind: "unreachable" };
    }
    const current = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], root).then(
      (r) => r.stdout.trim() || undefined,
      () => undefined,
    );
    if (current !== branch) return { kind: "other_branch", branch: current };
    const head = await revision(root, "HEAD");
    const target = await revision(root, remote);
    if (target === undefined) return { kind: "failed" };
    if (head === target) return { kind: "up_to_date" };
    // Untracked files do not stop it; a merge that would overwrite one refuses on its own. A submodule is not entered:
    // git would run `status` there with the submodule's own configuration, which an agent may have written.
    const status = await git(
      ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"],
      root,
      { GIT_OPTIONAL_LOCKS: "0" },
    ).catch(() => undefined);
    if (status === undefined) return { kind: "failed" };
    if (status.stdout.trim() !== "") return { kind: "changes" };
    if (head !== undefined) {
      const ancestor = await git(["merge-base", "--is-ancestor", head, target], root).then(
        () => true,
        () => false,
      );
      if (!ancestor) {
        // origin moved back or the checkout has commits of its own: either way, nothing is rewritten.
        const behind = await git(["merge-base", "--is-ancestor", target, head], root).then(
          () => true,
          () => false,
        );
        return behind ? { kind: "up_to_date" } : { kind: "diverged" };
      }
    }
    try {
      await git(["merge", "--ff-only", "--quiet", "--no-edit", target], root, env);
    } catch {
      return { kind: "failed" };
    }
    return { kind: "moved", from: head ?? "", to: target };
  } finally {
    await rm(hooks, { recursive: true, force: true });
  }
}

/**
 * What the node runs at each look of a project (`syncCheckout` of its runtime): reads the settings, and at most every
 * `interval_s` brings the checkout up to date; says a line when what it found changes, and each move. Never throws.
 */
export function createCheckoutSyncer(deps: {
  /** The project's `sync` settings and its main branch, read at each call; `undefined` when it has none to sync. */
  read(): Promise<{ enabled: boolean; interval_s: number; branch?: string }>;
  log(line: string): void;
  now?: () => number;
  sync?: (branch: string) => Promise<CheckoutSync>;
}): () => Promise<void> {
  const now = deps.now ?? Date.now;
  let at: number | undefined;
  let said: string | undefined;
  return async () => {
    try {
      const settings = await deps.read();
      if (!settings.enabled || settings.branch === undefined) {
        said = undefined;
        at = undefined;
        return;
      }
      const t = now();
      if (at !== undefined && t - at < settings.interval_s * 1000) return;
      at = t;
      const branch = settings.branch;
      const result = await (
        deps.sync ?? (() => Promise.resolve({ kind: "failed" } as CheckoutSync))
      )(branch);
      const line = describeCheckoutSync(branch, result);
      if (result.kind === "moved" || line !== said) deps.log(line);
      said = result.kind === "moved" ? describeCheckoutSync(branch, { kind: "up_to_date" }) : line;
    } catch (error) {
      deps.log(
        `the checkout was not brought up to date (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  };
}
