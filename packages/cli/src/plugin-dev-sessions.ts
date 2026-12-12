/**
 * The sessions that develop a plugin on the node (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node"): a
 * conversation of a person with an agent about one plugin, in its working folder `<base>/plugins/dev/<id>`.
 *
 * A conversation is the node's, like one with a manager (`manager-service.ts` runs both): its sessions carry one name
 * `kp-<n>`, live in a place of their own (the working folder is its root), go to sleep when idle and are continued by
 * the next message. What differs:
 *
 * - the session runs in the node's sandbox, its area the working folder: the one folder of the state base a sandbox
 *   opens (`docs/sandbox.md`, "The working folder of a plugin");
 * - it has the file tools and a shell in that folder, and the tools of `kodel mcp --role plugin-dev --plugin <id>`,
 *   served by its holder outside the sandbox: check the folder, try a tool, list the versions. With the node's sandbox
 *   off it has no shell: nothing would fence one;
 * - its rules are the skill `kodel-plugin` (`plugin-dev-rules.ts`), not the manager's.
 *
 * Nothing here accepts a version: that is the person's (`kodel plugin accept`, the window).
 */
import type { PipesSessionAdapter } from "@kodel-ai/local";
import { devPaths, engineSignedIn, engineStartEnv, sandboxSettingsOf } from "@kodel-ai/local";
import {
  redactText,
  type SandboxSettings,
  SessionError,
  type SessionSpec,
  type StartResult,
} from "@kodel-ai/pipeline-core";
import { PLUGIN_ID } from "@kodel-ai/pipeline-core/plugins";
import type { AgentProfile } from "./agent-profiles";
import { agentProfile } from "./agent-profiles";
import type { Exec } from "./claude-worker";
import {
  NODE_SOCKET_PATTERN,
  sdkWorkerArgv,
  WORKER_BINARY_SPELLINGS,
  WORKER_DENIED,
  WORKER_DENIED_COMMANDS,
  workerArgvProblem,
} from "./claude-worker";
import {
  createManagerService,
  type ManagerEngineDef,
  ManagerError,
  type ManagerService,
  type ManagerSessions,
} from "./manager-service";
import { PLUGIN_DEV_RULES } from "./plugin-dev-rules";
import { PLUGIN_DEV_TOOL_NAMES } from "./plugin-dev-server";
import { sessionIdleStopMs } from "./session-idle";
import { findOnPath } from "./worker-launcher-session";

/** The name of a conversation about a plugin: `kp-<n>`, in the place of that plugin. */
export const PLUGIN_DEV_NAME_PREFIX = "kp-";

/** The tools of claude a plugin's session has besides its server's: the files of its folder and a shell there. */
export const PLUGIN_DEV_BUILTINS = ["Read", "Write", "Edit", "Glob", "Grep", "Bash"] as const;

/** Never to a plugin's session: no subagent, no web (its plugin talks to the hosts it declares, not the agent). */
const PLUGIN_DEV_DENIED_BUILTINS = [
  "Agent",
  "Task",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
] as const;

/** The variables the session's server and engine get from the node's: no key, no token. */
const PASSED = [
  "PATH",
  "HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "KODEL_NODE",
  "KODEL_PLUGIN_HOST",
] as const;

