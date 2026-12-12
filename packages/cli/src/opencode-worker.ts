/**
 * opencode-specific (TASK-FHXB, written against opencode 2.0.32): the profile of opencode as a background agent, which
 * it is only by `worker: sdk`, and the engine adapter that drives it. kodel starts one private `opencode serve --stdio`
 * per session on a port of 127.0.0.1 the system picks, gives it a password in its environment only (Basic auth, user
 * `opencode`), and speaks its HTTP API, its events coming as server-sent events over the runtime's own `fetch` (Node
 * 22, Bun), no package.
 *
 * What the spike of opencode showed, and this follows:
 * - The person's own config is kept out by an empty `OPENCODE_CONFIG_DIR` (their MCP servers, plugins, agents and
 *   commands), the project's by `OPENCODE_DISABLE_PROJECT_CONFIG` (which drops `AGENTS.md` too: it comes back as an
 *   absolute `instructions` entry). The sign-in stays: opencode keeps it in its own database.
 * - kodel's server is the one MCP server (`mcp.servers.kodel`, its role and limits in its argv, the state base in its
 *   `environment`, no Code Mode, a long call for a step's check). Its tools are `kodel_<tool>`.
 * - The session is created with kodel's id and kodel's rules: `dontAsk` denies everything but a list equal to claude's,
 *   `auto` allows everything that is not denied; the deny list is written for both spellings of a path. Whatever
 *   opencode still asks is refused at once.
 * - A subagent works in a child session; its kodel calls are calls of the session, and its end is not the turn's.
 * - A message sent during a turn enters it at the next step (`steer`); the native TUI joins live beside the holder.
 * - TASK-3BXC: the agent can read the password of its server (`ps -E` of its parent), and with it lift its rules, add
 *   an MCP server without the session's mark, run commands outside the rules and read every provider's credential.
 *   Nothing in this version closes that. The holder only ends the session as soon as its stream shows the rules of the
 *   session changed by someone else, or an MCP server other than kodel's (`OPENCODE_TAMPERED`).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  type EngineAdapter,
  type EngineEvent,
  type EngineListener,
  type EngineReady,
  type EngineSession,
  type EngineStart,
  MCP_TOKEN_ENV,
  type PermissionRequest,
  spawnEngine,
  WORKER_ENGINES,
  type WorkerPermissions,
} from "@kodel-ai/local";
import { type SdkCapabilities, sdkCapabilities } from "@kodel-ai/pipeline-core";
import type { AgentProfile, ProfileWorkerArgv } from "./agent-profiles";
import { RECORDED_SENT_KEY, type StreamReplay } from "./claude-sdk";
import { digest } from "./claude-stream";
import {
  type AuthProbe,
  NODE_SOCKET_PATTERN,
  resumePrompt,
  WORKER_BINARY_SPELLINGS,
  WORKER_DENIED,
  WORKER_DENIED_COMMANDS,
  WORKER_DENIED_PATHS,
  waitCommandProblem,
  workerEnv,
  workerMcpConfig,
  workerPrompt,
  workerWaitCommand,
} from "./claude-worker";

export const OPENCODE_ENGINE = "opencode";

/**
 * What opencode declares (D-12): an interrupt, a message that enters a running turn (at its next step), and its own
 * TUI joining a live session (each in its recorded streams, TC-60). It says nothing of usage limits.
 */
export const OPENCODE_CAPABILITIES: SdkCapabilities = sdkCapabilities({
  interrupt: true,
  steer: true,
  // `POST /api/session/{id}/model`: the model of the next turns (`provider/model`)
  setModel: true,
  nativeAttach: "live",
});

/** The events the native channel may release: each carries a finished value. Never a delta. */
export const OPENCODE_WHOLE_EVENTS: ReadonlySet<string> = new Set([
  "session.text.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.step.ended",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.usage.updated",
  "permission.replied",
]);

/** The events of opencode 2.0.32 that kodel reads or leaves aside knowingly; any other is said once. */
export const OPENCODE_KNOWN_EVENTS: ReadonlySet<string> = new Set(
  (
    "server.connected,server.heartbeat,server.instance.disposed,worktree.resolved,project.updated," +
    "integration.updated,provider.updated,model.updated,agent.updated,command.updated,skill.updated," +
    "websearch.updated,reference.updated,plugin.updated,vcs.branch.updated,session.created,session.updated," +
    "session.deleted,session.inbox.enqueued,session.inbox.delivered,session.inbox.removed," +
    "session.instructions.updated,session.execution.started,session.execution.succeeded," +
    "session.execution.interrupted,session.execution.failed,session.step.started,session.step.streamed," +
    "session.step.ended,session.step.failed,session.text.started,session.text.delta,session.text.ended," +
    "session.reasoning.started,session.reasoning.delta,session.reasoning.ended,session.tool.input.started," +
    "session.tool.input.delta,session.tool.input.ended,session.tool.called,session.tool.progress," +
    "session.tool.success,session.tool.failed,session.usage.updated,session.permissions,session.retry.scheduled," +
    "session.error,permission.asked,permission.replied,mcp.status.changed,mcp.resources.changed," +
    "mcp.tools.changed,shell.created,shell.exited,models-dev.refreshed"
  ).split(","),
);

/** A kodel tool as opencode names it: the server, an underscore, the tool. */
export const OPENCODE_KODEL_PREFIX = "kodel_";
export const isOpencodeKodelCall = (name: string): boolean =>
  name.startsWith(OPENCODE_KODEL_PREFIX);

/** Why kodel refused what opencode asked; opencode hands it to the model. */
export const OPENCODE_DENY_MESSAGE = "kodel refuses every permission request";

/** How long a step's check may keep a kodel tool call open: a node may run an hour. */
export const OPENCODE_EXECUTION_MS = 3_600_000;
export const OPENCODE_MCP_STARTUP_MS = 30_000;
/** How many times in a row the event stream is opened again after the server ended it. */
export const OPENCODE_STREAM_TRIES = 5;
/** How long the adapter waits for the server to say where it listens, and for an answer to a request. */
export const OPENCODE_LISTEN_MS = 30_000;
export const OPENCODE_REQUEST_MS = 60_000;

const SUMMARY_CHARS = 300;
const STDERR_KEEP = 2048;

/** The holder's name for the one MCP server of the session; any other is the agent's own (TASK-3BXC). */
const KODEL_SERVER = "kodel";

// ── the profile ─────────────────────────────────────────────────────────────

/** `opencode serve` as kodel starts it: on stdin (it ends when its input closes), a port the system picks, loopback. */
export const OPENCODE_SERVE: readonly string[] = [
  "serve",
  "--stdio",
  "--port",
  "0",
  "--hostname",
  "127.0.0.1",
];

