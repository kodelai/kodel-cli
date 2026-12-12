/**
 * The work of the code-host nodes (`pr`, `ci`, `merge`) on the code host of the run's repository, and the two reads
 * an agent gets of it (`pipeline_ci_logs`, `pipeline_ci_rerun`). The node pushes the run's branch itself: an agent
 * only commits and never holds a token. For an https remote on github.com the push gets the node's live GitHub
 * sign-in through a credential helper that reads it from the push's own environment, scoped to that host; any other
 * remote is pushed with the person's own git setup. Nothing is ever pushed to the repository's default branch or to
 * the base of the pull request, and only `HEAD` of the run's worktree goes, to the run's own branch.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  type CheckRun,
  type CodeHost,
  KodelError,
  MERGE_METHODS,
  type MergeMethod,
  type PullRequest,
  parseRemoteUrl,
  type RepoRef,
  type RunHostEffect,
} from "@kodel-ai/pipeline-core";
import { git, readHead } from "./git";
import { githubToken } from "./github-credential";
import type { RunHostAnswer, RunHostContext, RunHostOp } from "./host";
import { type OpenedCodeHost, openCodeHost } from "./plugins/code-host";
import { readPlainFile } from "./sandbox/policy";
import { HARDENED_ENV, HARDENED_GIT } from "./workspace-clones";

/** The variable the push's credential helper reads the token from; set only in the environment of that push. */
export const PUSH_TOKEN_ENV = "KODEL_PUSH_TOKEN";

const GREEN = new Set(["success", "neutral", "skipped"]);

export interface CodeHostRunnerOptions {
  /** The state base (`resolveBase`): the node's GitHub sign-in and the plugins are found under it. */
  base: string;
  /** The project's checkout: its plugin sources say which plugin serves a remote. */
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  /** The node's sign-in of a name, read at each use; the node's GitHub sign-in by default. */
  credential?: (name: string) => Promise<string | undefined>;
  /** Opens the code host of a remote; `openCodeHost` by default (tests give their own). */
  openHost?: (remoteUrl: string) => Promise<OpenedCodeHost | undefined>;
  now?: () => number;
  /** Waits, or rejects when the signal is aborted. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** How often the checks and the pull request are asked again; 10 s by default. */
  pollMs?: number;
  /** How long a pull request may say its mergeability is not computed yet; 60 s by default. */
  mergeableWaitMs?: number;
  /** How long `ci` waits for a first check of the head before it answers `no_ci`; 3 min by default. */
  noChecksAfterMs?: number;
}

/** What the agent's tools read of the checks of the run's head. */
export interface CodeHostRunner {
  /** The work of a `pr`, `ci` or `merge` node. */
  readonly op: RunHostOp;
  /** The tail of the log of each failed check of `sha`. */
  failedLogs(
    ctx: RunHostContext,
    sha: string,
  ): Promise<{ name: string; url?: string; log: string }[]>;
  /** Runs the failed jobs of `sha` again. */
  rerunFailed(ctx: RunHostContext, sha: string): Promise<{ rerun: number }>;
}

/** A refusal of the node, said as its `failed` outcome. */
class Refused extends Error {}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", stop, { once: true });
  });

/**
 * A git credential helper that answers `get` with the token in the variable `name`, and nothing when it is empty.
 * It holds only the name; the token is in the environment of the one git command that runs it.
 */
export function envCredentialHelper(name: string): string {
  const v = `$${name}`;
  return `!f() { test "$1" = get || exit 0; test -n "${v}" || exit 0; echo username=x-access-token; echo "password=${v}"; }; f`;
}

/**
 * The arguments and environment of the push of the run's branch. `token` is given only for an https remote on
 * github.com: the helpers of the machine are set aside (none of them may keep it), ours, scoped to
 * `https://github.com`, reads it from the environment, and TLS is checked whatever a config says. Git is hardened as
 * for a mirror (`HARDENED_GIT`): no hooks (a hook would run with the token in its environment), no `ext::`, no
 * submodules.
 */
