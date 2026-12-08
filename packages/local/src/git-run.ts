/**
 * Running git: the hardened configuration, the deadline, and the checks of what goes to it as an argument. Apart from
 * `git.ts` because the hook (`kodel-hook.js`) imports it: the hook's bundle must stay small, and `git.ts` pulls in the
 * patches and their matcher (minimatch), which `scripts/check-artifact.mjs` keeps out of it.
 */
import { execFile } from "node:child_process";
import { devNull } from "node:os";

export interface GitResult {
  stdout: string;
}

/** How much time is left for work made of several git calls. */
export interface Deadline {
  remainingMs(): number;
}

export const deadlineIn = (ms: number): Deadline => {
  const end = Date.now() + ms;
  return { remainingMs: () => end - Date.now() };
};

/** Thrown when the time ran out; its text starts with `deadline:` so the journal says what it was. */
export class DeadlineError extends Error {
  constructor() {
    super("deadline: git took longer than the time allowed for recording the changes");
  }
}

// The same rule as `isTreeId` of the core. Not imported: this file is in the bundle of the hook, which
// must stay small, and the core is not.
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** A tree id from a file the agent can write must be one before git sees it as an argument. */
export function checkTreeId(value: unknown, what: string): string {
  if (typeof value !== "string" || !OBJECT_ID.test(value)) {
    throw new Error(`${what} is not a git object id`);
  }
  return value;
}

/**
 * The way from the top of the repository down to `cwd`, `/`-free at the ends; empty at the top, or
 * when `cwd` is not in a repository (a project then has no folder of its own inside a worktree).
 */
export async function repoPrefix(cwd: string): Promise<string> {
  try {
    const { stdout } = await git(["rev-parse", "--show-prefix"], cwd);
    return stdout.trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** Configuration that would let the repository run something on our behalf, switched off. */
export const SAFE_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  // A log read would otherwise run the `gpg.program` the repository names to show a signature.
  "-c",
  "log.showSignature=false",
];

/**
 * Hooks off, for the calls of a snapshot. Only there: the worktrees kodel makes should still run the
 * hooks of the project the person set up, but a snapshot reads the tree the agent has just been writing.
 */
export const NO_HOOKS = ["-c", `core.hooksPath=${devNull}`];

/** The git command in an argument list, past options such as `-c key=value`: what an error names. */
export function commandName(args: string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-c") i += 1;
    else if (!arg.startsWith("-")) return arg;
  }
  return args[0] ?? "";
}

/** Run git with the hardened configuration; the one place the local adapters start it. */
export function git(
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
  input?: string,
  timeoutMs?: number,
): Promise<GitResult> {
  return new Promise((resolveResult, reject) => {
    const child = execFile(
      "git",
      [...SAFE_CONFIG, ...args],
      {
        cwd,
        env: { ...process.env, ...env },
        maxBuffer: 256 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: "SIGKILL" as const }),
      },
      (error, stdout, stderr) => {
        if (error) {
          // `killed` is also set when the output outgrew the buffer; that is not the time running out.
          const tooMuch = (error as { code?: string }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          if (timeoutMs !== undefined && (error as { killed?: boolean }).killed && !tooMuch) {
            reject(new DeadlineError());
            return;
          }
          const detail = (stderr || error.message).trim();
          reject(new Error(`git ${commandName(args)} failed: ${detail}`));
        } else {
          resolveResult({ stdout });
        }
      },
    );
    child.stdin?.on("error", () => undefined); // a failing git reports through the callback
    child.stdin?.end(input ?? "");
  });
}
