#!/usr/bin/env bun
// A node of its own for the worktree this script is in, beside every other one (a person's command):
//
//   bun scripts/try-node.ts [--project <dir>] [--port <n>] [--fresh | --clean | --dry-run] [-- <daemon run options>]
//
// It runs `kodel daemon run` from this worktree's source (no build) with a state folder of its own,
// /tmp/kodel-try/<worktree>, on a port of its own (4400-4499, the same for the worktree each time, the next free one
// when that is taken). The person's ~/.kodel, their node and the nodes of other worktrees are not touched. The first
// time it registers the project (this worktree, or --project) and pauses its queue, so nothing starts on its own.
// The folder is kept between runs (the paired browser and the tokens stay): --fresh starts it again empty, --clean
// removes it and stops. `<state>/kodel` runs any kodel command against this node. Ctrl+C stops the node.
//
// It runs commands that are a person's (`project add`, `project pause`, `daemon run`): they ask for a terminal, and
// an agent does not run this script (AGENTS.md).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const MAIN = join(REPO, "packages/cli/src/main.ts");
const FIRST_PORT = 4400;
const PORTS = 100;

interface Options {
  project: string;
  port?: number;
  fresh: boolean;
  clean: boolean;
  dryRun: boolean;
  daemon: string[];
}

function usage(message?: string): never {
  if (message) process.stderr.write(`try-node: ${message}\n`);
  process.stderr.write(
    "usage: bun scripts/try-node.ts [--project <dir>] [--port <n>] [--fresh | --clean | --dry-run] [-- <daemon run options>]\n",
  );
  process.exit(2);
}

function parse(argv: string[]): Options {
  const options: Options = { project: REPO, fresh: false, clean: false, dryRun: false, daemon: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      options.daemon = argv.slice(i + 1);
      break;
    }
    if (arg === "--project")
      options.project = resolve(argv[++i] ?? usage("--project takes a folder"));
    else if (arg === "--port") {
      const port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) usage("--port takes a port number");
      options.port = port;
    } else if (arg === "--fresh") options.fresh = true;
    else if (arg === "--clean") options.clean = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "-h" || arg === "--help") usage();
    else usage(`unknown option ${arg}`);
  }
  if (options.fresh && options.clean) usage("--fresh and --clean: give one");
  return options;
}

/** A name for the folder, the project id and the MCP server: lowercase letters, digits and dashes. */
export function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return s === "" ? "try" : s;
}

/** The port a worktree starts from: the same each time, spread over the range. */
export function preferredPort(name: string): number {
  const h = createHash("sha256").update(name).digest().readUInt32BE(0);
  return FIRST_PORT + (h % PORTS);
}

function free(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

async function pickPort(name: string): Promise<number> {
  const start = preferredPort(name) - FIRST_PORT;
  for (let i = 0; i < PORTS; i++) {
    const port = FIRST_PORT + ((start + i) % PORTS);
    if (await free(port)) return port;
  }
  throw new Error(`no free port in ${FIRST_PORT}-${FIRST_PORT + PORTS - 1}: pass --port`);
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

async function main(): Promise<number> {
  const options = parse(process.argv.slice(2));
  const name = slug(basename(REPO));
  const id = slug(basename(options.project));
  const state = join("/tmp/kodel-try", name);
  const wrapper = join(state, "kodel");

  if (options.clean) {
    if (!options.dryRun) rmSync(state, { recursive: true, force: true });
    process.stdout.write(`${options.dryRun ? "would remove" : "removed"} ${state}\n`);
    return 0;
  }
  if (!existsSync(join(options.project, ".git"))) {
    usage(`${options.project} is not a git checkout: pass --project`);
  }
  const port = options.port ?? (await pickPort(name));
  const registered = !options.fresh && existsSync(join(state, "projects.yaml"));
  const env: Record<string, string | undefined> = { ...process.env, KODEL_STATE_DIR: state };
  delete env.KODEL_ENGINE;

  const plan = [
    `worktree   ${REPO}`,
    `state      ${state}${options.fresh ? " (made again)" : registered ? " (kept)" : " (new)"}`,
    `project    ${id} = ${options.project}${registered ? "" : " (registered now, its queue paused)"}`,
    `window     http://127.0.0.1:${port}`,
    `MCP        http://127.0.0.1:${port}/v1/node/mcp (turn it on in Settings -> MCP access)`,
    `kodel      ${wrapper} <command>   (this node's kodel)`,
    "",
    "Claude Code, in the folder you test from, after you made a token:",
    `  claude mcp add --transport http --scope local kodel-try-${name} http://127.0.0.1:${port}/v1/node/mcp --header "Authorization: Bearer <token>"`,
    `  claude mcp remove kodel-try-${name}   (when done)`,
    "",
  ];
  process.stdout.write(`${plan.join("\n")}\n`);
  if (options.dryRun) return 0;

  if (options.fresh) rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(
    wrapper,
    `#!/bin/sh\nKODEL_STATE_DIR=${quote(state)} exec bun ${quote(MAIN)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);

  const kodel = (args: string[]) =>
    spawnSync("bun", [MAIN, ...args], { cwd: options.project, env, stdio: "inherit" }).status;
  if (!registered) {
    if (kodel(["project", "add", "--id", id]) !== 0) return 1;
    if (kodel(["project", "pause", id]) !== 0) return 1;
  }

  const node = spawn("bun", [MAIN, "daemon", "run", "--port", String(port), ...options.daemon], {
    cwd: options.project,
    env,
    stdio: "inherit",
  });
  // Ctrl+C reaches the node through the terminal; this process only waits for it.
  process.on("SIGINT", () => undefined);
  process.on("SIGTERM", () => node.kill("SIGTERM"));
  return await new Promise<number>((done) => node.on("exit", (code) => done(code ?? 0)));
}

if (import.meta.main) process.exit(await main());
