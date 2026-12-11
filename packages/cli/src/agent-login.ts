/**
 * `kodel agent login <engine>` (TASK-M4CA): signs an engine in for the sandbox of the agents on this machine. A
 * sandboxed agent cannot read the person's home, where the engine keeps its own sign-in, so each engine gets a folder
 * of its own in the state base (`engines.ts` of the sandbox). A person's command: it writes a credential.
 *
 * claude: `claude setup-token` makes a long-lived token, which this command keeps (mode 0600); `--token-stdin` reads
 * one made elsewhere. codex and opencode: their own login runs with their folder moved there.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  CLAUDE_TOKEN_FILE,
  engineHomeOf,
  engineLogin,
  engineSignedIn,
  engineSignInFile,
  resolveBase,
  SANDBOX_ENGINES,
} from "@kodel-ai/local";
import type { AgentContext } from "./agent-commands";
import { plain } from "./plain";

/** A token as `claude setup-token` prints it: no whitespace, of a sane length. */
const TOKEN = /^[A-Za-z0-9._~+/=-]{20,4096}$/;

export interface AgentLoginOptions {
  tokenStdin?: boolean;
}

export interface AgentLoginDeps {
  /** Runs the engine's own login in this terminal; returns its exit code. */
  run?: (argv: string[], env: Record<string, string | undefined>) => number;
  /** Reads what the person pastes (or stdin with `--token-stdin`). */
  readToken?: (question: string | undefined) => Promise<string>;
}

const runInherit = (argv: string[], env: Record<string, string | undefined>): number => {
  const r = spawnSync(argv[0] as string, argv.slice(1), { stdio: "inherit", env });
  if (r.error) throw r.error;
  return r.status ?? 1;
};

const readAll = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * What the person pastes: `claude setup-token` wraps its long token over two lines, and a paste of both, or of one
 * line after the other, is one token. The lines are read until an empty one, then joined.
 */
export const askPastedToken = async (
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<string> => {
  const lines = createInterface({ input, output, terminal: false });
  output.write(question);
  try {
    return await new Promise<string>((resolve) => {
      const got: string[] = [];
      lines.on("line", (line) => {
        if (line.trim() !== "") {
          got.push(line);
          return;
        }
        if (got.length > 0) resolve(got.join(""));
      });
      lines.on("close", () => resolve(got.join("")));
    });
  } finally {
    lines.close();
  }
};

/** A token of `claude setup-token`: its prefix, and at least the length it has (a cut paste is refused). */
const CLAUDE_TOKEN = /^sk-ant-oat\d+-[A-Za-z0-9_-]{80,}$/;

export async function runAgentLogin(
  ctx: AgentContext,
  engine: string,
  opts: AgentLoginOptions,
  deps: AgentLoginDeps = {},
): Promise<void> {
  const base = resolveBase(ctx.environment);
  const login = engineLogin(base, engine);
  if (login === undefined) {
    ctx.fail(`kodel knows no sign-in of ${plain(engine)} (one of: ${SANDBOX_ENGINES.join(", ")})`);
  }
  const home = engineHomeOf(base, engine);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const run = deps.run ?? runInherit;
  if (login.token) {
    let token: string;
    if (opts.tokenStdin === true) {
      token = await (deps.readToken ?? (async () => readAll()))(undefined);
    } else {
      ctx.out(
        `Running \`${login.argv.join(" ")}\`: sign in, then paste the token it prints (all its lines) and press Enter on an empty line.\n`,
      );
      const code = run(login.argv, ctx.environment);
      if (code !== 0) ctx.fail(`${plain(login.argv.join(" "))} exited with ${code}`);
      token = await (deps.readToken ?? askPastedToken)("Token: ");
    }
    // A wrapped paste: the line break and the indent of the second line are not part of the token.
    token = token.replace(/\s+/g, "");
    if (!TOKEN.test(token)) ctx.fail("that is not a token of claude (one word, no spaces)");
    if (token.startsWith("sk-ant-oat") && !CLAUDE_TOKEN.test(token)) {
      ctx.fail(
        "that token looks cut (it is shorter than claude's tokens): paste all of it, both lines if it was wrapped",
      );
    }
    const file = join(home, CLAUDE_TOKEN_FILE);
    // A name of its own, created only if nothing is there: a link left in the folder is never written through.
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
    ctx.out(`${plain(engine)}: signed in for the sandbox (${plain(file)})\n`);
    return;
  }
  const file = engineSignInFile(base, engine) as string;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const code = run(login.argv, { ...ctx.environment, ...login.env });
  if (code !== 0) ctx.fail(`${plain(login.argv.join(" "))} exited with ${code}`);
  if (!engineSignedIn(base, engine, {})) {
    ctx.fail(`${plain(login.argv.join(" "))} left no sign-in in ${plain(file)}`);
  }
  ctx.out(`${plain(engine)}: signed in for the sandbox (${plain(file)})\n`);
}
