/**
 * The engines a manager of the node can run on and the service the node's web server gets (TASK-JEGN stage 4). An
 * engine is listed only when its profile says `managerReady` (a manager closure and a recorded real run exist for
 * it, `docs/engines.md`), its program is on the PATH of the node, and its sign-in is not known to be missing.
 */
import {
  ensureManagerHome,
  nodeProjectFolder,
  openTaskService,
  type PipesSessionAdapter,
  startManagerSession,
} from "@kodel-ai/local";
import { connectorToolName, redactText } from "@kodel-ai/pipeline-core";
import type { ManagerConfig, RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { AgentProfile } from "./agent-profiles";
import { agentProfile } from "./agent-profiles";
import type { Exec } from "./claude-worker";
import {
  claudeManagerArgv,
  claudeManagerArgvProblem,
  claudeManagerMcpConfig,
} from "./manager-claude";
import {
  DEBUG_SLEEP_TOOL,
  MANAGER_NODE_TOOL_NAMES,
  MANAGER_TEST_SLEEP_ENV,
  managerTestSleepFrom,
} from "./manager-node-server";
import {
  createManagerService,
  type ManagerEngineDef,
  type ManagerService,
} from "./manager-service";
import { sessionIdleStopMs } from "./session-idle";
import { findOnPath } from "./worker-launcher-session";

/** The variables a manager's MCP server passes on to the agents it starts: not keys, not tokens. */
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
  "CLAUDE_CONFIG_DIR",
] as const;

export interface NodeManagersDeps {
  /** The state base of the node. */
  base: string;
  environment: Record<string, string | undefined>;
  /** This process, so the holder and the manager's server are this very build. */
  self: { exec: string; args: readonly string[] };
  /** The manager place's adapter (`pipesAdapter` rooted at `manager-home`). */
  sessions: PipesSessionAdapter;
  /** The registry as it is now (projects and the `manager:` block). */
  registry(): Promise<{
    projects: RegistryEntry[];
    manager?: ManagerConfig;
    managerProblem?: string;
  }>;
  exec: Exec;
  clock?: () => number;
  uuid(): string;
  /** The profiles of the engines (the table by default); a test may leave one `managerReady`. */
  profile?: (name: string) => AgentProfile | undefined;
}