/**
 * kodel's own words after `opencode serve …` in the argv of the record: the config the server is given and the rules
 * of the session. The adapter takes them out before it starts the server (the config goes in its environment, the
 * rules over its API); they stay in the record, where `workerArgvProblem` reads them back.
 */
export const OPENCODE_CONFIG_FLAG = "--kodel-config";
export const OPENCODE_RULES_FLAG = "--kodel-permissions";

/** The tools of opencode that are the counterparts of claude's list (`Read, Write, Edit, Glob, Grep, Bash, Agent`). */
export const OPENCODE_TOOLS = [
  "read",
  "edit",
  "glob",
  "grep",
  "shell",
  "subagent",
  "external_directory",
] as const;

/** opencode's own config files in a project: a worker never writes them (they could add a server). */
const OPENCODE_DENIED_PATHS = ["opencode.json", "opencode.jsonc", ".opencode/**"];

/** The kodel tools a worker never calls, as claude's deny list names them (`mcp__kodel__<tool>`). */
const DECISION_TOOLS = WORKER_DENIED.map((name) => name.replace(/^mcp__kodel__/, ""));

export interface OpencodeRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** A rule as the lists of the profile spell it: the action, a space, the resource (which may hold spaces). */
const ruleText = (action: string, resource: string): string => `${action} ${resource}`;
const ruleOf = (text: string, effect: OpencodeRule["effect"]): OpencodeRule => {
  const at = text.indexOf(" ");
  return at < 0
    ? { action: text, resource: "*", effect }
    : { action: text.slice(0, at), resource: text.slice(at + 1), effect };
};

/** What a worker may use: every kodel tool its server serves but the decision tools, then claude's counterparts. */
export function opencodeAllowlist(served: readonly string[]): string[] {
  const decisions = new Set<string>(DECISION_TOOLS);
  return [
    ...served
      .filter((name) => !decisions.has(name))
      .map((name) => ruleText(`${OPENCODE_KODEL_PREFIX}${name}`, "*")),
    ...OPENCODE_TOOLS.map((tool) => ruleText(tool, "*")),
  ];
}

/**
 * What a worker may never do, in both modes: write the files the engine owns and opencode's own config (each path
 * as the session folder spells it and under any folder, `*` crossing `/`: a path of the main checkout is spelled
 * from the canonical repository), write the state base, run a person's command in any spelling of the binary
 * (`kodel wait` too: its holder watches the run for it), call a decision tool.
 */
export function opencodeDenylist(_root: string, stateBase: string): string[] {
  const out: string[] = [];
  for (const path of [...WORKER_DENIED_PATHS, ...OPENCODE_DENIED_PATHS]) {
    out.push(ruleText("edit", path), ruleText("edit", `*/${path}`));
  }
  out.push(ruleText("edit", `${stateBase.replace(/\/+$/, "")}/*`));
  for (const spelling of WORKER_BINARY_SPELLINGS) {
    for (const verb of WORKER_DENIED_COMMANDS) out.push(ruleText("shell", `${spelling} ${verb}`));
  }
  out.push(ruleText("shell", NODE_SOCKET_PATTERN));
  for (const tool of DECISION_TOOLS) out.push(ruleText(`${OPENCODE_KODEL_PREFIX}${tool}`, "*"));
  return out;
}

/**
 * The rules of the session (the contract's table; the last rule that matches wins): `dontAsk` denies everything and
 * allows the list, `auto` allows everything; the deny list comes last in both.
 */
export function opencodeRules(
  permissions: WorkerPermissions,
  allowed: readonly string[],
  denied: readonly string[],
): OpencodeRule[] {
  return permissions === "auto"
    ? [
        { action: "*", resource: "*", effect: "allow" },
        ...denied.map((rule) => ruleOf(rule, "deny")),
      ]
    : [
        { action: "*", resource: "*", effect: "deny" },
        ...allowed.map((rule) => ruleOf(rule, "allow")),
        ...denied.map((rule) => ruleOf(rule, "deny")),
      ];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * The config opencode is given (`OPENCODE_CONFIG_CONTENT`): kodel's server as its one MCP server, a worker by its
 * argv and with the state base in its environment, no Code Mode, a call that may last as long as a step's check; no
 * snapshots of the project in the person's data folder, no sharing.
 */
export function opencodeConfig(mcpConfig: string): Json {
  const parsed = JSON.parse(mcpConfig) as {
    mcpServers?: { kodel?: { command?: unknown; args?: unknown; env?: unknown } };
  };
  const server = parsed.mcpServers?.kodel;
  if (server === undefined || typeof server.command !== "string" || !Array.isArray(server.args)) {
    throw new Error("the kodel server of the agent is not given");
  }
  const environment = isObject(server.env)
    ? Object.fromEntries(
        Object.entries(server.env)
          .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          .map(([key, value]) => [key, String(value)]),
      )
    : {};
  return {
    mcp: {
      servers: {
        [KODEL_SERVER]: {
          type: "local",
          command: [server.command, ...(server.args as unknown[]).map(String)],
          ...(Object.keys(environment).length === 0 ? {} : { environment }),
          codemode: false,
          timeout: { startup: OPENCODE_MCP_STARTUP_MS, execution: OPENCODE_EXECUTION_MS },
        },
      },
    },
    snapshots: false,
    share: "disabled",
  };
}

/**
 * kodel's server as the HTTP endpoint the holder serves (TASK-M4CA): a remote server in place of the local one, the
 * token read from the environment by opencode's own `{env:…}`; no OAuth, no Code Mode, the same time limits.
 */
export function opencodeOverHttp(config: Json, url: string): Json {
  const root = isObject(config) ? config : {};
  const mcp = isObject(root.mcp) ? root.mcp : {};
  const servers = isObject(mcp.servers) ? mcp.servers : {};
  const local = isObject(servers[KODEL_SERVER]) ? servers[KODEL_SERVER] : {};
  return {
    ...root,
    mcp: {
      ...mcp,
      servers: {
        [KODEL_SERVER]: {
          type: "remote",
          url,
          headers: { Authorization: `Bearer {env:${MCP_TOKEN_ENV}}` },
          oauth: false,
          codemode: false,
          ...(isObject(local) && local.timeout !== undefined ? { timeout: local.timeout } : {}),
        },
      },
    },
  };
}

/**
 * The argv of opencode as an sdk worker: its server, then kodel's config and rules (`OPENCODE_CONFIG_FLAG`,
 * `OPENCODE_RULES_FLAG`), which the adapter takes out. The password, the model and the prompt are never in it.
 */
export function opencodeWorkerArgv(input: ProfileWorkerArgv): string[] {
  if (input.mechanism !== "sdk") {
    throw new Error(`opencode can be a worker only with worker: sdk, not ${input.mechanism}`);
  }
  return [
    OPENCODE_ENGINE,
    ...OPENCODE_SERVE,
    OPENCODE_CONFIG_FLAG,
    JSON.stringify(opencodeConfig(input.mcpConfig)),
    OPENCODE_RULES_FLAG,
    JSON.stringify(opencodeRules(input.permissions ?? "dontAsk", input.allowed, input.denied)),
  ];
}

export type OpencodeLaunch =
  | { ok: true; serve: string[]; config: Json; rules: OpencodeRule[] }
  | { ok: false; problem: string };

const RULE_EFFECTS = new Set(["allow", "deny", "ask"]);

/** Reads an argv `opencodeWorkerArgv` built: the server's own argv, kodel's config and the rules. */
export function opencodeLaunchOf(argv: readonly string[]): OpencodeLaunch {
  const no = (problem: string): OpencodeLaunch => ({ ok: false, problem });
  const program = argv[0];
  if (program === undefined || program === "") return no("the program is missing");
  for (const [i, element] of OPENCODE_SERVE.entries()) {
    if (argv[i + 1] !== element) return no(`"${element}" is missing`);
  }
  const rest = argv.slice(OPENCODE_SERVE.length + 1);
  let config: Json | undefined;
  let rules: OpencodeRule[] | undefined;
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag !== OPENCODE_CONFIG_FLAG && flag !== OPENCODE_RULES_FLAG) {
      return no(`"${flag ?? ""}" is not kodel's own`);
    }
    if (value === undefined) return no(`"${flag}" has no value`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return no(`the value of ${flag} is not JSON`);
    }
    if (flag === OPENCODE_CONFIG_FLAG && config === undefined && isObject(parsed)) {
      config = parsed;
    } else if (flag === OPENCODE_RULES_FLAG && rules === undefined && Array.isArray(parsed)) {
      if (
        !parsed.every(
          (r) =>
            isObject(r) &&
            typeof r.action === "string" &&
            typeof r.resource === "string" &&
            RULE_EFFECTS.has(String(r.effect)),
        )
      ) {
        return no("a rule of the session cannot be read");
      }
      rules = parsed as OpencodeRule[];
    } else return no(`"${flag ?? ""}" is not kodel's own`);
  }
  if (config === undefined) return no(`"${OPENCODE_CONFIG_FLAG}" is missing`);
  if (rules === undefined) return no(`"${OPENCODE_RULES_FLAG}" is missing`);
  return { ok: true, serve: [program, ...OPENCODE_SERVE], config, rules };
}

