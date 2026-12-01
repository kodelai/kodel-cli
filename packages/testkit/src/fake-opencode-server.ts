/**
 * A scripted fake `opencode serve` and the fake TUI that joins it (TASK-FHXB), for the tests that drive an sdk session
 * of opencode through the real adapter, the real holder or the built kodel. The program (`fake-opencode-serve.mjs`,
 * plain Node) is put under the engine's own name in a folder, so a launcher finds it on `PATH` and starts it with the
 * argv of the real profile. What it does is said at the top of that file; here: its script, and how a test reads its
 * log.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeOpencodeStep =
  | { say: string }
  /** A shell command that ran, with its output (or failed). */
  | { tool: string; output?: string; error?: boolean }
  /** A kodel tool (`kodel_<name>`); `sub`: called by a subagent, in a child session. `$RUN` is the run the turn names. */
  | { kodel: string; args?: Record<string, unknown>; sub?: boolean }
  /** `pipeline_next_step`, then each step (`do`, a shell command in its workdir) and its completion, to a wait. */
  | { drive: true; do?: string }
  /** A shell command opencode asks permission for, waiting for the answer. */
  | { ask: string }
  /** An edit of this path that a deny rule of the session refused. */
  | { denied: string }
  | { hang: true }
  | { wait: number }
  /** Waits up to this long for a message steered into the turn, then says what entered it. */
  | { steerable: number }
  | { unknown: true }
  /** What an agent with the server's password could do from outside (TASK-3BXC): lift the rules of the session. */
  | { lift: true }
  /** ... or start an MCP server of its own, by this name. */
  | { server: string }
  /** The server ends every event stream (a client opens it again). */
  | { drop: true }
  | { exit: number };

export interface FakeOpencodeTurn {
  steps: FakeOpencodeStep[];
  /** The turn ends `failed`, with an error. */
  error?: boolean;
}

export interface FakeOpencodeServerOptions {
  dir: string;
  name?: string;
  node?: string;
  version?: string;
  turns?: FakeOpencodeTurn[];
  rest?: FakeOpencodeTurn;
  /** Calls of kodel tools go to the server of `mcp.servers.kodel`; without it they are answered `{}`. */
  mcp?: boolean;
  /** kodel's MCP server does not start (its status is `failed`). */
  mcpFails?: boolean;
  /** Sessions of an earlier server, which this one finds by id (opencode keeps them in its database). */
  known?: string[];
  /** Other commands beside it: a name and the argv it stands for. */
  shims?: Record<string, readonly string[]>;
}

export interface FakeOpencodeServer {
  bin: string;
  program: string;
  /** Every entry of the log, oldest first: `start`, `request`, `turn`, `kodel`, `answer`, `tui`, `end`, …. */
  events(): Record<string, unknown>[];
  starts(): Record<string, unknown>[];
  requests(): { method: string; path: string; body: unknown }[];
}

const quote = (part: string): string => `'${part.replaceAll("'", `'\\''`)}'`;

export const FAKE_OPENCODE_PROGRAM = join(import.meta.dir, "fake-opencode-serve.mjs");

export function writeFakeOpencodeServer(options: FakeOpencodeServerOptions): FakeOpencodeServer {
  const { dir } = options;
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "fake-opencode.log");
  const configFile = join(dir, "fake-opencode.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      log,
      version: options.version ?? "2.0.32",
      mcp: options.mcp === true,
      mcpFails: options.mcpFails === true,
      turns: options.turns ?? [],
      known: options.known ?? [],
      ...(options.rest === undefined ? {} : { rest: options.rest }),
    }),
  );
  const executable = (file: string, lines: string[]): string => {
    const path = join(dir, file);
    writeFileSync(path, `${["#!/bin/sh", ...lines].join("\n")}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  // The program finds its script by a variable the shim sets: opencode is started with a clean environment.
  const program = executable(options.name ?? "opencode", [
    `FAKE_OPENCODE_CONFIG=${quote(configFile)} exec ${quote(options.node ?? "node")} ${quote(FAKE_OPENCODE_PROGRAM)} "$@"`,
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
    requests: () =>
      events()
        .filter((e) => e.event === "request")
        .map((e) => ({ method: String(e.method), path: String(e.path), body: e.body })),
  };
}