const passedEnv = (
  environment: Record<string, string | undefined>,
  base: string,
): Record<string, string> => {
  const env: Record<string, string> = { KODEL_STATE_DIR: base };
  for (const name of PASSED) {
    const value = environment[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  const sleep = managerTestSleepFrom(environment);
  if (sleep !== undefined) env[MANAGER_TEST_SLEEP_ENV] = String(sleep);
  return env;
};

/** The engine definition of claude: closed to the manager server's tools, no built-in tool. */
export function claudeManagerEngine(deps: NodeManagersDeps): ManagerEngineDef {
  const profile = (deps.profile ?? agentProfile)("claude");
  const clock = deps.clock ?? Date.now;
  return {
    name: "claude",
    unavailable: async () => {
      if (profile === undefined || profile.managerReady !== true) {
        return "a real run of the manager on claude is not recorded yet (docs/engines.md)";
      }
      const registry = await deps.registry();
      if (registry.managerProblem !== undefined) {
        return `the manager: block of projects.yaml is not used (${registry.managerProblem})`;
      }
      if ((await findOnPath("claude", deps.environment)) === undefined) {
        return "the program claude is not on the PATH of the node";
      }
      const probe = await profile.authProbe(deps.exec, clock);
      if (probe.known && !probe.loggedIn) return `claude is not signed in: ${profile.auth.login}`;
      return undefined;
    },
    spec: async (input) => {
      // the person's choice in the manager: block; one value for the argv and for the sdk, so they agree
      const model = input.model ?? (await deps.registry()).manager?.engines.claude?.model;
      const mcpConfig = claudeManagerMcpConfig({
        exec: deps.self.exec,
        args: deps.self.args,
        env: passedEnv(deps.environment, deps.base),
      });
      // The connectors granted to the manager (TASK-YX58): its server serves them, so its allow list names them.
      const served = [
        ...MANAGER_NODE_TOOL_NAMES,
        ...(await managerConnectorTools(deps.base, deps.environment)),
        ...(managerTestSleepFrom(deps.environment) === undefined ? [] : [DEBUG_SLEEP_TOOL]),
      ];
      const argv = claudeManagerArgv({
        mcpConfig,
        served,
        ...(model === undefined ? {} : { model }),
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.resume === undefined ? {} : { resume: input.resume }),
      });
      const problem = claudeManagerArgvProblem(argv, {
        program: "claude",
        served,
      });
      // read back before anything is started, as a worker's is
      if (problem !== undefined)
        throw new Error(`the manager's command was not started: ${problem}`);
      return {
        argv,
        env: profile?.env(deps.environment) ?? {},
        sdk: {
          engine: "claude",
          permissions: "dontAsk",
          ...(model === undefined ? {} : { model }),
          prompt: input.prompt,
          personText: input.personText,
          ...(input.kodelText === undefined ? {} : { kodelText: input.kodelText }),
          // an idle conversation frees its process; the next message continues it
          idle_stop_ms: sessionIdleStopMs(deps.environment),
          ...(input.sessionId === undefined ? {} : { session: input.sessionId }),
          ...(input.resume === undefined ? {} : { resume: input.resume }),
          // the holder looks at the agents the conversation started and wakes the manager (stage 4, D-4)
          wake: {
            argv: [deps.self.exec, ...deps.self.args, "manager-children"],
            env: { ...passedEnv(deps.environment, deps.base) },
            kind: "children" as const,
          },
        },
        agent: { engine: "claude" },
      };
    },
  };
}

/** The conversations of the node: the service behind `/v1/managers`. */
export function createNodeManagers(deps: NodeManagersDeps): ManagerService {
  const home = ensureManagerHome(deps.base);
  const claude = claudeManagerEngine(deps);
  const service = createManagerService({
    sessions: deps.sessions,
    home,
    engines: [claude],
    startNew: (sessions, spec) => startManagerSession(sessions, spec),
    projects: async () => (await deps.registry()).projects.map(({ id }) => ({ id })),
    taskExists: async (project, key) => {
      const entry = (await deps.registry()).projects.find((p) => p.id === project);
      if (entry === undefined) return false;
      try {
        const opened = await openTaskService({
          storeRoot: nodeProjectFolder(deps.base, entry.id),
          root: entry.path,
          env: { ...process.env, KODEL_STATE_DIR: deps.base },
        });
        const found = await opened.service.get({ key });
        return found.ok === true;
      } catch {
        return false;
      }
    },
    redact: (text) => redactText(text),
    uuid: deps.uuid,
  });
  const sleep = managerTestSleepFrom(deps.environment);
  return sleep === undefined ? service : withTestSleep(service, sleep);
}

/**
 * A test of slow answers: each message to a manager also asks it to call `debug_sleep` first, since the server's
 * instructions alone are not followed reliably in a conversation that goes on.
 */
export function withTestSleep(service: ManagerService, seconds: number): ManagerService {
  const note = (text: string) =>
    `${text}\n\n(A test of slow answers on this node: call ${DEBUG_SLEEP_TOOL} with seconds ${seconds} first, then answer.)`;
  return {
    ...service,
    start: (input) => service.start({ ...input, text: note(input.text) }),
    send: (id, input) => service.send(id, { ...input, text: note(input.text) }),
  };
}

/** The connectors' tools of the node's manager (`<connector>__<tool>`), approved and granted now; none on a fault. */
export async function managerConnectorTools(
  base: string,
  environment: Record<string, string | undefined>,
): Promise<string[]> {
  try {
    const { managerConnectorSource } = await import("@kodel-ai/local");
    const { source, scope } = managerConnectorSource(base, environment);
    const o = { signal: AbortSignal.timeout(30_000) };
    const names: string[] = [];
    for (const c of await source.list(scope, o)) {
      if (c.facts.grant === undefined) continue;
      for (const t of await source.tools(c.id, scope, o))
        names.push(connectorToolName(c.id, t.name));
    }
    return names;
  } catch {
    return [];
  }
}