/** Reads a built argv back: everything is kodel's own, its server is a worker's, the decision tools stay denied. */
export function opencodeArgvProblem(
  argv: readonly string[],
  expected: { mechanism: string; program: string },
): string | undefined {
  if (expected.mechanism !== "sdk") return "opencode can be a worker only with worker: sdk";
  if (argv[0] !== expected.program) return `the program is not ${expected.program}`;
  const launch = opencodeLaunchOf(argv);
  if (!launch.ok) return launch.problem;
  const extra = Object.keys(launch.config).filter(
    (key) => !["mcp", "snapshots", "share"].includes(key),
  );
  if (extra.length > 0) return `"${extra[0]}" of the config is not kodel's own`;
  const mcp = isObject(launch.config.mcp) ? launch.config.mcp : {};
  const servers = isObject(mcp.servers) ? mcp.servers : {};
  const names = Object.keys(servers);
  if (names.length !== 1 || names[0] !== KODEL_SERVER) {
    return "the config holds a server that is not kodel's";
  }
  const server = servers[KODEL_SERVER];
  const command = isObject(server) && Array.isArray(server.command) ? server.command : [];
  const joined = command.map(String).join(" ");
  for (const word of ["mcp --role worker", "--no-decisions", "--no-wait-hint"]) {
    if (!joined.includes(word)) return `the kodel server is not a worker's (${word} is missing)`;
  }
  if (isObject(server) && server.codemode !== false) return "the kodel server is in Code Mode";
  // The decision tools are denied, and nothing after their denial allows anything again.
  const first = launch.rules.findIndex(
    (r) => r.effect === "deny" && r.action === `${OPENCODE_KODEL_PREFIX}${DECISION_TOOLS[0]}`,
  );
  if (first < 0) return "the decision tools are not denied";
  for (const tool of DECISION_TOOLS) {
    if (
      !launch.rules.some(
        (r) => r.effect === "deny" && r.action === `${OPENCODE_KODEL_PREFIX}${tool}`,
      )
    ) {
      return `${OPENCODE_KODEL_PREFIX}${tool} is not denied`;
    }
  }
  if (launch.rules.slice(first).some((r) => r.effect !== "deny")) {
    return "a rule after the denials allows again";
  }
  return undefined;
}

/** The variables opencode is given, besides its password, its config and the session's mark. */
const OPENCODE_ENV_NAMES = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "TERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "__CF_USER_TEXT_ENCODING",
]);

/**
 * The environment of opencode: an allow-list, never the starter's whole one (no token of another program, no
 * `OPENCODE_*` of the person that would bring their config back). opencode keeps its sign-in in its own database.
 */
export function opencodeEnv(base: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(workerEnv(base))) {
    if (OPENCODE_ENV_NAMES.has(key) || key.startsWith("LC_")) out[key] = value;
  }
  return out;
}

/** The id kodel chooses for a new session: opencode wants it to begin with `ses`. */
export const opencodeSessionId = (uuid: string): string =>
  `ses_${uuid.replaceAll("-", "").toLowerCase()}`;

/** opencode says nothing of a sign-in: the provider of the model decides, at the first turn. */
export async function opencodeAuthProbe(): Promise<AuthProbe> {
  return { known: false };
}

/** What `kodel agent attach` says of an opencode sdk session it cannot join: how a person takes it over. */
export function opencodeAttachHint(input: {
  name: string;
  session?: string;
  workdir?: string;
}): string {
  return `${input.name} is driven by kodel over opencode's own protocol (worker: sdk): its own TUI cannot join it now. To take the conversation over: kodel agent stop ${input.name}, then opencode --session ${input.session ?? "<id>"} in ${input.workdir ?? "its folder"}. kodel agent logs ${input.name} shows what it does`;
}

/** The two rows of `kodel agent doctor` that opencode cannot answer (the contract's texts). */
export const OPENCODE_SIGN_IN = {
  value: "opencode does not say: the provider of the model decides",
  fix: "run `opencode` once with this model and see that it answers",
} as const;
export const OPENCODE_GAPS = [
  {
    check: "opencode isolated",
    value: "no: the agent can read the password of its own server and lift its rules (TASK-3BXC)",
    fix: "nothing closes it in this version; see docs/engines.md",
  },
] as const;

/**
 * opencode names kodel's tools `kodel_<tool>`: a model read the prompt's `pipeline_next_step` as a tool it lacked and
 * stopped (a real run of opencode 2.0.32). The prompts say the name it has.
 */
export const OPENCODE_TOOL_NAMES =
  "Here kodel's tools are named kodel_<tool>: pipeline_next_step is kodel_pipeline_next_step.";

