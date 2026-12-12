/**
 * The code host contract: what a plugin's `code` surface implements (a pull request, its checks, a merge) so the
 * engine, not an agent, opens, watches and merges the pull request of a run. One contract for every host (GitHub
 * first, GitLab later); push is not part of it, git is one for all of them and the node does it. Pure: no network,
 * no clock; what reads an answer of a plugin here checks it, so a broken plugin fails closed.
 */
import { KodelError } from "./errors";
import type { CallOptions } from "./tasks";

/** The version of the code host contract; a plugin's code host is written for it. */
export const CODE_CONTRACT = 1;

/** A repository on a code host: `github.com`, `kodelai`, `kodel`. */
export interface RepoRef {
  host: string;
  owner: string;
  name: string;
}

export interface PullRequest {
  number: number;
  url: string;
  head_sha: string;
  head_ref: string;
  base_ref: string;
  draft: boolean;
  state: "open" | "closed" | "merged";
  /** `null` while the host has not computed it yet. */
  mergeable: boolean | null;
  merged_sha?: string;
}

export const CHECK_STATUSES = ["queued", "in_progress", "completed"] as const;
export const CHECK_CONCLUSIONS = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
] as const;

export interface CheckRun {
  id: string;
  name: string;
  status: (typeof CHECK_STATUSES)[number];
  conclusion?: (typeof CHECK_CONCLUSIONS)[number];
  /** Required by the branch's protection or its rulesets. */
  required: boolean;
  url?: string;
}

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export type MergeResult =
  | { merged: true; sha: string }
  | { merged: false; reason: "head_moved" | "not_mergeable" | "refused"; message: string };

/** The longest tail of one failed check's log a host returns. */
export const CODE_LOG_TAIL_BYTES = 64 * 1024;

export interface NewPullRequest {
  head_ref: string;
  base_ref: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface CodeHost {
  readonly contract: 1;
  /** The repository a remote url names, or undefined when it is not on this host. */
  resolveRepo(remoteUrl: string, o: CallOptions): Promise<RepoRef | undefined>;
  defaultBranch(repo: RepoRef, o: CallOptions): Promise<string>;
  /** The open pull request of a branch, if there is one. */
  findPr(repo: RepoRef, headRef: string, o: CallOptions): Promise<PullRequest | undefined>;
  openPr(repo: RepoRef, input: NewPullRequest, o: CallOptions): Promise<PullRequest>;
  getPr(repo: RepoRef, number: number, o: CallOptions): Promise<PullRequest | undefined>;
  /** Every check of a commit; `required_known: false` when the host would not say which are required. */
  checks(
    repo: RepoRef,
    sha: string,
    o: CallOptions,
  ): Promise<{ checks: CheckRun[]; required_known: boolean }>;
  /** The tail of the log of each failed check of a commit, at most `CODE_LOG_TAIL_BYTES` each. */
  failedLogs(
    repo: RepoRef,
    sha: string,
    o: CallOptions,
  ): Promise<{ name: string; url?: string; log: string }[]>;
  rerunFailed(repo: RepoRef, sha: string, o: CallOptions): Promise<{ rerun: number }>;
  /** Mark a draft pull request ready for review. */
  ready(repo: RepoRef, number: number, o: CallOptions): Promise<PullRequest>;
  /** Merge exactly `expect_head_sha`: a head that moved is refused, never merged. */
  merge(
    repo: RepoRef,
    number: number,
    input: { expect_head_sha: string; method: MergeMethod },
    o: CallOptions,
  ): Promise<MergeResult>;
}

/** The methods of a code host, as a plugin serves them (`code.<name>`). */
export const CODE_METHODS = [
  "resolveRepo",
  "defaultBranch",
  "findPr",
  "openPr",
  "getPr",
  "checks",
  "failedLogs",
  "rerunFailed",
  "ready",
  "merge",
] as const;
export type CodeMethod = (typeof CODE_METHODS)[number];

/**
 * The host name and the path of a git remote url (`git@github.com:o/r.git`, `https://github.com/o/r`,
 * `ssh://git@github.com:22/o/r.git`), lower-cased host without a port; undefined for a local path or anything else.
 */
export function parseRemoteUrl(url: string): { host: string; path: string } | undefined {
  const text = url.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([a-zA-Z0-9.-]+):(?!\/\/)([^\s]+)$/.exec(text);
  const full = /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?([a-zA-Z0-9.-]+)(?::\d+)?\/([^\s]+)$/.exec(
    text,
  );
  if (full) {
    host = full[1] as string;
    path = full[2] as string;
  } else if (scp && !/^[a-zA-Z]$/.test(scp[1] as string)) {
    host = scp[1] as string;
    path = scp[2] as string;
  } else return undefined;
  path = path.replace(/\/+$/, "").replace(/\.git$/, "");
  if (path === "" || path.split("/").some((p) => p === "" || p === "." || p === "..")) {
    return undefined;
  }
  return { host: host.toLowerCase(), path };
}

/** The repository of a remote url on a host whose repositories are `<owner>/<name>`. */
export function repoOfRemote(url: string, host: string): RepoRef | undefined {
  const parsed = parseRemoteUrl(url);
  if (!parsed || parsed.host !== host.toLowerCase()) return undefined;
  const parts = parsed.path.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, name] = parts as [string, string];
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) return undefined;
  return { host: parsed.host, owner, name };
}