const passedEnv = (
  environment: Record<string, string | undefined>,
  base: string,
): Record<string, string> => {
  const env: Record<string, string> = { KODEL_STATE_DIR: base };
  for (const name of PASSED) {
    const value = environment[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return env;
};

export interface PluginDevDeps {
  base: string;
  environment: Record<string, string | undefined>;
  /** This process, so the holder and the session's server are this very build. */
  self: { exec: string; args: readonly string[] };
  /** The place of one plugin's sessions (`pipesAdapter` rooted at its working folder). */
  sessionsOf(work: string): PipesSessionAdapter;
  exec: Exec;
  uuid(): string;
  clock?: () => number;
  /** The sandbox of the node, with the mode in force; the registry's by default. */
  sandbox?: () => Promise<SandboxSettings>;
  profile?: (name: string) => AgentProfile | undefined;
}

/** The server of a plugin's session: this build, `--role plugin-dev --plugin <id>`. */
export const pluginDevServerArgv = (
  self: { exec: string; args: readonly string[] },
  plugin: string,
): string[] => [self.exec, ...self.args, "mcp", "--role", "plugin-dev", "--plugin", plugin];

/**
 * The deny list of a plugin's session: the decision tools, the person's commands in every spelling, the node's socket,
 * and the built-in tools it never has. Its files are fenced by the sandbox, which opens only its folder; without the
 * sandbox (`boxed: false`) the shell is denied whole.
 */
export function pluginDevDenylist(boxed = true): string[] {
  const out: string[] = [...WORKER_DENIED, ...PLUGIN_DEV_DENIED_BUILTINS];
  for (const spelling of WORKER_BINARY_SPELLINGS) {
    for (const verb of WORKER_DENIED_COMMANDS) out.push(`Bash(${spelling} ${verb})`);
  }
  out.push(`Bash(${NODE_SOCKET_PATTERN})`);
  if (!boxed) out.push("Bash");
  return out;
}

/** The tools of a plugin's session; the shell only in the node's sandbox, which fences it. */
export const pluginDevAllowlist = (boxed = true): string[] => [
  ...PLUGIN_DEV_TOOL_NAMES.map((name) => `mcp__kodel__${name}`),
  ...PLUGIN_DEV_BUILTINS.filter((tool) => boxed || tool !== "Bash"),
];

/** The engine of a plugin's session over claude. */
export function claudePluginDevEngine(deps: PluginDevDeps, plugin: string): ManagerEngineDef {
  const profile = (deps.profile ?? agentProfile)("claude");
  const clock = deps.clock ?? Date.now;
  const sandbox = deps.sandbox ?? (() => sandboxSettingsOf(deps.base, deps.environment));
  const work = devPaths(deps.base, plugin).work;
  return {
    name: "claude",
    unavailable: async () => {
      if (profile === undefined) return "claude is not an engine of this kodel";
      if ((await findOnPath("claude", deps.environment)) === undefined) {
        return "the program claude is not on the PATH of the node";
      }
      const settings = await sandbox().catch(() => undefined);
      if (settings === undefined) return "the node's sandbox settings cannot be read";
      if (settings.mode !== "none") {
        if (!engineSignedIn(deps.base, "claude", { ...deps.environment })) {
          return "claude is not signed in for the sandbox: kodel agent login claude";
        }
        return undefined;
      }
      const probe = await profile.authProbe(deps.exec, clock);
      if (probe.known && !probe.loggedIn) return `claude is not signed in: ${profile.auth.login}`;
      return undefined;
    },
    spec: async (input) => {
      const settings = await sandbox();
      const boxed = settings.mode !== "none";
      const serverEnv = passedEnv(deps.environment, deps.base);
      const server = pluginDevServerArgv(deps.self, plugin);
      // The holder serves it over its endpoint and rewrites this config to point there (TASK-M4CA).
      const mcpConfig = JSON.stringify({
        mcpServers: {
          kodel: { command: server[0], args: server.slice(1), env: serverEnv },
        },
      });
      const argv = sdkWorkerArgv({
        prompt: "",
        mcpConfig,
        allowed: pluginDevAllowlist(boxed),
        denied: pluginDevDenylist(boxed),
        permissions: "dontAsk",
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.resume === undefined ? {} : { resume: input.resume }),
        ...(input.model === undefined ? {} : { model: input.model }),
      });
      const problem = workerArgvProblem(argv, { mechanism: "sdk", program: "claude" });
      if (problem !== undefined) {
        throw new Error(`the plugin's session was not started: ${problem}`);
      }
      return {
        argv,
        env: {
          ...(profile?.env(deps.environment) ?? {}),
          ...(boxed ? engineStartEnv(deps.base, "claude") : {}),
        },
        sdk: {
          engine: "claude",
          permissions: "dontAsk",
          ...(input.model === undefined ? {} : { model: input.model }),
          prompt: input.prompt,
          personText: input.personText,
          ...(input.kodelText === undefined ? {} : { kodelText: input.kodelText }),
          idle_stop_ms: sessionIdleStopMs(deps.environment),
          ...(input.sessionId === undefined ? {} : { session: input.sessionId }),
          ...(input.resume === undefined ? {} : { resume: input.resume }),
          mcp: { argv: server, env: serverEnv },
        },
        ...(boxed
          ? {
              sandbox: {
                settings,
                stateBase: deps.base,
                area: work,
                ...(deps.environment.HOME ? { homeDir: deps.environment.HOME } : {}),
              },
            }
          : {}),
        agent: { engine: "claude" },
      };
    },
  };
}

/** Starts the first session of a conversation under the next free `kp-<n>` of the plugin's place. */
async function startPluginDevSession(
  sessions: ManagerSessions,
  spec: Omit<SessionSpec, "name">,
): Promise<StartResult> {
  const taken = (await sessions.list())
    .map((row) => /^kp-([1-9][0-9]{0,8})$/.exec(row.name ?? "")?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  for (let n = Math.max(0, ...taken) + 1, tries = 0; tries < 50; n++, tries++) {
    try {
      return await sessions.start({ ...spec, name: `${PLUGIN_DEV_NAME_PREFIX}${n}` });
    } catch (error) {
      if (error instanceof SessionError && error.code === "NAME_TAKEN") continue;
      throw error;
    }
  }
  throw new SessionError("NAME_TAKEN", "no free session name for this plugin");
}

export interface PluginDevSessions {
  /** The conversations about one plugin; `not_found` when it is not developed on this node. */
  of(plugin: string): Promise<ManagerService>;
}

/** The conversations about the plugins developed on the node: one service a plugin, made when first asked. */
export function createPluginDevSessions(deps: PluginDevDeps): PluginDevSessions {
  const made = new Map<string, ManagerService>();
  return {
    async of(plugin) {
      if (!PLUGIN_ID.test(plugin)) throw new ManagerError("bad_request", "that is not a plugin id");
      const work = devPaths(deps.base, plugin).work;
      const { stat } = await import("node:fs/promises");
      const there = await stat(work).then(
        (s) => s.isDirectory(),
        () => false,
      );
      if (!there) {
        throw new ManagerError("not_found", `plugin "${plugin}" is not developed on this node`);
      }
      let service = made.get(plugin);
      if (service === undefined) {
        service = createManagerService({
          sessions: deps.sessionsOf(work),
          home: work,
          rules: PLUGIN_DEV_RULES,
          who: "the agent that develops a plugin",
          engines: [claudePluginDevEngine(deps, plugin)],
          startNew: startPluginDevSession,
          projects: async () => [],
          taskExists: async () => false,
          redact: (text) => redactText(text),
          uuid: deps.uuid,
        });
        made.set(plugin, service);
      }
      return service;
    },
  };
}