/** The first prompt of an opencode worker: the one of every worker, with the names its tools have here. */
export const opencodeStartPrompt = (runId: string, title: string, workdir: string): string =>
  `${workerPrompt(runId, title, workdir)} ${OPENCODE_TOOL_NAMES}`;

/** The prompt that continues an opencode worker after a decision, with the names its tools have here. */
export const opencodeResumePrompt: AgentProfile["resumePrompt"] = (runId, decision, rules) =>
  `${resumePrompt(runId, decision, rules)} ${OPENCODE_TOOL_NAMES}`;

/** The `opencode` entry of the profile table (`agent-profiles.ts`). */
export const opencodeProfile: AgentProfile = {
  name: OPENCODE_ENGINE,
  program: OPENCODE_ENGINE,
  terminalFlags: WORKER_ENGINES[OPENCODE_ENGINE]?.terminalFlags ?? [],
  idleWrites: false,
  resumeAcrossModes: false,
  mechanisms: ["sdk"],
  conversationId: opencodeSessionId,
  auth: { status: "opencode", login: "opencode auth login" },
  signIn: OPENCODE_SIGN_IN,
  gaps: OPENCODE_GAPS,
  wait: "background",
  // a manager's closure (`manager-opencode.ts`) and a real run of its scenario are recorded (docs/engines.md)
  managerReady: true,
  workerArgv: opencodeWorkerArgv,
  sessionArgv: () => {
    throw new Error(
      "kodel starts opencode only as the agent of a run (kodel agent start --pipeline)",
    );
  },
  workerArgvProblem: opencodeArgvProblem,
  mcpConfig: workerMcpConfig,
  waitCommand: workerWaitCommand,
  waitCommandProblem,
  allowlist: opencodeAllowlist,
  denylist: (root, stateBase) => opencodeDenylist(root, stateBase),
  env: opencodeEnv,
  startPrompt: opencodeStartPrompt,
  resumePrompt: opencodeResumePrompt,
  sessionIdOf: () => undefined,
  authProbe: opencodeAuthProbe,
  // opencode is never started in a terminal of its own by kodel: nothing asks it to trust a folder.
  trustProbe: async () => "unknown",
  attachHint: opencodeAttachHint,
  digest,
};

// ── the reader: opencode's events to the session's events ───────────────────

const cut = (value: string): string =>
  value.length > SUMMARY_CHARS ? `${value.slice(0, SUMMARY_CHARS - 1)}…` : value;

const jsonSummary = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  let said: string;
  try {
    said = JSON.stringify(value) ?? "";
  } catch {
    return undefined;
  }
  return said === "" || said === "{}" ? undefined : cut(said);
};

/** The few words a person reads beside a call: the command of a shell, else its input. */
const inputSummary = (name: string, input: unknown): string | undefined => {
  if (isObject(input)) {
    if (name === "shell" && typeof input.command === "string") return cut(input.command);
    if (typeof input.patchText === "string") {
      const files = [
        ...input.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm),
      ].map((m) => m[1] ?? "");
      if (files.length > 0) return cut(files.join(", "));
    }
    if (typeof input.filePath === "string") return cut(input.filePath);
  }
  return jsonSummary(input);
};

/** Canonical text of a ruleset, for comparing the rules a stream shows with kodel's own. */
const rulesText = (rules: unknown): string =>
  Array.isArray(rules)
    ? JSON.stringify(
        rules.map((r) =>
          isObject(r) ? [String(r.action), String(r.resource), String(r.effect)] : [],
        ),
      )
    : "";

/** Why the holder ends an opencode session whose rules or servers were changed from outside kodel (TASK-3BXC). */
export const opencodeTampered = (what: string): string =>
  `the opencode session was changed from outside kodel (${what}): an agent that can do this can lift its own rules (TASK-3BXC), so kodel ended the session`;

export interface OpencodeReaderSink {
  event(event: EngineEvent): void;
  native(raw: Json): void;
  permission(request: PermissionRequest): void;
  unknown(why: string): void;
  /** Ends the session: what the reader saw must not go on (TASK-3BXC). */
  fail(message: string): void;
  /** Answers a permission request of opencode (refuses it). */
  reject(session: string, request: string): void;
  /** A kodel tool was called by a subagent (for the replays of recorded streams). */
  subagentCall?(name: string): void;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
  seen: boolean;
}

/**
 * Pure: reads opencode's events one at a time and says what they mean. The same reader runs under the live adapter
 * and under the replays of recorded streams (`fixtures/engine-streams/opencode/`).
 */
export class OpencodeStreamReader {
  /** The session kodel drives; the sessions below it are its subagents'. */
  session: string | undefined;
  private readonly tree = new Set<string>();
  /** A turn of the session runs (between `execution.started` and its end). */
  running = false;
  private interruptAsked = false;
  private usage: Usage | undefined;
  private errorSaid = false;
  private readonly names = new Map<string, string>();
  private readonly started = new Set<string>();
  private readonly asked = new Set<string>();
  /** The rules kodel gave the session, as `rulesText` spells them; a change to anything else ends the session. */
  rules: string | undefined;
  private failed = false;

  constructor(private readonly sink: OpencodeReaderSink) {}

  /** The session kodel drives, with the rules it gave it. */
  drive(session: string, rules: readonly OpencodeRule[]): void {
    this.session = session;
    this.tree.add(session);
    this.rules = rulesText(rules);
  }

  interrupting(): void {
    this.interruptAsked = true;
  }