// ── reading what a plugin answers (fail closed) ──────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const bad = (what: string, plugin?: string): KodelError =>
  new KodelError(
    "CODE_ADAPTER_FAILED",
    `${plugin ? `plugin "${plugin}": ` : ""}the code host answered ${what}`,
    undefined,
    plugin ? { plugin } : undefined,
  );

export function readRepoRef(v: unknown, plugin?: string): RepoRef | undefined {
  if (v === null || v === undefined) return undefined;
  if (
    !isRecord(v) ||
    typeof v.host !== "string" ||
    typeof v.owner !== "string" ||
    typeof v.name !== "string" ||
    v.host === "" ||
    v.owner === "" ||
    v.name === ""
  ) {
    throw bad("a repository that is not {host, owner, name}", plugin);
  }
  return { host: v.host, owner: v.owner, name: v.name };
}

export function readPullRequest(v: unknown, plugin?: string): PullRequest {
  if (
    !isRecord(v) ||
    typeof v.number !== "number" ||
    !Number.isInteger(v.number) ||
    v.number < 1 ||
    typeof v.url !== "string" ||
    typeof v.head_sha !== "string" ||
    !SHA.test(v.head_sha) ||
    typeof v.head_ref !== "string" ||
    typeof v.base_ref !== "string" ||
    typeof v.draft !== "boolean" ||
    (v.state !== "open" && v.state !== "closed" && v.state !== "merged") ||
    !(v.mergeable === null || typeof v.mergeable === "boolean") ||
    (v.merged_sha !== undefined && (typeof v.merged_sha !== "string" || !SHA.test(v.merged_sha)))
  ) {
    throw bad("a pull request that cannot be read", plugin);
  }
  const pr: PullRequest = {
    number: v.number,
    url: v.url,
    head_sha: v.head_sha,
    head_ref: v.head_ref,
    base_ref: v.base_ref,
    draft: v.draft,
    state: v.state,
    mergeable: v.mergeable,
  };
  if (typeof v.merged_sha === "string") pr.merged_sha = v.merged_sha;
  return pr;
}

export function readChecks(
  v: unknown,
  plugin?: string,
): { checks: CheckRun[]; required_known: boolean } {
  if (!isRecord(v) || !Array.isArray(v.checks) || typeof v.required_known !== "boolean") {
    throw bad("checks that are not {checks, required_known}", plugin);
  }
  const checks = v.checks.map((c): CheckRun => {
    if (
      !isRecord(c) ||
      typeof c.id !== "string" ||
      typeof c.name !== "string" ||
      !(CHECK_STATUSES as readonly unknown[]).includes(c.status) ||
      (c.conclusion !== undefined &&
        !(CHECK_CONCLUSIONS as readonly unknown[]).includes(c.conclusion)) ||
      typeof c.required !== "boolean" ||
      (c.url !== undefined && typeof c.url !== "string")
    ) {
      throw bad("a check that cannot be read", plugin);
    }
    const run: CheckRun = {
      id: c.id,
      name: c.name,
      status: c.status as CheckRun["status"],
      required: c.required,
    };
    if (c.conclusion !== undefined) run.conclusion = c.conclusion as CheckRun["conclusion"];
    if (typeof c.url === "string") run.url = c.url;
    return run;
  });
  return { checks, required_known: v.required_known };
}

export function readFailedLogs(
  v: unknown,
  plugin?: string,
): { name: string; url?: string; log: string }[] {
  if (!Array.isArray(v)) throw bad("logs that are not a list", plugin);
  return v.map((l) => {
    if (
      !isRecord(l) ||
      typeof l.name !== "string" ||
      typeof l.log !== "string" ||
      (l.url !== undefined && typeof l.url !== "string")
    ) {
      throw bad("a log that cannot be read", plugin);
    }
    // The cap is kept here too, whatever the plugin did: a log goes to an agent and to the history.
    const log = l.log.length > CODE_LOG_TAIL_BYTES ? l.log.slice(-CODE_LOG_TAIL_BYTES) : l.log;
    return typeof l.url === "string" ? { name: l.name, url: l.url, log } : { name: l.name, log };
  });
}

export function readMergeResult(v: unknown, plugin?: string): MergeResult {
  if (isRecord(v) && v.merged === true && typeof v.sha === "string" && SHA.test(v.sha)) {
    return { merged: true, sha: v.sha };
  }
  if (
    isRecord(v) &&
    v.merged === false &&
    (v.reason === "head_moved" || v.reason === "not_mergeable" || v.reason === "refused") &&
    typeof v.message === "string"
  ) {
    return { merged: false, reason: v.reason, message: v.message.slice(0, 4_000) };
  }
  throw bad("a merge result that cannot be read", plugin);
}
