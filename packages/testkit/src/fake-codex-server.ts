/**
 * A scripted fake `codex app-server` (TASK-FHXB), for the tests that drive an sdk session of codex through the real
 * adapter, the real holder or the built kodel. The program (`fake-codex-app-server.mjs`, plain Node) is put under the
 * engine's own name in a folder, so a launcher finds it on `PATH` and starts it with the argv of the real profile.
 * What it does is said at the top of that file; here: its script, and how a test reads its log.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeCodexStep =
  | { say: string }
  /** A command that ran (a `commandExecution` item), with its output. */
  | { tool: string; output?: string; error?: boolean }
  /** A kodel tool; `sub`: called by a sub-agent, on a thread of its own. `$RUN` is the run the turn names. */
  | { kodel: string; args?: Record<string, unknown>; sub?: boolean }
  /** `pipeline_next_step`, then each step (`do`, a shell command in its workdir) and its completion, to a wait. */
  | { drive: true; do?: string }
  /** An approval of a command, asked of kodel and waited for. */
  | { ask: string }
  | { hang: true }
  | { wait: number }
  /** Waits up to this long for a message steered into the turn, then says what entered it. */
  | { steerable: number }
  | { limits: number }
  | { unknown: true }
  | { exit: number };

export interface FakeCodexTurn {
  steps: FakeCodexStep[];
  /** The turn ends `failed`, with an error. */
  error?: boolean;
}

export interface FakeCodexServerOptions {
  dir: string;
  name?: string;
  node?: string;
  version?: string;
  turns?: FakeCodexTurn[];
  rest?: FakeCodexTurn;
  /** Calls of kodel tools go to the server of `-c mcp_servers.kodel`; without it they are answered `{}`. */
  mcp?: boolean;
  /** What `codex login status` says. */
  loggedIn?: boolean;
  /** The id `thread/start` names; a random uuid if absent. */
  threadId?: string;
  /** MCP servers of the person's own config that `config/read` names. */
  foreignServers?: string[];
  /** Other commands beside it: a name and the argv it stands for. */
  shims?: Record<string, readonly string[]>;
}

export interface FakeCodexServer {
  bin: string;
  program: string;
  /** Every entry of the log, oldest first: `start`, `connected`, `refused`, `initialize`, `thread`, `turn`, …. */
  events(): Record<string, unknown>[];
  starts(): Record<string, unknown>[];
}

const quote = (part: string): string => `'${part.replaceAll("'", `'\\''`)}'`;

export const FAKE_CODEX_PROGRAM = join(import.meta.dir, "fake-codex-app-server.mjs");

export function writeFakeCodexServer(options: FakeCodexServerOptions): FakeCodexServer {
  const { dir } = options;
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "fake-codex.log");
  const configFile = join(dir, "fake-codex.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      log,
      version: options.version ?? "0.165.0",
      mcp: options.mcp === true,
      loggedIn: options.loggedIn !== false,
      turns: options.turns ?? [],
      foreignServers: options.foreignServers ?? [],
      ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
      ...(options.rest === undefined ? {} : { rest: options.rest }),
    }),
  );
  const executable = (file: string, lines: string[]): string => {
    const path = join(dir, file);
    writeFileSync(path, `${["#!/bin/sh", ...lines].join("\n")}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  // The program finds its script by a variable the shim sets: codex is started with a clean environment.
  const program = executable(options.name ?? "codex", [
    `FAKE_CODEX_CONFIG=${quote(configFile)} exec ${quote(options.node ?? "node")} ${quote(FAKE_CODEX_PROGRAM)} "$@"`,
  ]);
  for (const [shim, argv] of Object.entries(options.shims ?? {})) {
    executable(shim, [`exec ${argv.map(quote).join(" ")} "$@"`]);
  }
  const events = (): Record<string, unknown>[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  return {
    bin: dir,
    program,
    events,
    starts: () => events().filter((e) => e.event === "start"),
  };
}
