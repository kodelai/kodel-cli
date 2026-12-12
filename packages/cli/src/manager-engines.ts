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
  setManagerSettings,
  startManagerSession,
} from "@kodel-ai/local";
import { connectorToolName, type ModelChoice, redactText } from "@kodel-ai/pipeline-core";
import type { ManagerConfig, RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { AgentProfile } from "./agent-profiles";
import { agentProfile } from "./agent-profiles";
import type { Exec } from "./claude-worker";
import { probeClaudeModels } from "./engine-models-probe";
import {
  claudeManagerArgv,
  claudeManagerArgvProblem,
  claudeManagerMcpConfig,
} from "./manager-claude";
import {
  codexManagerArgv,
  codexManagerArgvProblem,
  codexManagerVersionProblem,
  probeCodexModels,
} from "./manager-codex";
import {
  DEBUG_SLEEP_TOOL,
  MANAGER_NODE_TOOL_NAMES,
  MANAGER_TEST_SLEEP_ENV,
  managerTestSleepFrom,
} from "./manager-node-server";
import {
  opencodeManagerArgv,
  opencodeManagerArgvProblem,
  probeOpencodeModels,
} from "./manager-opencode";
import {
  createManagerService,
  type EngineFacts,
  type ManagerEngineDef,
  ManagerError,
  type ManagerService,
  type ManagerSettingsChange,
  type ManagerSettingsData,
} from "./manager-service";
import { opencodeModel } from "./opencode-worker";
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
  /** Writes the person's settings into the registry (`setManagerSettings` by default; a test keeps them in memory). */
  saveSettings?: (change: ManagerSettingsChange) => Promise<unknown>;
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

/**
 * How long an idle conversation keeps its process: `KODEL_SESSION_IDLE_STOP_S` of the node's environment when it is
 * set (the node's own override), else the person's setting, else the default.
 */
export function managerIdleStopMs(
  environment: Record<string, string | undefined>,
  seconds: number | undefined,
): number {
  if (environment.KODEL_SESSION_IDLE_STOP_S !== undefined || seconds === undefined) {
    return sessionIdleStopMs(environment);
  }
  return seconds * 1000;
}

/** A version as `--version` prints it. */
const VERSION = /(?<![\d.])\d+\.\d+\.\d+(?![\d.])/;
const VERSION_TIMEOUT_MS = 10_000;

/** The version a program prints with `--version`; none when it printed none in time. */
async function programVersion(
  program: string,
  deps: NodeManagersDeps,
): Promise<string | undefined> {
  try {
    const printed = await deps.exec(program, ["--version"], { timeoutMs: VERSION_TIMEOUT_MS });
    return VERSION.exec(printed.stdout)?.[0];
  } catch {
    return undefined;
  }
}

/** What the node knows of an engine's program: on its PATH, the version it prints, signed in. Only for showing. */
async function engineFacts(
  name: string,
  deps: NodeManagersDeps,
  profile: AgentProfile | undefined,
): Promise<EngineFacts> {
  const program = profile?.program ?? name;
  if ((await findOnPath(program, deps.environment)) === undefined) {
    return { installed: false, signed_in: "unknown" };
  }
  const version = await programVersion(program, deps);
  let signedIn: EngineFacts["signed_in"] = "unknown";
  if (profile !== undefined && profile.signIn === undefined) {
    const probe = await profile.authProbe(deps.exec, deps.clock ?? Date.now).catch(() => undefined);
    if (probe?.known === true) signedIn = probe.loggedIn ? "yes" : "no";
  }
  return { installed: true, ...(version === undefined ? {} : { version }), signed_in: signedIn };
}

/**
 * The engine definition of codex: its own tools switched off (`manager-codex.ts`), every turn read-only, the node's
 * manager server its only MCP server. codex names the conversation (a thread) itself.
 */
export function codexManagerEngine(deps: NodeManagersDeps): ManagerEngineDef {
  const profile = (deps.profile ?? agentProfile)("codex");
  const clock = deps.clock ?? Date.now;
  return {
    name: "codex",
    namesItsConversation: true,
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
    unavailable: async () => {
      if (profile === undefined || profile.managerReady !== true) {
        return "a real run of the manager on codex is not recorded yet (docs/engines.md)";
      }
      const registry = await deps.registry();
      if (registry.managerProblem !== undefined) {
        return `the manager: block of projects.yaml is not used (${registry.managerProblem})`;
      }
      if ((await findOnPath("codex", deps.environment)) === undefined) {
        return "the program codex is not on the PATH of the node";
      }
      const version = await programVersion("codex", deps);
      const versionProblem = codexManagerVersionProblem(version);
      if (versionProblem !== undefined) return versionProblem;
      const probe = await profile.authProbe(deps.exec, clock);
      if (probe.known && !probe.loggedIn) return `codex is not signed in: ${profile.auth.login}`;
      return undefined;
    },
    facts: () => engineFacts("codex", deps, profile),
    models: () => probeCodexModels({ env: deps.environment, cwd: ensureManagerHome(deps.base) }),
    spec: async (input) => {
      const settings = (await deps.registry()).manager;
      const mcpConfig = claudeManagerMcpConfig({
        exec: deps.self.exec,
        args: deps.self.args,
        env: passedEnv(deps.environment, deps.base),
      });
      const argv = codexManagerArgv({ mcpConfig });
      const problem = codexManagerArgvProblem(argv);
      if (problem !== undefined)
        throw new Error(`the manager's command was not started: ${problem}`);
      return {
        argv,
        env: profile?.env(deps.environment) ?? {},
        sdk: {
          engine: "codex",
          permissions: "dontAsk",
          readOnly: true,
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          prompt: input.prompt,
          personText: input.personText,
          ...(input.kodelText === undefined ? {} : { kodelText: input.kodelText }),
          idle_stop_ms: managerIdleStopMs(deps.environment, settings?.idle_stop_s),
          ...(input.resume === undefined ? {} : { resume: input.resume }),
          ...(settings?.wake === false
            ? {}
            : {
                wake: {
                  argv: [deps.self.exec, ...deps.self.args, "manager-children"],
                  env: { ...passedEnv(deps.environment, deps.base) },
                  kind: "children" as const,
                },
              }),
        },
        agent: { engine: "codex" },
      };
    },
  };
}

/**
 * The engine definition of opencode: the rules of its session deny everything but the node's manager server's tools,
 * its one MCP server (`manager-opencode.ts`). opencode needs a model (`provider/model`): a conversation names one.
 */
export function opencodeManagerEngine(deps: NodeManagersDeps): ManagerEngineDef {
  const profile = (deps.profile ?? agentProfile)("opencode");
  return {
    name: "opencode",
    conversationId: (uuid) => profile?.conversationId?.(uuid) ?? uuid,
    needsModel: true,
    // its models have no efforts kodel can set
    efforts: [],
    modelProblem: (model) =>
      opencodeModel(model) === undefined
        ? "opencode names a model as provider/model (openai/gpt-5)"
        : undefined,
    unavailable: async () => {
      if (profile === undefined || profile.managerReady !== true) {
        return "a real run of the manager on opencode is not recorded yet (docs/engines.md)";
      }
      const registry = await deps.registry();
      if (registry.managerProblem !== undefined) {
        return `the manager: block of projects.yaml is not used (${registry.managerProblem})`;
      }
      if ((await findOnPath("opencode", deps.environment)) === undefined) {
        return "the program opencode is not on the PATH of the node";
      }
      return undefined;
    },
    facts: () => engineFacts("opencode", deps, profile),
    models: () => probeOpencodeModels({ env: deps.environment, cwd: ensureManagerHome(deps.base) }),
    spec: async (input) => {
      if (input.model === undefined) {
        throw new Error(
          "opencode needs a model (provider/model): pick one under the message field",
        );
      }
      const settings = (await deps.registry()).manager;
      const mcpConfig = claudeManagerMcpConfig({
        exec: deps.self.exec,
        args: deps.self.args,
        env: passedEnv(deps.environment, deps.base),
      });
      const served = [
        ...MANAGER_NODE_TOOL_NAMES,
        ...(await managerConnectorTools(deps.base, deps.environment)),
        ...(managerTestSleepFrom(deps.environment) === undefined ? [] : [DEBUG_SLEEP_TOOL]),
      ];
      const argv = opencodeManagerArgv({ mcpConfig, served });
      const problem = opencodeManagerArgvProblem(argv, served);
      if (problem !== undefined)
        throw new Error(`the manager's command was not started: ${problem}`);
      return {
        argv,
        env: profile?.env(deps.environment) ?? {},
        sdk: {
          engine: "opencode",
          permissions: "dontAsk",
          readOnly: true,
          model: input.model,
          prompt: input.prompt,
          personText: input.personText,
          ...(input.kodelText === undefined ? {} : { kodelText: input.kodelText }),
          idle_stop_ms: managerIdleStopMs(deps.environment, settings?.idle_stop_s),
          ...(input.sessionId === undefined ? {} : { session: input.sessionId }),
          ...(input.resume === undefined ? {} : { resume: input.resume }),
          ...(settings?.wake === false
            ? {}
            : {
                wake: {
                  argv: [deps.self.exec, ...deps.self.args, "manager-children"],
                  env: { ...passedEnv(deps.environment, deps.base) },
                  kind: "children" as const,
                },
              }),
        },
        agent: { engine: "opencode" },
      };
    },
  };
}

/** The engine definition of claude: closed to the manager server's tools, no built-in tool. */
export function claudeManagerEngine(deps: NodeManagersDeps): ManagerEngineDef {
  const profile = (deps.profile ?? agentProfile)("claude");
  const clock = deps.clock ?? Date.now;
  return {
    name: "claude",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    facts: () => engineFacts("claude", deps, profile),
    // the manager's own program with no server and no tool, asked `initialize` only
    models: async (): Promise<ModelChoice[] | undefined> => {
      const argv = claudeManagerArgv({
        mcpConfig: JSON.stringify({ mcpServers: {} }),
        served: [],
        sessionId: deps.uuid(),
      });
      return probeClaudeModels({
        argv,
        env: {
          ...passedEnv(deps.environment, deps.base),
          ...(profile?.env(deps.environment) ?? {}),
        },
        cwd: ensureManagerHome(deps.base),
      });
    },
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
      // the person's choice for the conversation; one value for the argv and for the sdk, so they agree
      const model = input.model;
      const settings = (await deps.registry()).manager;
      const effort = input.effort;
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
        ...(effort === undefined ? {} : { effort }),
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
          ...(effort === undefined ? {} : { effort }),
          prompt: input.prompt,
          personText: input.personText,
          ...(input.kodelText === undefined ? {} : { kodelText: input.kodelText }),
          // an idle conversation frees its process; the next message continues it
          idle_stop_ms: managerIdleStopMs(deps.environment, settings?.idle_stop_s),
          ...(input.sessionId === undefined ? {} : { session: input.sessionId }),
          ...(input.resume === undefined ? {} : { resume: input.resume }),
          // the holder looks at the agents the conversation started and wakes the manager (stage 4, D-4),
          // unless the person turned the wake-up off
          ...(settings?.wake === false
            ? {}
            : {
                wake: {
                  argv: [deps.self.exec, ...deps.self.args, "manager-children"],
                  env: { ...passedEnv(deps.environment, deps.base) },
                  kind: "children" as const,
                },
              }),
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
  const codex = codexManagerEngine(deps);
  const opencode = opencodeManagerEngine(deps);
  const service = createManagerService({
    sessions: deps.sessions,
    home,
    engines: [claude, codex, opencode],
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
    instructions: async () => (await deps.registry()).manager?.instructions,
  });
  const settings = async (): Promise<ManagerSettingsData> => {
    const registry = await deps.registry();
    const fromEnv = deps.environment.KODEL_SESSION_IDLE_STOP_S !== undefined;
    return {
      instructions: registry.manager?.instructions ?? "",
      idle_stop_s: Math.round(
        managerIdleStopMs(deps.environment, registry.manager?.idle_stop_s) / 1000,
      ),
      ...(fromEnv ? { idle_stop_from_env: true as const } : {}),
      wake: registry.manager?.wake !== false,
      ...(registry.managerProblem === undefined ? {} : { problem: registry.managerProblem }),
    };
  };
  service.settings = settings;
  service.setSettings = async (change: ManagerSettingsChange) => {
    try {
      await (deps.saveSettings ?? ((c) => setManagerSettings(deps.base, c)))(change);
    } catch (error) {
      throw new ManagerError("bad_request", error instanceof Error ? error.message : String(error));
    }
    return settings();
  };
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