  /** One `data:` value of the event stream. */
  line(raw: string): void {
    const trimmed = raw.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.sink.unknown("an event that is not JSON");
      return;
    }
    this.event(parsed);
  }

  event(parsed: unknown): void {
    const { sink } = this;
    if (this.failed) return;
    if (!isObject(parsed) || typeof parsed.type !== "string") {
      sink.unknown("an event that is not an object with a type");
      return;
    }
    const type = parsed.type;
    const data = isObject(parsed.data) ? parsed.data : {};
    const sid = text(data.sessionID);
    if (type === "session.created" && sid !== undefined) {
      const info = isObject(data.info) ? data.info : data;
      const parent = text(data.parentID) ?? text(info.parentID);
      if (parent !== undefined && this.tree.has(parent)) this.tree.add(sid);
    }
    // The server is the session's own; still, only this session and its subagents are read.
    if (sid !== undefined && !this.tree.has(sid)) return;
    sink.native(parsed);
    const main = sid === undefined || sid === this.session;
    switch (type) {
      case "session.execution.started":
        if (!main) return;
        this.running = true;
        this.usage = undefined;
        this.errorSaid = false;
        return;
      case "session.text.delta": {
        const piece = text(data.delta) ?? text(data.text);
        if (main && piece !== undefined && piece !== "") {
          sink.event({ type: "message.delta", text: piece });
        }
        return;
      }
      case "session.text.ended": {
        const said = text(data.text) ?? "";
        if (main && said.trim() !== "") sink.event({ type: "message.completed", text: said });
        return;
      }
      case "session.tool.input.started": {
        const id = text(data.id) ?? text(data.callID);
        const name = text(data.name) ?? text(data.tool);
        if (id !== undefined && name !== undefined) this.names.set(id, name);
        return;
      }
      case "session.tool.called": {
        const id = text(data.id) ?? text(data.callID);
        if (id === undefined) return;
        this.start(id, text(data.name) ?? text(data.tool), data.input, main);
        return;
      }
      case "session.tool.progress":
      case "session.tool.output": {
        const id = text(data.id) ?? text(data.callID);
        const piece = text(data.delta) ?? text(data.output);
        if (main && id !== undefined && piece !== undefined && piece !== "") {
          sink.event({ type: "tool.output.delta", tool: id, text: piece });
        }
        return;
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = text(data.id) ?? text(data.callID);
        if (id === undefined) return;
        this.start(id, text(data.name), undefined, main);
        const ok = type === "session.tool.success";
        const error = isObject(data.error) ? data.error : undefined;
        const message = error === undefined ? undefined : text(error.message);
        const output = ok ? outputOf(data) : message;
        sink.event({
          type: "tool.completed",
          tool: id,
          ok,
          ...(output === undefined || output === "" ? {} : { summary: cut(output) }),
        });
        // A rule of the session refused it: the engine's refusal. One kodel refused itself is the holder's.
        if (
          !ok &&
          error !== undefined &&
          text(error.type) === "permission.rejected" &&
          message !== OPENCODE_DENY_MESSAGE &&
          !this.asked.has(id)
        ) {
          const name = this.names.get(id) ?? "tool";
          sink.event({
            type: "permission.denied",
            name,
            by: "engine",
            ...(message === undefined ? {} : { detail: cut(message) }),
          });
        }
        return;
      }
      case "permission.asked": {
        const request = text(data.id);
        const session = sid ?? this.session;
        if (request === undefined || session === undefined) return;
        const source = isObject(data.source) ? text(data.source.id) : undefined;
        if (source !== undefined) this.asked.add(source);
        const resources = Array.isArray(data.resources)
          ? data.resources.filter((r): r is string => typeof r === "string")
          : [];
        let answered = false;
        sink.permission({
          name: text(data.action) ?? "permission",
          ...(resources.length === 0 ? {} : { detail: cut(resources.join(" ")) }),
          refuse: () => {
            if (answered) return;
            answered = true;
            sink.reject(session, request);
          },
        });
        return;
      }
      case "session.step.ended": {
        if (!main) return;
        const used = this.usage ?? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          usd: 0,
          seen: false,
        };
        const tokens = isObject(data.tokens) ? data.tokens : undefined;
        if (tokens !== undefined) {
          const cache = isObject(tokens.cache) ? tokens.cache : {};
          used.input += number(tokens.input) ?? 0;
          used.output += (number(tokens.output) ?? 0) + (number(tokens.reasoning) ?? 0);
          used.cacheRead += number(cache.read) ?? 0;
          used.cacheWrite += number(cache.write) ?? 0;
          used.seen = true;
        }
        const cost = number(data.cost);
        if (cost !== undefined) used.usd += cost;
        this.usage = used;
        return;
      }
      case "session.error":
      case "session.execution.failed": {
        if (!main) return;
        const error = isObject(data.error) ? data.error : undefined;
        const message =
          (error === undefined ? undefined : (text(error.message) ?? text(error.type))) ??
          text(data.message);
        if (message !== undefined && message !== "" && !this.errorSaid) {
          this.errorSaid = true;
          sink.event({ type: "error", message });
        }
        if (type === "session.execution.failed") this.end("error");
        return;
      }
      case "session.execution.succeeded":
        if (main) this.end(this.interruptAsked ? "interrupted" : "ok");
        return;
      case "session.execution.interrupted":
        if (main) this.end("interrupted");
        return;
      case "session.permissions": {
        if (this.rules === undefined) return;
        if (rulesText(data.permissions) === this.rules) return;
        this.fail("the rules of the session changed");
        return;
      }
      case "mcp.status.changed": {
        const server = text(data.server) ?? text(data.name);
        if (server === undefined || server === KODEL_SERVER) return;
        this.fail(`an MCP server that is not kodel's: ${cut(server)}`);
        return;
      }
      default:
        if (!OPENCODE_KNOWN_EVENTS.has(type)) sink.unknown(`an event ${type.slice(0, 80)}`);
    }
  }

  /**
   * The session's state as the server says it after the stream was opened again: a turn whose end was in the gap ends
   * now, by the outcome the server kept (`succeeded`, `interrupted`, `failed`).
   */
  settle(active: boolean, outcome: string | undefined): void {
    if (active || !this.running) return;
    this.end(outcome === "succeeded" ? "ok" : outcome === "interrupted" ? "interrupted" : "error");
  }

  private fail(what: string): void {
    if (this.failed) return;
    this.failed = true;
    this.sink.fail(opencodeTampered(what));
  }

  private start(id: string, given: string | undefined, input: unknown, main: boolean): void {
    if (this.started.has(id)) return;
    this.started.add(id);
    const name = given ?? this.names.get(id) ?? "tool";
    this.names.set(id, name);
    if (!main && isOpencodeKodelCall(name)) this.sink.subagentCall?.(name);
    const summary = inputSummary(name, input);
    this.sink.event({
      type: "tool.started",
      tool: id,
      name,
      ...(summary === undefined ? {} : { summary }),
    });
  }

  private end(status: "ok" | "error" | "interrupted"): void {
    if (!this.running) return;
    const used = this.usage;
    this.running = false;
    this.interruptAsked = false;
    this.usage = undefined;
    this.errorSaid = false;
    this.sink.event({
      type: "turn.completed",
      status,
      ...(used === undefined || used.usd <= 0 ? {} : { cost: { usd: used.usd } }),
      ...(used === undefined || !used.seen
        ? {}
        : {
            tokens: {
              input: used.input,
              output: used.output,
              ...(used.cacheRead > 0 ? { cache_read: used.cacheRead } : {}),
              ...(used.cacheWrite > 0 ? { cache_write: used.cacheWrite } : {}),
            },
          }),
    });
  }
}

/** What a finished call returned, as text. */
function outputOf(data: Json): string | undefined {
  for (const key of ["output", "result", "content"]) {
    const value = data[key];
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const joined = value
        .map((part) => (isObject(part) ? (text(part.text) ?? "") : String(part)))
        .join("");
      if (joined !== "") return joined;
    }
    if (isObject(value)) {
      const inner = text(value.output) ?? text(value.text);
      if (inner !== undefined) return inner;
    }
  }
  return undefined;
}