export function pushCommand(input: {
  branch: string;
  pushUrl: string;
  token?: string;
  /** Where to push to: the remote `origin` of a worktree by default, or a repository's address (a mirror's push). */
  remote?: string;
  /** What to push: `HEAD` of a worktree by default, or a branch of the node's mirror. */
  source?: string;
}): {
  args: string[];
  env: Record<string, string>;
} {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const token = input.token !== undefined && tokenRemote(input.pushUrl) ? input.token : undefined;
  const withToken =
    token === undefined
      ? []
      : [
          "-c",
          "http.sslVerify=true",
          "-c",
          "credential.helper=",
          "-c",
          `credential.https://github.com.helper=${envCredentialHelper(PUSH_TOKEN_ENV)}`,
        ];
  if (token !== undefined) env[PUSH_TOKEN_ENV] = token;
  return {
    args: [
      ...HARDENED_GIT,
      "-c",
      "push.recurseSubmodules=no",
      ...withToken,
      "push",
      "--quiet",
      "--",
      input.remote ?? "origin",
      `${input.source ?? "HEAD"}:refs/heads/${input.branch}`,
    ],
    env,
  };
}

/**
 * The push that carries the node's token reads nothing of the run's repository but its objects. Its config, the
 * worktree's `commondir` and `config.worktree`, even the `.git` pointer, are the agent's to write, and a proxy, a CA, a
 * TLS switch or a rewrite of the address there would hand the token over (a `-c` cannot outrank a setting scoped to a
 * longer address). So the commit is pushed from an empty bare repository of the node's that borrows the run's objects
 * (`objects/info/alternates`), with the person's own git setup and `pushCommand`'s hardening on top.
 */
