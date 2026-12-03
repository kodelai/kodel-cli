/**
 * Which engines this machine can start, as `kodel agent doctor` finds them, without the doctor's
 * output (`GET /v1/engines`, `docs/web.md`). The program of an engine is the one of its profile: the
 * `engines` block of a project is never read here, so nothing a worker could write into the config is run.
 */
import type { EngineView } from "@kodel-ai/node-client";
import { agentProfile } from "./agent-profiles";
import { execChild, findOnPath } from "./worker-launcher-session";

export interface ProbeOptions {
  environment: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  /** Finds a program on the PATH of the node; for tests. */
  find?: (program: string, path: string | undefined) => Promise<string | undefined>;
  /** Runs a program with `--version`; for tests. Rejects or gives no text when it does not answer. */
  exec?: (
    program: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ stdout: string; timedOut?: boolean }>;
  /** Per program, default 5 s. */
  timeoutMs?: number;
}

const ENGINES = ["claude", "codex", "opencode"] as const;
const PROBE_TIMEOUT_MS = 5_000;
const VERSION_SHAPE = /^\d+(\.\d+){0,3}([-+.\w]*)?$/;
const VERSION_FIRST = /\d+(?:\.\d+){1,3}(?:[-+][\w.]+)?/;
const VERSION_MAX = 40;
const PRINTED_MAX = 1024;
const LINE_MAX = 80;
const LINE_SHAPE = /^[\w .()/-]*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** A program and what it printed for `--version`, when it printed anything. */
export interface ProgramProbe {
  path?: string;
  stdout?: string;
}

/**
 * Finds a program and runs it with `--version`. Shared with `kodel agent doctor`, which chooses the program
 * and the timeout itself.
 */
export async function probeProgram(
  program: string,
  run: {
    find: (program: string) => Promise<string | undefined>;
    version: (program: string) => Promise<string | undefined>;
  },
): Promise<ProgramProbe> {
  const path = program.includes("/") ? program : await run.find(program);
  if (path === undefined) return {};
  const stdout = await run.version(program).catch(() => undefined);
  return stdout === undefined ? { path } : { path, stdout };
}

/** Whatever the program printed, cut down to a version number or nothing: its text is never passed on. */
function versionOf(stdout: string | undefined): string | undefined {
  if (stdout === undefined || stdout.length > PRINTED_MAX || CONTROL.test(stdout)) return undefined;
  // A version line is short and plain; anything else (a token, a stack trace) is not passed on.
  const line = stdout.trim().split(/\r?\n/, 1)[0] ?? "";
  if (line.length > LINE_MAX || !LINE_SHAPE.test(line)) return undefined;
  const first = line.match(VERSION_FIRST)?.[0];
  if (first === undefined || first.length > VERSION_MAX || !VERSION_SHAPE.test(first)) {
    return undefined;
  }
  return first;
}

export async function probeEngines(options: ProbeOptions): Promise<EngineView[]> {
  if (options.platform === "win32") {
    return ENGINES.map((name) => ({
      name,
      found: false,
      problem: "agents do not run on Windows",
    }));
  }
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const find =
    options.find ??
    ((program: string, path: string | undefined) => findOnPath(program, { PATH: path }));
  const exec = options.exec ?? defaultExec;
  return Promise.all(
    ENGINES.map(async (name): Promise<EngineView> => {
      const program = agentProfile(name)?.program ?? name;
      const probe = await probeProgram(program, {
        find: (p) => find(p, options.environment.PATH),
        version: (p) => runVersion(exec, p, timeoutMs),
      }).catch(() => ({}) as ProgramProbe);
      if (probe.path === undefined) {
        return { name, found: false, problem: `${program} is not on the PATH of the node` };
      }
      const version = versionOf(probe.stdout);
      if (version === undefined) {
        return {
          name,
          found: true,
          path: probe.path,
          problem: `\`${program} --version\` printed no version`,
        };
      }
      return { name, found: true, path: probe.path, version };
    }),
  );
}

type ProbeExec = NonNullable<ProbeOptions["exec"]>;

const defaultExec: ProbeExec = async (program, args, timeoutMs) => {
  const result = await execChild(program, args, { timeoutMs });
  return result.code === null ? { stdout: "", timedOut: true } : { stdout: result.stdout };
};

/** A program that ignores the timeout of its exec is given up on a second later; the answer is then nothing. */
async function runVersion(
  exec: ProbeExec,
  program: string,
  timeoutMs: number,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs + 1_000);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([exec(program, ["--version"], timeoutMs), gaveUp]);
    if (result === undefined || result.timedOut === true) return undefined;
    return result.stdout;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