// ── HTTP and server-sent events over the runtime's own fetch ────────────────

/** Basic auth as opencode's server takes it: the user `opencode` and the password. */
export const opencodeAuth = (password: string): string =>
  `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

export interface EventStream {
  close(): void;
}

/**
 * Opens a stream of server-sent events (`data:` lines, a blank line between events) with `fetch`; works on plain
 * Node 22 and on Bun. Resolves once the server answered 200; a refusal rejects, without the credentials in the error.
 */
export async function openEventStream(
  url: string,
  headers: Record<string, string>,
  on: { data(raw: string): void; end(error?: Error): void; fault?(error: Error): void },
  timeoutMs: number = OPENCODE_LISTEN_MS,
): Promise<EventStream> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { ...headers, accept: "text/event-stream" },
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    throw new Error(
      `the engine's event stream could not be opened: ${(error as Error).name === "AbortError" ? "no answer in time" : (error as Error).message}`,
    );
  }
  clearTimeout(timer);
  if (!response.ok || response.body === null) {
    controller.abort();
    throw new Error(`the engine refused its event stream (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let closed = false;
  let buffer = "";
  const flush = (block: string) => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5));
    if (data.length === 0) return;
    // A fault of the reader is not the end of the stream: it is said, and the next event is read.
    try {
      on.data(data.join("\n"));
    } catch (error) {
      on.fault?.(error instanceof Error ? error : new Error(String(error)));
    }
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const at = /\r?\n\r?\n/.exec(buffer);
          if (at === null) break;
          flush(buffer.slice(0, at.index));
          buffer = buffer.slice(at.index + at[0].length);
        }
      }
      if (buffer.trim() !== "") flush(buffer);
      if (!closed) on.end();
    } catch (error) {
      if (!closed) on.end(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  return {
    close: () => {
      closed = true;
      controller.abort();
    },
  };
}

/** One request to opencode's server: JSON in and out, a status, never a throw. */
export class OpencodeHttp {
  constructor(
    readonly url: string,
    private readonly password: string,
    private readonly requestMs: number = OPENCODE_REQUEST_MS,
  ) {}

  get headers(): Record<string, string> {
    return { authorization: opencodeAuth(this.password) };
  }

  async call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestMs);
    try {
      const response = await fetch(`${this.url}${path}`, {
        method,
        headers: {
          ...this.headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const said = await response.text();
      let data: unknown;
      try {
        data = said === "" ? undefined : JSON.parse(said);
      } catch {
        data = said;
      }
      return { status: response.status, data };
    } catch (error) {
      return {
        status: 0,
        data:
          (error as Error).name === "AbortError" ? "no answer in time" : (error as Error).message,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

const answerText = (answer: { status: number; data: unknown }): string => {
  const data = answer.data;
  if (isObject(data)) {
    const message =
      text(data.message) ?? (isObject(data.error) ? text(data.error.message) : undefined);
    if (message !== undefined) return `${answer.status}: ${cut(message)}`;
  }
  return typeof data === "string" && data !== ""
    ? `${answer.status}: ${cut(data)}`
    : `${answer.status}`;
};

/**
 * `kodel sse-check <url>` (not a command of the CLI): opens the event stream of an opencode server with the password of
 * `KODEL_SSE_CHECK_PASSWORD`, waits for the first event and prints its type. The packaging checks run it on the built
 * file under plain Node and Bun.
 */
export async function sseCheckMain(
  url: string,
  password: string,
  out: (text: string) => void,
): Promise<number> {
  let stream: EventStream | undefined;
  try {
    const first = await new Promise<string>((resolveFirst, rejectFirst) => {
      const timer = setTimeout(() => rejectFirst(new Error("no event in time")), 10_000);
      openEventStream(
        `${url}/api/event`,
        { authorization: opencodeAuth(password) },
        {
          data: (raw) => {
            clearTimeout(timer);
            try {
              const parsed = JSON.parse(raw) as { type?: unknown };
              resolveFirst(typeof parsed.type === "string" ? parsed.type : "?");
            } catch {
              resolveFirst("?");
            }
          },
          end: (error) => rejectFirst(error ?? new Error("the stream ended")),
        },
        10_000,
      ).then(
        (opened) => {
          stream = opened;
        },
        (error: unknown) => {
          clearTimeout(timer);
          rejectFirst(error);
        },
      );
    });
    out(`ok ${first}\n`);
    return 0;
  } catch (error) {
    out(`refused: ${(error as Error).message}\n`);
    return 1;
  } finally {
    stream?.close();
  }
}

/**
 * How long the adapter waits after opencode says kodel's server is connected: a turn begun at once still had no kodel
 * tool in about one start in six (opencode 2.0.32, real runs); after a second none of five did.
 */
export const OPENCODE_SETTLE_MS = 1_500;

/**
 * Waits until opencode's MCP server of kodel is connected, and then a little more (`OPENCODE_SETTLE_MS`). opencode
 * starts it lazily, and a turn that begins before its tools are taken up has no kodel tool at all (opencode 2.0.32):
 * asking for the list of servers starts it. A server that failed, or did not connect within its own start time, is an
 * error with opencode's words.
 */
export async function opencodeServerReady(
  http: OpencodeHttp,
  timeoutMs: number = OPENCODE_MCP_STARTUP_MS + 5_000,
  pollMs = 250,
  settleMs: number = OPENCODE_SETTLE_MS,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const answer = await http.call("GET", "/api/mcp");
    const list = isObject(answer.data) && Array.isArray(answer.data.data) ? answer.data.data : [];
    const ours = list.find((entry) => isObject(entry) && entry.name === KODEL_SERVER);
    const status = isObject(ours) && isObject(ours.status) ? ours.status : undefined;
    if (status?.status === "connected") {
      await new Promise((done) => setTimeout(done, settleMs));
      return;
    }
    if (status !== undefined && status.status !== "pending") {
      throw new Error(
        `opencode did not start kodel's MCP server (${String(status.status)}${typeof status.error === "string" ? `: ${cut(status.error)}` : ""})`,
      );
    }
    if (Date.now() > end) throw new Error("opencode did not start kodel's MCP server in time");
    await new Promise((done) => setTimeout(done, pollMs));
  }
}

// ── the adapter ─────────────────────────────────────────────────────────────

/** `provider/model` as opencode's API takes it. */
export function opencodeModel(model: string): { providerID: string; id: string } | undefined {
  const at = model.indexOf("/");
  if (at <= 0 || at === model.length - 1) return undefined;
  return { providerID: model.slice(0, at), id: model.slice(at + 1) };
}

/** Replaces every spelling of the password in a value the adapter hands on (TASK-3BXC: the agent can print it). */
const scrubber =
  (secret: string) =>
  <T>(value: T): T => {
    const said = JSON.stringify(value);
    if (said === undefined || !said.includes(secret)) return value;
    return JSON.parse(said.split(secret).join("[REDACTED:opencode password]")) as T;
  };

