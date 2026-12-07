/**
 * What a sandbox opens to an agent's engine of its own sign-in (TASK-M4CA). Not the person's: the person's home is
 * closed, and on macOS claude keeps its sign-in in the keychain under a name made from its config folder, so the
 * person's own sign-in cannot be lent without copying a token that rotates. Each engine has a folder of its own in
 * the state base instead, `<state base>/engines/<engine>`, which the person signs in to once on this machine
 * (`kodel agent login <engine>`, the same sandbox); every sandboxed agent of the engine uses that folder.
 *
 * The table is kodel's: which engine a process is comes from the starter (the launcher of the node), never from a
 * pipeline or an agent.
 */
import { join } from "node:path";
import { type EngineAccess, NO_ENGINE_ACCESS } from "./policy";

export const ENGINE_HOMES = "engines";

/** The folder an engine keeps its sign-in in under a sandbox. */
export const engineHomeOf = (stateBase: string, engine: string): string =>
  join(stateBase, ENGINE_HOMES, engine);

/** The engines whose sign-in folder kodel knows. */
export const SANDBOX_ENGINES = ["claude", "codex", "opencode"] as const;

/** The variables that move an engine's own folder into its engine home: the same for the login and the agents. */
export function engineHomeEnv(engine: string, home: string): Record<string, string> {
  switch (engine) {
    case "claude":
      return { CLAUDE_CONFIG_DIR: home };
    case "codex":
      return { CODEX_HOME: home };
    case "opencode":
      // opencode keeps its sign-in in `$XDG_DATA_HOME/opencode/auth.json`; the rest of its data stays private.
      return {};
    default:
      return {};
  }
}

export function engineAccessFor(
  engine: string | undefined,
  ctx: { stateBase: string },
): EngineAccess {
  if (engine === undefined || !(SANDBOX_ENGINES as readonly string[]).includes(engine)) {
    return NO_ENGINE_ACCESS;
  }
  const home = engineHomeOf(ctx.stateBase, engine);
  if (engine === "opencode") {
    return {
      readPaths: [],
      writePaths: [home],
      links: [
        { link: join(".local", "share", "opencode", "auth.json"), target: join(home, "auth.json") },
      ],
      env: {},
    };
  }
  return { readPaths: [], writePaths: [home], links: [], env: engineHomeEnv(engine, home) };
}