export async function pushWithToken(input: {
  /** The run's worktree: only where its objects are is read from it. */
  cwd: string;
  branch: string;
  /** The commit to push. */
  head: string;
  pushUrl: string;
  token: string;
  timeoutMs?: number;
}): Promise<void> {
  const out = await git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    input.cwd,
    {},
    undefined,
    60_000,
  );
  const common = out.stdout.trim();
  if (!isAbsolute(common)) throw new Error("the run's repository was not found");
  const dir = await mkdtemp(join(tmpdir(), "kodel-push-"));
  try {
    await git([...HARDENED_GIT, "init", "--quiet", "--bare", dir], dir, HARDENED_ENV);
    await writeFile(join(dir, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
    // A shallow clone's boundary goes along: without it the push would look for parents it never had. Read without
    // waiting: `commondir` is the agent's to point elsewhere, and a FIFO there would hold the push forever.
    const shallow = readPlainFile(join(common, "shallow"), 64 * 1024 * 1024);
    if (shallow !== undefined) await writeFile(join(dir, "shallow"), shallow);
    const command = pushCommand({
      branch: input.branch,
      pushUrl: input.pushUrl,
      token: input.token,
      remote: input.pushUrl,
      source: input.head,
    });
    await git(
      command.args,
      dir,
      { ...command.env, GIT_DIR: dir },
      undefined,
      input.timeoutMs ?? 300_000,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Whether a push url is one the node's GitHub sign-in is given to: https on github.com. */
export function tokenRemote(url: string): boolean {
  return /^https:\/\//i.test(url.trim()) && parseRemoteUrl(url)?.host === "github.com";
}

const tail = (text: string, max = 2_000): string =>
  text.length > max ? `…${text.slice(-max)}` : text;

const scrub = (text: string, secret: string | undefined): string =>
  secret === undefined || secret === "" ? text : text.split(secret).join("***");

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The checks as the node keeps them: no ids, every field the person and the agent read. */
const checkView = (c: CheckRun, required: boolean) => ({
  name: c.name,
  status: c.status,
  ...(c.conclusion === undefined ? {} : { conclusion: c.conclusion }),
  required,
  ...(c.url === undefined ? {} : { url: c.url }),
});

export function codeHostRunner(o: CodeHostRunnerOptions): CodeHostRunner {
  const env = o.env ?? process.env;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? defaultSleep;
  const pollMs = o.pollMs ?? 10_000;
  const mergeableWaitMs = o.mergeableWaitMs ?? 60_000;
  const noChecksAfterMs = o.noChecksAfterMs ?? 180_000;
  const credential =
    o.credential ??
    (async (name: string) => (name === "github" ? await githubToken(o.base) : undefined));
  const openHost =
    o.openHost ??
    ((remoteUrl: string) =>
      openCodeHost({ base: o.base, projectRoot: o.projectRoot, remoteUrl, env }));

  /** The code host and the repository of the run's `origin`; refused when nothing serves it. */
  async function open(
    ctx: RunHostContext,
  ): Promise<{ host: OpenedCodeHost; repo: RepoRef; remoteUrl: string }> {
    let remoteUrl: string;
    try {
      remoteUrl = (await git(["remote", "get-url", "origin"], ctx.cwd)).stdout.trim();
    } catch {
      throw new Refused("the run's repository has no remote named origin to push to");
    }
    const host = await openHost(remoteUrl);
    if (!host) {
      const where = parseRemoteUrl(remoteUrl)?.host ?? "a local path";
      throw new Refused(
        `no code host serves the remote origin (${where}): add a plugin with the code surface for it`,
      );
    }
    try {
      const repo = await host.resolveRepo(remoteUrl, { signal: ctx.signal });
      if (!repo) throw new Refused(`the code host does not know the repository of origin`);
      return { host, repo, remoteUrl };
    } catch (error) {
      await host.close().catch(() => {});
      throw error;
    }
  }

  /** The run's branch, checked against the base of the pull request and the default branch. */
  async function branchOf(ctx: RunHostContext, ...forbidden: string[]): Promise<string> {
    const branch = ctx.branch;
    if (branch === undefined || branch === "") {
      throw new Refused(
        "the run has no branch of its own (it works in the repository root): the node pushes only a run's branch",
      );
    }
    try {
      await git(["check-ref-format", "--branch", branch], ctx.cwd);
    } catch {
      throw new Refused(`"${branch}" is not a branch name git takes`);
    }
    if (forbidden.includes(branch)) {
      throw new Refused(
        `the run's branch is "${branch}", the repository's default branch or the base of the pull request: the node never pushes there`,
      );
    }
    const current = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], ctx.cwd)
      .then((r) => r.stdout.trim())
      .catch(() => "");
    if (current !== branch) {
      throw new Refused(
        `the run's worktree is ${current === "" ? "not on a branch" : `on "${current}"`}, not on the run's branch "${branch}": commit on the run's branch`,
      );
    }
    return branch;
  }

  /** Push `HEAD` of the run's worktree to the run's branch on origin. */
  async function push(ctx: RunHostContext, branch: string): Promise<string> {
    const head = await readHead(ctx.cwd);
    if (head === undefined) throw new Refused("the run's worktree has no commit to push");
    const pushUrl = (
      await git(["remote", "get-url", "--push", "origin"], ctx.cwd).catch(() => ({ stdout: "" }))
    ).stdout.trim();
    const token = tokenRemote(pushUrl) ? await credential("github") : undefined;
    try {
      if (token === undefined) {
        // The person's own git setup pushes it, as they would by hand.
        const command = pushCommand({ branch, pushUrl, source: head });
        await git(command.args, ctx.cwd, command.env, undefined, 300_000);
      } else {
        await pushWithToken({ cwd: ctx.cwd, branch, head, pushUrl, token });
      }
    } catch (error) {
      throw new Refused(
        `the push of ${branch} was refused: ${tail(scrub(describe(error), token))}`,
      );
    }
    return head;
  }

  async function firstSubject(ctx: RunHostContext): Promise<string | undefined> {
    const range = ctx.baseCommit === undefined ? ["-1"] : ["--reverse", `${ctx.baseCommit}..HEAD`];
    const out = await git(["log", "--format=%s", ...range], ctx.cwd)
      .then((r) => r.stdout)
      .catch(() => "");
    const line = out.split("\n").find((l) => l.trim() !== "");
    return line?.trim();
  }

  async function pr(
    effect: RunHostEffect,
    ctx: RunHostContext,
    host: CodeHost,
    repo: RepoRef,
  ): Promise<RunHostAnswer> {
    const p = effect.params;
    const o = { signal: ctx.signal };
    const defaultBranch = await host.defaultBranch(repo, o);
    const base = typeof p.base === "string" && p.base !== "" ? p.base : defaultBranch;
    const branch = await branchOf(ctx, defaultBranch, base);
    await push(ctx, branch);
    let found = await host.findPr(repo, branch, o);
    const opened = found === undefined;
    if (!found) {
      const fromTask = ctx.task
        ?.split("\n")
        .find((l) => l.trim() !== "")
        ?.trim();
      const title =
        typeof p.title === "string" && p.title.trim() !== ""
          ? p.title.trim()
          : (fromTask ?? (await firstSubject(ctx)) ?? branch);
      found = await host.openPr(
        repo,
        {
          head_ref: branch,
          base_ref: base,
          title: title.slice(0, 256),
          body: typeof p.body === "string" ? p.body : "",
          draft: p.draft !== false,
        },
        o,
      );
    }
    const until = now() + mergeableWaitMs;
    while (found.mergeable === null && now() < until) {
      await sleep(Math.min(pollMs, Math.max(0, until - now())), ctx.signal);
      found = (await host.getPr(repo, found.number, o)) ?? found;
    }
    const result = {
      number: found.number,
      url: found.url,
      head_sha: found.head_sha,
      draft: found.draft,
      base: found.base_ref,
      mergeable: found.mergeable,
      opened,
    };
    if (found.mergeable === false) {
      return {
        outcome: "conflicts",
        result,
        reason: `pull request #${found.number} does not merge into ${found.base_ref}: rebase or merge ${found.base_ref} into the run's branch and resolve the conflicts`,
      };
    }
    return {
      outcome: "passed",
      result,
      reason: `pull request #${found.number} ${opened ? "opened" : "updated"}: ${found.url}`,
    };
  }

  async function ci(
    effect: RunHostEffect,
    ctx: RunHostContext,
    host: CodeHost,
    repo: RepoRef,
  ): Promise<RunHostAnswer> {
    const o = { signal: ctx.signal };
    const retry =
      typeof effect.params.retry === "number" ? Math.max(0, Math.floor(effect.params.retry)) : 0;
    const defaultBranch = await host.defaultBranch(repo, o);
    const branch = await branchOf(ctx, defaultBranch);
    return checksOf(retry, ctx, host, repo, await push(ctx, branch));
  }

  /** Waits for the checks of `head` and says how they went (a `ci` step); reruns the failed ones `retry` times. */
  async function checksOf(
    retry: number,
    ctx: RunHostContext,
    host: CodeHost,
    repo: RepoRef,
    head: string,
  ): Promise<RunHostAnswer> {
    const o = { signal: ctx.signal };
    let reruns = 0;
    let started = now();
    // After a rerun the host may still answer the old, finished checks for a moment: wait for a change.
    let stale: string | undefined;
    for (;;) {
      const { checks, required_known } = await host.checks(repo, head, o);
      const fingerprint = JSON.stringify(checks.map((c) => [c.id, c.status, c.conclusion]));
      // A branch that requires nothing (no protection, or none the host shows) does not make a red check green: when
      // no check is required, every check that ran is.
      const narrowed = required_known && checks.some((c) => c.required);
      const requiredOf = (c: CheckRun) => (narrowed ? c.required : true);
      const view = checks.map((c) => checkView(c, requiredOf(c)));
      if (stale !== undefined && fingerprint === stale && now() - started < noChecksAfterMs) {
        await sleep(pollMs, ctx.signal);
        continue;
      }
      stale = undefined;
      if (checks.length === 0) {
        if (now() - started >= noChecksAfterMs) {
          return {
            outcome: "no_ci",
            result: { head_sha: head, checks: [], reruns, required_known },
            reason: `no check appeared on ${head.slice(0, 12)} within ${Math.round(noChecksAfterMs / 1000)} s`,
          };
        }
        await sleep(pollMs, ctx.signal);
        continue;
      }
      if (checks.some((c) => c.status !== "completed")) {
        await sleep(pollMs, ctx.signal);
        continue;
      }
      const red = checks.filter((c) => !GREEN.has(c.conclusion ?? ""));
      const redRequired = red.filter(requiredOf);
      const result = { head_sha: head, checks: view, reruns, required_known };
      if (red.length === 0) {
        return {
          outcome: "all_passed",
          result,
          reason: `every check of ${head.slice(0, 12)} passed`,
        };
      }
      if (redRequired.length === 0) {
        return {
          outcome: "required_passed",
          result,
          reason: `the required checks of ${head.slice(0, 12)} passed; ${red.map((c) => c.name).join(", ")} did not`,
        };
      }
      if (reruns < retry) {
        await host.rerunFailed(repo, head, o);
        reruns += 1;
        stale = fingerprint;
        started = now();
        await sleep(pollMs, ctx.signal);
        continue;
      }
      return {
        outcome: "required_failed",
        result,
        reason:
          `required checks failed on ${head.slice(0, 12)}: ${redRequired.map((c) => `${c.name} (${c.conclusion ?? "?"})`).join(", ")}` +
          (reruns > 0 ? `, after ${reruns} rerun${reruns === 1 ? "" : "s"}` : "") +
          ". Read their logs with pipeline_ci_logs, fix the cause and commit; the node pushes",
      };
    }
  }

  /** The pull requests the run's steps answered with in one repository (`repo` of a workspace of clones). */
  const numbersOf = (ctx: RunHostContext, repo?: string): number[] =>
    (ctx.pullRequests ?? []).filter((p) => p.repo === repo).map((p) => p.number);

  /**
   * After a restart, the pull request of `branch` that the interrupted attempt merged at exactly `approved`, if it did:
   * the host no longer lists it as open. Only the run's own pull requests are looked at, each as the host tells it now.
   */
  async function mergedBefore(
    host: CodeHost,
    repo: RepoRef,
    branch: string,
    approved: string,
    numbers: readonly number[],
    o: { signal: AbortSignal },
  ): Promise<PullRequest | undefined> {
    for (const number of numbers) {
      const pr = await host.getPr(repo, number, o);
      if (pr?.state === "merged" && pr.head_ref === branch && pr.head_sha === approved) return pr;
    }
    return undefined;
  }

  async function merge(
    effect: RunHostEffect,
    ctx: RunHostContext,
    host: CodeHost,
    repo: RepoRef,
  ): Promise<RunHostAnswer> {
    const p = effect.params;
    const o = { signal: ctx.signal };
    const branch = ctx.branch;
    if (branch === undefined || branch === "") {
      throw new Refused("the run has no branch of its own, so it has no pull request to merge");
    }
    const approved = typeof p.approved_head === "string" ? p.approved_head : undefined;
    const found = await host.findPr(repo, branch, o);
    if (!found) {
      const done =
        effect.restart && approved !== undefined
          ? await mergedBefore(host, repo, branch, approved, numbersOf(ctx), o)
          : undefined;
      if (done !== undefined) {
        return {
          outcome: "passed",
          result: {
            number: done.number,
            url: done.url,
            head_sha: approved,
            ...(done.merged_sha === undefined ? {} : { sha: done.merged_sha }),
            before_restart: true,
          },
          reason: `pull request #${done.number} was merged at the approved head before the restart`,
        };
      }
      throw new Refused(`there is no open pull request of the branch ${branch}`);
    }
    let current: PullRequest = (await host.getPr(repo, found.number, o)) ?? found;
    if (approved === undefined || approved !== current.head_sha) {
      return {
        outcome: "changed_after_approval",
        result: {
          number: current.number,
          url: current.url,
          head_sha: current.head_sha,
          ...(approved === undefined ? {} : { approved_head: approved }),
        },
        reason:
          approved === undefined
            ? `the approval names no commit, and pull request #${current.number} is at ${current.head_sha.slice(0, 12)}: a person approves the commit they see`
            : `pull request #${current.number} is at ${current.head_sha.slice(0, 12)}, not at ${approved.slice(0, 12)} that was approved`,
      };
    }
    if (current.draft && p.ready !== false) current = await host.ready(repo, current.number, o);
    const method: MergeMethod = (MERGE_METHODS as readonly unknown[]).includes(p.method)
      ? (p.method as MergeMethod)
      : "squash";
    const merged = await host.merge(repo, current.number, { expect_head_sha: approved, method }, o);
    const base = { number: current.number, url: current.url, head_sha: approved };
    if (merged.merged) {
      return {
        outcome: "passed",
        result: { ...base, sha: merged.sha },
        reason: `pull request #${current.number} merged as ${merged.sha.slice(0, 12)}`,
      };
    }
    const outcome =
      merged.reason === "head_moved"
        ? "changed_after_approval"
        : merged.reason === "not_mergeable"
          ? "conflicts"
          : "failed";
    return { outcome, result: { ...base, refused: merged.reason }, reason: merged.message };
  }

  /** Opens the code host, does `work`, and closes it; a refusal or an error of the host is `failed`. */
  async function withHost<T>(
    ctx: RunHostContext,
    work: (host: OpenedCodeHost, repo: RepoRef) => Promise<T>,
  ): Promise<T> {
    const { host, repo } = await open(ctx);
    try {
      return await work(host, repo);
    } finally {
      await host.close().catch(() => {});
    }
  }

  type CloneRepoCtx = NonNullable<RunHostContext["repos"]>[number];

  /** Takes the run's branch of a clone into the node's mirror, as data: its head there, and whether it moved past its base. */
  async function intoMirror(r: CloneRepoCtx): Promise<{ head: string; changed: boolean }> {
    if (r.branch === "" || /\.\.|^-|\s/.test(r.branch))
      throw new Refused(`"${r.branch}" is not a branch name`);
    await git(
      [
        ...HARDENED_GIT,
        "fetch",
        "--quiet",
        "--no-tags",
        "--end-of-options",
        r.clone,
        `+refs/heads/${r.branch}:refs/heads/${r.branch}`,
      ],
      r.mirror,
      HARDENED_ENV,
      undefined,
      300_000,
    ).catch((error) => {
      throw new Refused(
        `the run's branch of ${r.name} could not be taken from its clone: ${tail(describe(error))}`,
      );
    });
    const head = (
      await git(
        ["rev-parse", "--verify", "--end-of-options", `refs/heads/${r.branch}^{commit}`],
        r.mirror,
        HARDENED_ENV,
      )
    ).stdout.trim();
    return { head, changed: r.baseCommit === undefined || head !== r.baseCommit };
  }

  /** Pushes the run's branch of a repository from the node's mirror to its address, with the node's own sign-in. */
  async function pushFromMirror(r: CloneRepoCtx): Promise<void> {
    const token = tokenRemote(r.url) ? await credential("github") : undefined;
    const command = pushCommand({
      branch: r.branch,
      pushUrl: r.url,
      remote: r.url,
      source: `refs/heads/${r.branch}`,
      ...(token === undefined ? {} : { token }),
    });
    try {
      await git(command.args, r.mirror, { ...HARDENED_ENV, ...command.env }, undefined, 300_000);
    } catch (error) {
      throw new Refused(
        `the push of ${r.name} was refused: ${tail(scrub(describe(error), token))}`,
      );
    }
  }

  /** Opens the code host of a repository of the workspace, does `work`, and closes it. */
  async function withRepoHost<T>(
    r: CloneRepoCtx,
    ctx: RunHostContext,
    work: (host: OpenedCodeHost, repo: RepoRef, defaultBranch: string) => Promise<T>,
  ): Promise<T> {
    const host = await openHost(r.url);
    if (!host) throw new Refused(`no code host serves the repository ${r.name} (${r.url})`);
    try {
      const o = { signal: ctx.signal };
      const repo = await host.resolveRepo(r.url, o);
      if (!repo) throw new Refused(`the code host does not know the repository ${r.name}`);
      return await work(host, repo, await host.defaultBranch(repo, o));
    } finally {
      await host.close().catch(() => {});
    }
  }

  /**
   * A pull request in each repository of a workspace of clones that has commits past its base (TASK-WS). The node takes
   * the run's branch out of each clone into its own mirror as data, with git hardened, and pushes from the mirror:
   * nothing of the clone the agent wrote (its hooks, its config) takes part in the push.
   */
  async function prs(effect: RunHostEffect, ctx: RunHostContext): Promise<RunHostAnswer> {
    const repos = ctx.repos ?? [];
    const p = effect.params;
    const opened: Record<string, unknown>[] = [];
    const skipped: string[] = [];
    const conflicts: string[] = [];
    for (const r of repos) {
      if (!(await intoMirror(r)).changed) {
        skipped.push(r.name);
        continue;
      }
      await withRepoHost(r, ctx, async (host, repo, defaultBranch) => {
        const o = { signal: ctx.signal };
        const base = typeof p.base === "string" && p.base !== "" ? p.base : defaultBranch;
        if (r.branch === defaultBranch || r.branch === base) {
          throw new Refused(
            `the run's branch of ${r.name} is "${r.branch}", which the node never pushes`,
          );
        }
        await pushFromMirror(r);
        let found = await host.findPr(repo, r.branch, o);
        const isNew = found === undefined;
        if (!found) {
          const fromTask = ctx.task
            ?.split("\n")
            .find((l) => l.trim() !== "")
            ?.trim();
          const title =
            typeof p.title === "string" && p.title.trim() !== ""
              ? p.title.trim()
              : (fromTask ?? r.branch);
          found = await host.openPr(
            repo,
            {
              head_ref: r.branch,
              base_ref: base,
              title: title.slice(0, 256),
              body: `${typeof p.body === "string" ? p.body : ""}${repos.length > 1 ? `\n\nOne of the pull requests of a change across ${repos.map((x) => x.name).join(", ")}.` : ""}`.trim(),
              draft: p.draft !== false,
            },
            o,
          );
        }
        const until = now() + mergeableWaitMs;
        while (found.mergeable === null && now() < until) {
          await sleep(Math.min(pollMs, Math.max(0, until - now())), ctx.signal);
          found = (await host.getPr(repo, found.number, o)) ?? found;
        }
        if (found.mergeable === false) conflicts.push(r.name);
        opened.push({
          repo: r.name,
          number: found.number,
          url: found.url,
          head_sha: found.head_sha,
          draft: found.draft,
          base: found.base_ref,
          mergeable: found.mergeable,
          opened: isNew,
        });
      });
    }
    const result = { prs: opened, skipped };
    if (opened.length === 0) {
      return {
        outcome: "failed",
        result,
        reason: "no repository of the workspace has commits past its base",
      };
    }
    if (conflicts.length > 0) {
      return {
        outcome: "conflicts",
        result,
        reason: `the pull requests of ${conflicts.join(", ")} do not merge: rebase or merge their base into the run's branch and resolve the conflicts`,
      };
    }
    return {
      outcome: "passed",
      result,
      reason: `${opened.length} pull request(s): ${opened.map((x) => `${String(x.repo)} ${String(x.url)}`).join(", ")}`,
    };
  }

  /** The checks of each repository with commits, pushed from the mirror: the worst of them is the step's outcome. */
  async function cis(effect: RunHostEffect, ctx: RunHostContext): Promise<RunHostAnswer> {
    const retry =
      typeof effect.params.retry === "number" ? Math.max(0, Math.floor(effect.params.retry)) : 0;
    const rank = ["all_passed", "required_passed", "no_ci", "required_failed"];
    const each: { repo: string; answer: RunHostAnswer }[] = [];
    for (const r of ctx.repos ?? []) {
      const { head, changed } = await intoMirror(r);
      if (!changed) continue;
      const answer = await withRepoHost(r, ctx, async (host, repo, defaultBranch) => {
        if (r.branch === defaultBranch) {
          throw new Refused(
            `the run's branch of ${r.name} is the default branch, which the node never pushes`,
          );
        }
        await pushFromMirror(r);
        return checksOf(retry, ctx, host, repo, head);
      });
      each.push({ repo: r.name, answer });
    }
    if (each.length === 0) {
      return {
        outcome: "failed",
        reason: "no repository of the workspace has commits past its base",
      };
    }
    const worst = each.reduce((a, b) =>
      rank.indexOf(b.answer.outcome) > rank.indexOf(a.answer.outcome) ? b : a,
    );
    return {
      outcome: worst.answer.outcome,
      result: {
        repos: each.map((e) => ({
          repo: e.repo,
          outcome: e.answer.outcome,
          ...((e.answer.result as object) ?? {}),
        })),
      },
      reason: each.map((e) => `${e.repo}: ${e.answer.reason ?? e.answer.outcome}`).join("; "),
    };
  }

  /**
   * Merges the pull request of each repository at exactly the head a person approved (the map the gate's id names):
   * every one is checked first, and a single one that moved merges none.
   */
  async function merges(effect: RunHostEffect, ctx: RunHostContext): Promise<RunHostAnswer> {
    const p = effect.params;
    const approved = typeof p.approved_head === "string" ? p.approved_head : undefined;
    const heads = approved === undefined ? undefined : ctx.headsOf?.(approved);
    if (heads === undefined) {
      return {
        outcome: "changed_after_approval",
        result: { ...(approved === undefined ? {} : { approved_head: approved }) },
        reason:
          "the approval names no heads of the workspace's repositories: a person approves the commits they see",
      };
    }
    const work = (ctx.repos ?? []).filter(
      (r) => heads[r.name] !== undefined && heads[r.name] !== r.baseCommit,
    );
    if (work.length === 0)
      return { outcome: "failed", reason: "the approved heads add nothing past the bases" };
    const found: { r: CloneRepoCtx; number: number; draft: boolean }[] = [];
    const moved: string[] = [];
    // Merged by an attempt a restart interrupted, at the approved head: not merged again.
    const already: Record<string, unknown>[] = [];
    for (const r of work) {
      await withRepoHost(r, ctx, async (host, repo) => {
        const o = { signal: ctx.signal };
        const open = await host.findPr(repo, r.branch, o);
        if (!open) {
          const head = heads[r.name] as string;
          const done = effect.restart
            ? await mergedBefore(host, repo, r.branch, head, numbersOf(ctx, r.name), o)
            : undefined;
          if (done !== undefined) {
            already.push({
              repo: r.name,
              number: done.number,
              ...(done.merged_sha === undefined ? {} : { sha: done.merged_sha }),
              before_restart: true,
            });
            return;
          }
          throw new Refused(`there is no open pull request of ${r.name}'s branch ${r.branch}`);
        }
        const current = (await host.getPr(repo, open.number, o)) ?? open;
        if (current.head_sha !== heads[r.name])
          moved.push(`${r.name} #${current.number} is at ${current.head_sha.slice(0, 12)}`);
        found.push({ r, number: current.number, draft: current.draft });
      });
    }
    if (moved.length > 0) {
      return {
        outcome: "changed_after_approval",
        result: { approved_head: approved, moved },
        reason: `not what was approved, so nothing was merged: ${moved.join(", ")}`,
      };
    }
    const method: MergeMethod = (MERGE_METHODS as readonly unknown[]).includes(p.method)
      ? (p.method as MergeMethod)
      : "squash";
    const merged: Record<string, unknown>[] = [...already];
    for (const f of found) {
      const sha = heads[f.r.name] as string;
      const done = await withRepoHost(f.r, ctx, async (host, repo) => {
        const o = { signal: ctx.signal };
        if (f.draft && p.ready !== false) await host.ready(repo, f.number, o);
        return host.merge(repo, f.number, { expect_head_sha: sha, method }, o);
      });
      if (!done.merged) {
        return {
          outcome:
            done.reason === "head_moved"
              ? "changed_after_approval"
              : done.reason === "not_mergeable"
                ? "conflicts"
                : "failed",
          result: { merged, refused: { repo: f.r.name, number: f.number, reason: done.reason } },
          reason: `${f.r.name} #${f.number} was not merged (${done.message})${merged.length > 0 ? `; merged before it: ${merged.map((m) => String(m.repo)).join(", ")}` : ""}`,
        };
      }
      merged.push({ repo: f.r.name, number: f.number, sha: done.sha });
    }
    return {
      outcome: "passed",
      result: { merged },
      reason: `merged ${merged.map((m) => `${String(m.repo)} #${String(m.number)}`).join(", ")}`,
    };
  }

  const op: RunHostOp = async (effect, ctx) => {
    if (ctx.repos !== undefined && ctx.repos.length > 0) {
      try {
        return effect.op === "pr"
          ? await prs(effect, ctx)
          : effect.op === "ci"
            ? await cis(effect, ctx)
            : await merges(effect, ctx);
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        if (error instanceof Refused) return { outcome: "failed", reason: error.message };
        return { outcome: "failed", reason: `the code host could not do this: ${describe(error)}` };
      }
    }
    try {
      return await withHost(ctx, (host, repo) =>
        effect.op === "pr"
          ? pr(effect, ctx, host, repo)
          : effect.op === "ci"
            ? ci(effect, ctx, host, repo)
            : merge(effect, ctx, host, repo),
      );
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      if (error instanceof Refused) return { outcome: "failed", reason: error.message };
      if (error instanceof KodelError) {
        return { outcome: "failed", reason: `${error.code}: ${error.message}` };
      }
      return { outcome: "failed", reason: `the code host could not do this: ${describe(error)}` };
    }
  };

  const toKodel = (error: unknown): never => {
    if (error instanceof Refused) throw new KodelError("INVALID_ARGUMENTS", error.message);
    throw error;
  };

  return {
    op,
    failedLogs: (ctx, sha) =>
      withHost(ctx, (host, repo) => host.failedLogs(repo, sha, { signal: ctx.signal })).catch(
        toKodel,
      ),
    rerunFailed: (ctx, sha) =>
      withHost(ctx, (host, repo) => host.rerunFailed(repo, sha, { signal: ctx.signal })).catch(
        toKodel,
      ),
  };
}