export class OpencodeSdkAdapter implements EngineAdapter {
  readonly engine = OPENCODE_ENGINE;
  readonly capabilities = OPENCODE_CAPABILITIES;

  constructor(private readonly options: { listenMs?: number; requestMs?: number } = {}) {}

  isWhole(raw: Record<string, unknown>): boolean {
    return typeof raw.type === "string" && OPENCODE_WHOLE_EVENTS.has(raw.type);
  }

  isKodelCall(name: string): boolean {
    return isOpencodeKodelCall(name);
  }

  async start(request: EngineStart, listener: EngineListener): Promise<EngineSession> {
    const launch = opencodeLaunchOf(request.argv);
    if (!launch.ok) throw new Error(`the argv of opencode cannot be read: ${launch.problem}`);
    const id = request.resume ?? request.session;
    if (id === undefined || !/^ses/.test(id)) {
      throw new Error("an opencode session needs the id of its conversation (ses…)");
    }
    const model = request.model === undefined ? undefined : opencodeModel(request.model);
    if (request.model !== undefined && model === undefined) {
      throw new Error(
        `engines.opencode.model names the provider and the model (provider/model), not ${request.model}`,
      );
    }
    // The password lives here and in the server's environment only; a person's TUI gets it over the socket.
    const password = randomBytes(32).toString("base64url");
    const scrub = scrubber(password);
    const configDir =
      request.dir === undefined
        ? mkdtempSync(join(tmpdir(), "kodel-opencode-"))
        : join(request.dir, "opencode-config");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const agents = resolve(request.cwd, "AGENTS.md");
    const config = {
      ...(request.mcp === undefined
        ? launch.config
        : opencodeOverHttp(launch.config, request.mcp.url)),
      ...(existsSync(agents) ? { instructions: [agents] } : {}),
    };
    const isolation = {
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    };
    const env = {
      ...opencodeEnv(request.env),
      ...isolation,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_SERVER_PASSWORD: password,
      ...(request.mcp === undefined ? {} : { [MCP_TOKEN_ENV]: request.mcp.token }),
    };
    const child = await spawnEngine(
      {
        argv: launch.serve,
        cwd: request.cwd,
        env,
        ...(request.wrap === undefined ? {} : { wrap: request.wrap }),
      },
      ["pipe", "pipe", "pipe"],
    );
    const { stdin, stdout, stderr } = child;
    let said = "";
    stderr?.setEncoding("utf8");
    stderr?.on("data", (chunk: string) => {
      said = (said + chunk).slice(-STDERR_KEEP);
    });
    let heard = "";
    let urlFound: ((url: string) => void) | undefined;
    stdout?.setEncoding("utf8");
    stdout?.on("data", (chunk: string) => {
      // Line 1 says where it listens; the rest are its logs, read and dropped.
      if (urlFound === undefined) return;
      heard += chunk;
      const end = heard.indexOf("\n");
      if (end < 0) return;
      try {
        const parsed = JSON.parse(heard.slice(0, end)) as { url?: unknown };
        if (typeof parsed.url === "string") urlFound(parsed.url);
      } catch {
        // not the line: it says it in time or not at all
      }
    });
    stdin?.on("error", () => {});

    let http: OpencodeHttp | undefined;
    let stream: EventStream | undefined;
    let closing = false;
    let gone = false;
    let fail: ((error: Error) => void) | undefined;
    const reader = new OpencodeStreamReader({
      event: (event) => {
        if (!gone) listener.event(scrub(event));
      },
      native: (raw) => listener.native(scrub(raw)),
      permission: (asked) => listener.permission(scrub(asked)),
      unknown: (why) => listener.unknown(why),
      fail: (message) => {
        if (gone) return;
        if (listener.fail !== undefined) listener.fail(message);
        else {
          listener.event({ type: "error", message });
          stdin?.end();
        }
      },
      reject: (session, asked) => {
        void http?.call("POST", `/api/session/${session}/permission/${asked}/reply`, {
          decision: "reject",
          message: OPENCODE_DENY_MESSAGE,
        });
      },
    });

    child.once("close", (code, signal) => {
      gone = true;
      stream?.close();
      fail?.(new Error(`opencode ended before it answered (${signal ?? `exit code ${code}`})`));
      if (code !== 0 && code !== 130 && signal === null && said.trim() !== "") {
        listener.event({ type: "error", message: `opencode said: ${scrub(said).trim()}` });
      }
      listener.exit({ code, signal: signal ?? null });
    });

    const rules = launch.rules;
    const listenMs = this.options.listenMs ?? OPENCODE_LISTEN_MS;
    const ready = new Promise<EngineReady>((resolveReady, rejectReady) => {
      let settled = false;
      fail = (error) => {
        if (settled) return;
        settled = true;
        fail = undefined;
        rejectReady(error);
      };
      const where = new Promise<string>((resolveUrl, rejectUrl) => {
        const timer = setTimeout(
          () => rejectUrl(new Error("opencode did not say where it listens")),
          listenMs,
        );
        urlFound = (value) => {
          urlFound = undefined;
          clearTimeout(timer);
          resolveUrl(value);
        };
      });
      (async () => {
        const url = await where;
        // Its own port on loopback, the one the system gave it: the password goes to no other server.
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
          throw new Error("opencode listens somewhere other than a port of 127.0.0.1");
        }
        // Inside a container its port is the container's: the sandbox gives the host's port that leads there.
        const inside = Number(url.slice(url.lastIndexOf(":") + 1));
        const reached =
          request.reach === undefined ? url : `http://127.0.0.1:${await request.reach(inside)}`;
        const client = new OpencodeHttp(reached, password, this.options.requestMs);
        http = client;
        // The stream first: every event of the session from its first one on. A stream the server ends while it runs
        // is opened again (a few times in a row at most), and what ended in the gap is asked of the server.
        let tries = 0;
        const open = (again: boolean): Promise<void> =>
          new Promise<void>((resolveConnected, rejectConnected) => {
            let first = true;
            openEventStream(
              `${url}/api/event`,
              client.headers,
              {
                data: (raw) => {
                  if (first) {
                    first = false;
                    tries = 0;
                    resolveConnected();
                    if (again) void resync();
                  }
                  reader.line(raw);
                },
                fault: (error) =>
                  listener.unknown(`a fault while reading an event: ${error.message}`),
                end: (error) => {
                  if (gone || closing) return;
                  const why = `opencode's event stream ended${error ? ` (${scrub(error.message)})` : ""}`;
                  fail?.(new Error(why));
                  if (!settled) return;
                  if (++tries <= OPENCODE_STREAM_TRIES) {
                    setTimeout(() => {
                      if (!gone && !closing) open(true).catch(() => lost(why));
                    }, 250 * tries);
                    return;
                  }
                  lost(why);
                },
              },
              listenMs,
            ).then(
              (opened) => {
                stream = opened;
              },
              (error: unknown) => {
                rejectConnected(error);
                fail?.(error as Error);
              },
            );
          });
        const lost = (why: string): void => {
          if (gone || closing) return;
          listener.event({ type: "error", message: `${why}: kodel no longer sees the session` });
          stdin?.end();
        };
        const resync = async (): Promise<void> => {
          const active = await client.call("GET", "/api/session/active");
          const running =
            isObject(active.data) &&
            isObject(active.data.data) &&
            Object.hasOwn(active.data.data, id);
          const info = running ? undefined : await client.call("GET", `/api/session/${id}`);
          const data =
            info !== undefined && isObject(info.data) && isObject(info.data.data)
              ? info.data.data
              : {};
          reader.settle(running, text(data.outcome));
        };
        await open(false);
        reader.drive(id, rules);
        const info = await client.call("GET", "/api/info");
        const version =
          isObject(info.data) && typeof info.data.version === "string"
            ? /\d+\.\d+\.\d+/.exec(info.data.version)?.[0]
            : undefined;
        if (request.resume === undefined) {
          const created = await client.call("POST", "/api/session", {
            id,
            title: `kodel ${basename(request.cwd)}`,
            permissions: rules,
            ...(model === undefined ? {} : { model }),
          });
          if (created.status < 200 || created.status >= 300) {
            throw new Error(`opencode did not create the session (${answerText(created)})`);
          }
        } else {
          const found = await client.call("GET", `/api/session/${id}`);
          if (found.status === 404) throw new Error(`opencode has no session ${id}`);
          if (found.status < 200 || found.status >= 300) {
            throw new Error(`opencode did not find the session (${answerText(found)})`);
          }
          // Its rules as kodel gives them now, and its model.
          const patched = await client.call("PATCH", `/api/session/${id}`, { permissions: rules });
          if (patched.status < 200 || patched.status >= 300) {
            throw new Error(
              `opencode did not take the rules of the session (${answerText(patched)})`,
            );
          }
          if (model !== undefined) await client.call("POST", `/api/session/${id}/model`, { model });
        }
        await opencodeServerReady(client);
        return {
          nativeId: id,
          ...(version === undefined ? {} : { engineVersion: version }),
        } satisfies EngineReady;
      })().then(
        (value) => {
          if (settled) return;
          settled = true;
          fail = undefined;
          resolveReady(value);
        },
        (error: unknown) =>
          fail?.(
            error instanceof Error ? new Error(scrub(error.message)) : new Error(String(error)),
          ),
      );
    });
    let readyNow = false;
    ready.then(
      () => {
        readyNow = true;
      },
      () => {},
    );

