/**
 * What a sandbox opens to an agent's engine of its own sign-in (TASK-M4CA). Not the person's: the person's home is
 * closed, and on macOS claude keeps its sign-in in the keychain under a name made from its config folder, so the
 * person's own sign-in cannot be lent without copying a token that rotates. Each engine has a folder of its own in
 * the state base instead, `<state base>/engines/<engine>`, which the person signs in to once on this machine
 * (`kodel agent login <engine>`); every sandboxed agent of the engine uses it.
 *
 * - claude: a long-lived token (`claude setup-token`) in `oauth-token`; the starter passes it to the engine in its
 *   environment (`CLAUDE_CODE_OAUTH_TOKEN`), and claude's own folder stays the private home's.
 * - codex: its folder is the engine's (`CODEX_HOME`), which `codex login` writes.
 * - opencode: its sign-in file (`opencode auth login` with `XDG_DATA_HOME` there) is linked into the private home.
 *
 * The table is kodel's: which engine a process is comes from the starter, never from a pipeline or an agent.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type EngineAccess, NO_ENGINE_ACCESS } from "./policy";

export const ENGINE_HOMES = "engines";

/** The folder an engine keeps its sign-in in under a sandbox. */
export const engineHomeOf = (stateBase: string, engine: string): string =>
  join(stateBase, ENGINE_HOMES, engine);

/** The engines whose sign-in kodel knows. */
export const SANDBOX_ENGINES = ["claude", "codex", "opencode"] as const;

/** claude's token, as `kodel agent login claude` keeps it. */
export const CLAUDE_TOKEN_FILE = "oauth-token";
export const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

/** The file that says an engine is signed in for the sandbox. */
export function engineSignInFile(stateBase: string, engine: string): string | undefined {
  const home = engineHomeOf(stateBase, engine);
  switch (engine) {
    case "claude":
      return join(home, CLAUDE_TOKEN_FILE);
    case "codex":
      return join(home, "auth.json");
    case "opencode":
      return join(home, "opencode", "auth.json");
    default:
      return undefined;
  }
}

/** Variables that sign an engine in by themselves (a key of the provider): no sign-in folder is needed then. */
const SIGNED_IN_BY_ENV: Readonly<Record<string, readonly string[]>> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", CLAUDE_TOKEN_ENV],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
};

/** Whether the engine can sign in under the sandbox: its folder holds the sign-in, or the environment does. */
export function engineSignedIn(
  stateBase: string,
  engine: string,
  env: Record<string, string | undefined>,
): boolean {
  if ((SIGNED_IN_BY_ENV[engine] ?? []).some((name) => (env[name] ?? "") !== "")) return true;
  const file = engineSignInFile(stateBase, engine);
  return file !== undefined && existsSync(file);
}

/** The variables the starter adds for a sandboxed engine: claude's token, when the person signed it in. */
export function engineStartEnv(stateBase: string, engine: string): Record<string, string> {
  if (engine !== "claude") return {};
  try {
    const token = readFileSync(
      join(engineHomeOf(stateBase, engine), CLAUDE_TOKEN_FILE),
      "utf8",
    ).trim();
    return token === "" ? {} : { [CLAUDE_TOKEN_ENV]: token };
  } catch {
    return {};
  }
}

/** The command a person signs an engine in with for the sandbox (`kodel agent login`), and its variables. */
export function engineLogin(
  stateBase: string,
  engine: string,
): { argv: string[]; env: Record<string, string>; token: boolean } | undefined {
  const home = engineHomeOf(stateBase, engine);
  switch (engine) {
    case "claude":
      return { argv: ["claude", "setup-token"], env: {}, token: true };
    case "codex":
      return { argv: ["codex", "login"], env: { CODEX_HOME: home }, token: false };
    case "opencode":
      return { argv: ["opencode", "auth", "login"], env: { XDG_DATA_HOME: home }, token: false };
    default:
      return undefined;
  }
}

export function engineAccessFor(
  engine: string | undefined,
  ctx: { stateBase: string },
): EngineAccess {
  if (engine === "codex") {
    const home = engineHomeOf(ctx.stateBase, engine);
    return { readPaths: [], writePaths: [home], links: [], env: { CODEX_HOME: home } };
  }
  if (engine === "opencode") {
    const file = engineSignInFile(ctx.stateBase, engine) as string;
    return {
      readPaths: [],
      writePaths: [join(engineHomeOf(ctx.stateBase, engine), "opencode")],
      links: [{ link: join(".local", "share", "opencode", "auth.json"), target: file }],
      env: {},
    };
  }
  return NO_ENGINE_ACCESS;
}