    const prompt = async (said: string, delivery?: "steer"): Promise<boolean> => {
      const client = http;
      if (client === undefined) return false;
      const answer = await client.call("POST", `/api/session/${id}/prompt`, {
        text: said,
        ...(delivery === undefined ? {} : { delivery }),
      });
      return answer.status >= 200 && answer.status < 300;
    };

    return {
      pid: child.pid as number,
      ready,
      send: (message) => {
        if (http === undefined || !readyNow) throw new Error("opencode has no session yet");
        void prompt(message).then((taken) => {
          if (taken || gone) return;
          listener.event({ type: "error", message: "opencode did not take the message" });
          listener.event({ type: "turn.completed", status: "error" });
        });
      },
      steer: async (message) => {
        if (!reader.running) return false;
        return (await prompt(message, "steer")) && !gone;
      },
      interrupt: () => {
        reader.interrupting();
        void http?.call("POST", `/api/session/${id}/interrupt`, {});
      },
      setModel: (next) => {
        const chosen = opencodeModel(next);
        if (chosen === undefined) return; // not provider/model: nothing to tell it
        void http?.call("POST", `/api/session/${id}/model`, { model: chosen });
      },
      nativeAttach: () =>
        http === undefined || !readyNow
          ? undefined
          : {
              argv: ["--server", http.url, "--session", id],
              env: { ...isolation, OPENCODE_SERVER_PASSWORD: password },
            },
      end: () => {
        // It ends when its input closes; the holder's signals follow.
        closing = true;
        stream?.close();
        try {
          stdin?.end();
        } catch {
          // gone
        }
      },
    };
  }
}

/** The adapter the holder makes for an sdk session of opencode. */
export const opencodeEngineAdapter = (): EngineAdapter => new OpencodeSdkAdapter();

// ── replays of recorded streams ─────────────────────────────────────────────

/**
 * Plays a recorded stream of opencode through the reader the adapter uses: each event of its stream, and where the
 * recording says what kodel sent, the session it drives (`POST /api/session`, with its rules), an interrupt, a
 * message steered into a running turn. A permission is refused as the holder refuses it.
 */
export function replayOpencodeStream(recorded: string): StreamReplay {
  const adapter = new OpencodeSdkAdapter();
  const out: StreamReplay = {
    events: [],
    whole: 0,
    heldBack: 0,
    permissions: [],
    unknown: [],
    responses: [],
    subagentKodelCalls: [],
    steered: 0,
    failed: [],
  };
  const reader = new OpencodeStreamReader({
    event: (event) => out.events.push(event),
    native: (raw) => {
      if (adapter.isWhole(raw)) out.whole++;
      else out.heldBack++;
    },
    permission: (request) => {
      out.permissions.push(request.name);
      request.refuse();
    },
    unknown: (why) => out.unknown.push(why),
    fail: (message) => out.failed?.push(message),
    reject: (session, request) =>
      out.responses.push({ session, request, decision: "reject", message: OPENCODE_DENY_MESSAGE }),
    subagentCall: (name) => out.subagentKodelCalls.push(name),
  });
  for (const line of recorded.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      reader.line(line);
      continue;
    }
    if (isObject(parsed) && isObject(parsed[RECORDED_SENT_KEY])) {
      const sent = parsed[RECORDED_SENT_KEY] as Json;
      const path = text(sent.path) ?? "";
      const body = isObject(sent.body) ? sent.body : {};
      const session = /^\/api\/session\/([^/]+)/.exec(path)?.[1];
      if (sent.method === "POST" && path === "/api/session" && typeof body.id === "string") {
        reader.drive(
          body.id,
          Array.isArray(body.permissions) ? (body.permissions as OpencodeRule[]) : [],
        );
      } else if (
        sent.method === "PATCH" &&
        session !== undefined &&
        Array.isArray(body.permissions)
      ) {
        reader.drive(session, body.permissions as OpencodeRule[]);
      } else if (path.endsWith("/interrupt")) {
        reader.interrupting();
      } else if (path.endsWith("/prompt") && body.delivery === "steer" && reader.running) {
        out.steered = (out.steered ?? 0) + 1;
      }
      continue;
    }
    reader.event(parsed);
  }
  return out;
}
