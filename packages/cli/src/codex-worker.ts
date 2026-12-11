/**
 * Codex-specific (TASK-FHXB, written against codex 0.165.0): the profile of codex as a background agent, which it is
 * only by `worker: sdk`, and the engine adapter that drives it. kodel starts `codex app-server` on a WebSocket of
 * 127.0.0.1 that answers only a bearer token: the holder makes the token, keeps it in its memory only and gives the
 * server its SHA-256 (`--ws-token-sha256`); the client is the runtime's own `WebSocket` (Node 22, Bun), no package.
 *
 * What the spike of codex showed, and this follows:
 * - The thread is started read-only (`thread/start` with `sandbox: read-only`), and the sandbox is given on every
 *   `turn/start` (`workspaceWrite`: the worktree, the parts of the main checkout's `.git` a commit needs, network
 *   on). A writable sandbox at `thread/start` makes codex write trust for the main checkout into the person's own
 *   `~/.codex/config.toml`, after which a project's `.codex/config.toml` would start MCP servers outside the sandbox.
 * - The person's hooks, `notify`, plugins and apps are turned off by `-c`; each of the person's MCP servers is turned
 *   off by name for the thread (`config/read` names them); kodel's own server is given by argv (`--role worker
 *   --no-decisions --no-wait-hint`), its state base by the server's `env`: codex gives an MCP server a reduced
 *   environment. Its tools are approved without asking (`default_tools_approval_mode`), else every tool that is not
 *   read-only fails under `approvalPolicy: never`; a step's check may take long (`tool_timeout_sec`).
 * - Whatever codex still asks (an approval, an elicitation, a question) is handed to the holder, which refuses it,
 *   and answered with a refusal; any other request of the server is answered with an error.
 * - A call of a kodel tool is an item `mcpToolCall` of the server `kodel`, a sub-agent's too: a sub-agent's items
 *   come on the same connection under its own thread, and only the main thread's `turn/completed` ends a turn.
 * - A message sent during a turn enters it (`turn/steer` with the turn's id): `steer` is declared.
 * - The native TUI is not opened beside the holder: it would need the token in its environment, which a sandboxed
 *   command can read (`nativeAttach: "sequential"`, the handover text).
 * - A sandboxed command runs in a terminal session of its own: the holder lists those groups before it signals.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
} from "@kodel-ai/local";
import { type SdkCapabilities, sdkCapabilities } from "@kodel-ai/pipeline-core";
import type { AgentProfile, ProfileWorkerArgv } from "./agent-profiles";
import { RECORDED_SENT_KEY, type StreamReplay } from "./claude-sdk";
import { digest } from "./claude-stream";
import {
  AUTH_PROBE_TIMEOUT_MS,
  type AuthProbe,
  type Exec,
  resumePrompt,
  waitCommandProblem,
  workerEnv,
  workerMcpConfig,
  workerPrompt,
  workerWaitCommand,
} from "./claude-worker";

export const CODEX_ENGINE = "codex";

/**
 * What codex declares (D-12): an interrupt, a message that enters a running turn, its usage limits (each in its
 * recorded streams, TC-60); its own TUI takes the conversation over only after the holder stopped.
 */
export const CODEX_CAPABILITIES: SdkCapabilities = sdkCapabilities({
  interrupt: true,
  steer: true,
  usageLimits: true,
  // `turn/start` takes the model and the effort of each turn: a change is the next turn's
  setModel: true,
  setEffort: true,
  nativeAttach: "sequential",
});

/** The notifications the native channel may release: each carries a finished value. Never a `*delta`. */
export const CODEX_WHOLE_METHODS: ReadonlySet<string> = new Set([
  "item/completed",
  "turn/completed",
  "account/rateLimits/updated",
  "thread/tokenUsage/updated",
]);

/** The notifications of codex 0.165.0 that kodel reads or leaves aside knowingly; any other is said once. */
export const CODEX_KNOWN_METHODS: ReadonlySet<string> = new Set(
  (
    "error,thread/started,thread/status/changed,thread/readState/changed,thread/archived,thread/deleted," +
    "thread/unarchived,thread/closed,thread/reverted,skills/changed,thread/name/updated,thread/attachment/updated," +
    "thread/goal/updated,thread/prediction/updated,thread/goal/cleared,thread/queue/changed,project/changed," +
    "thread/project/updated,thread/environment/connected,thread/environment/disconnected,thread/settings/updated," +
    "thread/tokenUsage/updated,turn/started,hook/started,turn/completed,hook/completed,turn/diff/updated," +
    "turn/plan/updated,item/started,item/autoApprovalReview/started,item/autoApprovalReview/completed," +
    "autoApprovalReview/strictReviewRequired,item/completed,rawResponseItem/completed,rawResponse/completed," +
    "item/agentMessage/delta,item/plan/delta,command/exec/outputDelta,process/outputDelta,process/exited," +
    "item/commandExecution/outputDelta,item/commandExecution/terminalInteraction,item/fileChange/outputDelta," +
    "item/fileChange/patchUpdated,serverRequest/resolved,item/mcpToolCall/progress,mcpServer/oauthLogin/completed," +
    "mcpServer/startupStatus/updated,mcpServer/event/stream/notification,account/updated," +
    "account/gatewayOAuth/changed,account/rateLimits/updated,app/list/updated,remoteControl/status/changed," +
    "externalAgentConfig/import/progress,externalAgentConfig/import/completed,fs/changed," +
    "item/reasoning/summaryTextDelta,item/reasoning/summaryPartAdded,item/reasoning/textDelta,thread/compacted," +
    "model/rerouted,model/verification,modelProvider/authRecoveryStarted,modelProvider/authRecoveryCompleted," +
    "turn/moderationMetadata,model/safetyBuffering/updated,warning,guardianWarning,deprecationNotice," +
    "configWarning,fuzzyFileSearch/sessionUpdated,fuzzyFileSearch/sessionCompleted,thread/realtime/started," +
    "thread/realtime/itemAdded,thread/realtime/item/started,thread/realtime/item/transcript/delta," +
    "thread/realtime/item/completed,thread/realtime/transcript/delta,thread/realtime/transcript/done," +
    "thread/realtime/outputAudio/delta,thread/realtime/sdp,thread/realtime/error,thread/realtime/closed," +
    "windows/worldWritableWarning,windowsSandbox/setupCompleted,account/login/completed"
  ).split(","),
);

/** A kodel tool as this adapter names it: the server, a dot, the tool. */
export const CODEX_KODEL_PREFIX = "kodel.";
export const isCodexKodelCall = (name: string): boolean => name.startsWith(CODEX_KODEL_PREFIX);

/** Why kodel refused what codex asked; codex hands it to the model. */
export const CODEX_DENY_MESSAGE =
  "kodel refuses every request of a background agent: nobody is there to answer it";

/** How long a step's check may keep a kodel tool call open (`tool_timeout_sec`): a node may run an hour. */
export const CODEX_TOOL_TIMEOUT_S = 3600;
export const CODEX_MCP_STARTUP_S = 30;
/** How long the adapter waits for the server to say its port, to accept the socket and to answer a request. */
export const CODEX_LISTEN_MS = 30_000;
export const CODEX_REQUEST_MS = 60_000;

const SUMMARY_CHARS = 300;
const STDERR_KEEP = 2048;

// ── the profile ─────────────────────────────────────────────────────────────

/** The `-c` keys that turn off what is the person's own (codex spike, settings sources): hooks, `notify`, plugins, apps. */
export const CODEX_ISOLATION: readonly string[] = [
  "features.hooks=false",
  "notify=[]",
  "features.plugins=false",
  "features.apps=false",
];

const CODEX_SERVE = ["app-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token"];

const tomlString = (value: string): string => JSON.stringify(value);

/**
 * kodel's server as one `-c` key: the command, its argv (the role and the limits of a worker come by argv: codex gives
 * an MCP server no environment of the session), the state base by `env`, the limits of its start and its calls.
 */
export function codexKodelServer(mcpConfig: string): string {
  const parsed = JSON.parse(mcpConfig) as {
    mcpServers?: { kodel?: { command?: unknown; args?: unknown; env?: unknown } };
  };
  const server = parsed.mcpServers?.kodel;
  if (server === undefined || typeof server.command !== "string" || !Array.isArray(server.args)) {
    throw new Error("the kodel server of the agent is not given");
  }
  const args = (server.args as unknown[]).map((a) => tomlString(String(a))).join(",");
  const env =
    typeof server.env === "object" && server.env !== null
      ? Object.entries(server.env as Record<string, unknown>)
          .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          .map(([key, value]) => `${key}=${tomlString(String(value))}`)
      : [];
  return (
    `mcp_servers.kodel={command=${tomlString(server.command)},args=[${args}]` +
    `${env.length === 0 ? "" : `,env={${env.join(",")}}`}` +
    `,startup_timeout_sec=${CODEX_MCP_STARTUP_S},tool_timeout_sec=${CODEX_TOOL_TIMEOUT_S}` +
    `,default_tools_approval_mode="approve"}`
  );
}

/**
 * kodel's server as the HTTP endpoint the holder serves (TASK-M4CA): the `-c mcp_servers.kodel` of the argv is
 * replaced, and the token is read from the environment (`bearer_token_env_var`).
 */
export function codexOverHttp(argv: readonly string[], url: string): string[] {
  const at = argv.findIndex((value) => value.startsWith("mcp_servers.kodel={"));
  if (at < 0) throw new Error("codex's argv has no kodel server to point at the holder's endpoint");
  const out = [...argv];
  out[at] =
    `mcp_servers.kodel={url=${tomlString(url)},bearer_token_env_var=${tomlString(MCP_TOKEN_ENV)}` +
    `,startup_timeout_sec=${CODEX_MCP_STARTUP_S},tool_timeout_sec=${CODEX_TOOL_TIMEOUT_S}` +
    `,default_tools_approval_mode="approve"}`;
  return out;
}

/**
 * The argv of codex as an sdk worker: its app-server on a loopback WebSocket that answers a token only. The token's
 * hash is added by the holder (`--ws-token-sha256`); the conversation, the model and the permissions go over the
 * protocol, never in the argv.
 */
export function codexWorkerArgv(input: ProfileWorkerArgv): string[] {
  if (input.mechanism !== "sdk") {
    throw new Error(`codex can be a worker only with worker: sdk, not ${input.mechanism}`);
  }
  return [
    CODEX_ENGINE,
    ...CODEX_SERVE,
    ...CODEX_ISOLATION.flatMap((key) => ["-c", key]),
    "-c",
    codexKodelServer(input.mcpConfig),
  ];
}

/** Reads a built argv back: everything is kodel's own, the server of kodel is a worker's. */
export function codexArgvProblem(
  argv: readonly string[],
  expected: { mechanism: string; program: string },
): string | undefined {
  if (expected.mechanism !== "sdk") return "codex can be a worker only with worker: sdk";
  if (argv[0] !== expected.program) return `the program is not ${expected.program}`;
  for (const [i, element] of CODEX_SERVE.entries()) {
    if (argv[i + 1] !== element) return `"${element}" is missing`;
  }
  const rest = argv.slice(CODEX_SERVE.length + 1);
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag !== "-c" || value === undefined) return `"${flag ?? ""}" is not kodel's own`;
    if (CODEX_ISOLATION.includes(value)) {
      seen.add(value);
      continue;
    }
    if (value.startsWith("mcp_servers.kodel={")) {
      for (const word of ['"mcp"', '"--role","worker"', '"--no-decisions"', '"--no-wait-hint"']) {
        if (!value.includes(word)) return `the kodel server is not a worker's (${word} is missing)`;
      }
      seen.add("kodel");
      continue;
    }
    return `"-c ${value.split("=")[0] ?? ""}" is not kodel's own`;
  }
  for (const key of [...CODEX_ISOLATION, "kodel"]) {
    if (!seen.has(key)) return `"${key}" is missing`;
  }
  return undefined;
}

/** The variables codex is given, besides the session's mark and its own `TMPDIR`: what it needs to run and to log in. */
const CODEX_ENV_NAMES = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "TERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "CODEX_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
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
 * The environment of codex: an allow-list, never the starter's whole one. Whatever a process of the agent's user
 * holds in its environment a sandboxed command can read (the spike read it through `KERN_PROCARGS2`), so no token of
 * another program (`CLAUDE_CODE_*`, an API key) is passed on.
 */
export function codexEnv(base: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(workerEnv(base))) {
    if (CODEX_ENV_NAMES.has(key) || key.startsWith("LC_")) out[key] = value;
  }
  return out;
}

/**
 * The folders of the main checkout's `.git` that a commit from a worktree writes (codex spike, sandbox writes): its objects, the
 * worktree's own folder, and the folder of the run's branch and of its log (`refs/heads/kodel`). `.git/hooks`,
 * `.git/config`, `HEAD` and the other branches outside that folder stay closed. A folder that is not a worktree gets
 * none: a branch at the top of `refs/heads` is not opened either, so such a commit fails rather than open `main`.
 */
export function codexWritableRoots(cwd: string): string[] {
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const dotGit = join(cwd, ".git");
  let isFile = false;
  try {
    isFile = statSync(dotGit).isFile();
  } catch {
    return [];
  }
  if (!isFile) return [];
  const pointer = /^gitdir:\s*(.+)$/m.exec(read(dotGit) ?? "")?.[1]?.trim();
  if (pointer === undefined) return [];
  const gitdir = isAbsolute(pointer) ? pointer : resolve(cwd, pointer);
  const common = read(join(gitdir, "commondir"))?.trim();
  const commonDir = common === undefined || common === "" ? gitdir : resolve(gitdir, common);
  const roots = [join(commonDir, "objects"), gitdir];
  const ref = /^ref:\s*(refs\/heads\/\S+)\s*$/m.exec(read(join(gitdir, "HEAD")) ?? "")?.[1];
  const branchDir = ref === undefined ? "" : dirname(ref);
  if (branchDir.startsWith("refs/heads/")) {
    const logs = join(commonDir, "logs", branchDir);
    try {
      mkdirSync(logs, { recursive: true });
    } catch {
      // git makes it at the first commit; the sandbox then refuses that commit's log
    }
    roots.push(join(commonDir, branchDir), logs);
  }
  return roots.filter((root) => existsSync(root));
}

/**
 * `codex login status`: "Logged in using …" (exit 0) or "Not logged in" (exit 1). Only a clear "Not logged in" is a
 * refusal; a probe that fails or is late lets the start go on.
 */
export async function codexAuthProbe(
  exec: Exec,
  clock: () => number,
  timeoutMs: number = AUTH_PROBE_TIMEOUT_MS,
): Promise<AuthProbe> {
  const started = clock();
  let said: string;
  try {
    const result = await exec(CODEX_ENGINE, ["login", "status"], { timeoutMs });
    said = `${result.stdout}\n${result.stderr}`;
  } catch {
    return { known: false };
  }
  if (clock() - started >= timeoutMs) return { known: false };
  if (/^\s*Not logged in\b/m.test(said)) return { known: true, loggedIn: false };
  if (/^\s*Logged in\b/m.test(said)) return { known: true, loggedIn: true };
  return { known: false };
}

/** What `kodel agent attach` says of a codex sdk session: it has no terminal, and how a person takes it over. */
export function codexAttachHint(input: {
  name: string;
  session?: string;
  workdir?: string;
}): string {
  return `${input.name} is driven by kodel over codex's own protocol (worker: sdk): it has no terminal to connect. To take the conversation over: kodel agent stop ${input.name}, then codex resume ${input.session ?? "<id>"} in ${input.workdir ?? "its folder"}. kodel agent logs ${input.name} shows what it does`;
}

/** The `codex` entry of the profile table (`agent-profiles.ts`). */
export const codexProfile: AgentProfile = {
  name: CODEX_ENGINE,
  program: CODEX_ENGINE,
  terminalFlags: WORKER_ENGINES[CODEX_ENGINE]?.terminalFlags ?? [],
  idleWrites: false,
  resumeAcrossModes: false,
  mechanisms: ["sdk"],
  namesConversation: true,
  auth: { status: "codex login status", login: "codex login" },
  wait: "background",
  // a manager's closure (`manager-codex.ts`) and a real run of its scenario are recorded (docs/engines.md)
  managerReady: true,
  workerArgv: codexWorkerArgv,
  sessionArgv: () => {
    throw new Error(
      "codex names its own conversation: kodel starts it only as the agent of a run (kodel agent start --pipeline)",
    );
  },
  workerArgvProblem: codexArgvProblem,
  mcpConfig: workerMcpConfig,
  waitCommand: workerWaitCommand,
  waitCommandProblem,
  // codex has no tool lists that `-c` reaches: its sandbox and kodel's three guards hold it (docs/engines.md).
  allowlist: () => [],
  denylist: () => [],
  env: codexEnv,
  startPrompt: workerPrompt,
  resumePrompt,
  sessionIdOf: () => undefined,
  authProbe: codexAuthProbe,
  // codex is never started in a terminal of its own by kodel: nothing asks it to trust a folder.
  trustProbe: async () => "unknown",
  attachHint: codexAttachHint,
  digest,
};

// ── the reader: codex's messages to the session's events ────────────────────

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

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

/** The tool an item is, as the session names it, with the few words a person reads beside it; nothing for no tool. */
export function codexTool(item: Json): { name: string; summary?: string } | undefined {
  const withSummary = (name: string, summary: string | undefined) =>
    summary === undefined || summary === "" ? { name } : { name, summary: cut(summary) };
  switch (item.type) {
    case "commandExecution":
      return withSummary("shell", text(item.command));
    case "fileChange": {
      const paths = Array.isArray(item.changes)
        ? item.changes.flatMap((c) => (isObject(c) && typeof c.path === "string" ? [c.path] : []))
        : [];
      return withSummary("apply_patch", paths.join(", "));
    }
    case "mcpToolCall":
      return withSummary(
        `${text(item.server) ?? "mcp"}.${text(item.tool) ?? "tool"}`,
        jsonSummary(item.arguments),
      );
    case "dynamicToolCall":
      return withSummary(
        `${text(item.namespace) ?? "dynamic"}.${text(item.tool) ?? "tool"}`,
        jsonSummary(item.arguments),
      );
    case "collabAgentToolCall":
      return withSummary(`agent.${text(item.tool) ?? "tool"}`, text(item.prompt) ?? undefined);
    case "webSearch":
      return withSummary("web_search", text(item.query));
    default:
      return undefined;
  }
}

const TOOL_DONE = new Set(["completed"]);

/** The name of a server request that is a question to a person, and the refusal codex reads for it. */
const ASKS: Readonly<
  Record<
    string,
    {
      name: (params: Json) => string;
      detail: (params: Json) => string | undefined;
      refusal: Json | undefined;
    }
  >
> = {
  "item/commandExecution/requestApproval": {
    name: () => "shell",
    detail: (p) => text(p.command) ?? text(p.reason),
    refusal: { decision: "decline" },
  },
  "item/fileChange/requestApproval": {
    name: () => "apply_patch",
    detail: (p) => text(p.grantRoot) ?? text(p.reason),
    refusal: { decision: "decline" },
  },
  "item/permissions/requestApproval": {
    name: () => "permissions",
    detail: (p) => text(p.reason) ?? jsonSummary(p.permissions),
    refusal: { permissions: {}, scope: "turn" },
  },
  "mcpServer/elicitation/request": {
    name: (p) => `${text(p.serverName) ?? "mcp"}.elicitation`,
    detail: (p) => text(p.message),
    refusal: { action: "decline", content: null, _meta: null },
  },
  "item/tool/requestUserInput": {
    name: () => "request_user_input",
    detail: (p) => jsonSummary(p.questions),
    refusal: undefined,
  },
  execCommandApproval: {
    name: () => "shell",
    detail: (p) => (Array.isArray(p.command) ? p.command.join(" ") : text(p.reason)),
    refusal: { decision: "denied" },
  },
  applyPatchApproval: {
    name: () => "apply_patch",
    detail: (p) => text(p.reason),
    refusal: { decision: "denied" },
  },
};

export interface CodexReaderSink {
  event(event: EngineEvent): void;
  native(raw: Json): void;
  permission(request: PermissionRequest): void;
  unknown(why: string): void;
  /** A message kodel writes to the server (an answer to its request). */
  respond(message: Json): void;
  /** A kodel tool was called by a sub-agent (for the replays of recorded streams). */
  subagentCall?(name: string): void;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const windowName = (minutes: number | undefined, fallback: string): string => {
  if (minutes === 300) return "five_hour";
  if (minutes === 10_080) return "seven_day";
  if (minutes === undefined) return fallback;
  return minutes % 1440 === 0
    ? `${minutes / 1440}d`
    : minutes % 60 === 0
      ? `${minutes / 60}h`
      : `${minutes}m`;
};

/**
 * Pure: reads codex's messages one at a time and says what they mean. The same reader runs under the live adapter
 * and under the replays of recorded streams (`fixtures/engine-streams/codex/`).
 */
export class CodexStreamReader {
  /** The thread kodel drives; another thread's items are a sub-agent's. */
  thread: string | undefined;
  /** The turn of that thread that runs. */
  turn: string | undefined;
  private interruptAsked = false;
  private usage: Usage | undefined;
  /** How full the context is after the last call of the turn (`tokenUsage.last`, `modelContextWindow`). */
  private context: { used: number; window?: number } | undefined;
  private errorSaid = false;

  constructor(private readonly sink: CodexReaderSink) {}

  interrupting(): void {
    this.interruptAsked = true;
  }

  /** A line of text the server sent: one JSON message. */
  line(raw: string): void {
    const trimmed = raw.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.sink.unknown("a message that is not JSON");
      return;
    }
    this.message(parsed);
  }

  message(parsed: unknown): void {
    const { sink } = this;
    if (!isObject(parsed)) {
      sink.unknown("a message that is not an object");
      return;
    }
    const method = text(parsed.method);
    if (method === undefined) return; // an answer to kodel's request: the client's
    sink.native(parsed);
    const params = isObject(parsed.params) ? parsed.params : {};
    if (parsed.id !== undefined && parsed.id !== null) {
      this.request(parsed.id, method, params);
      return;
    }
    this.notification(method, params);
  }

  private request(id: unknown, method: string, params: Json): void {
    const { sink } = this;
    const ask = Object.hasOwn(ASKS, method) ? ASKS[method] : undefined;
    if (ask === undefined) {
      sink.respond({
        id,
        error: { code: -32601, message: `kodel does not serve ${method.slice(0, 64)} requests` },
      });
      return;
    }
    let answered = false;
    const detail = ask.detail(params);
    sink.permission({
      name: ask.name(params),
      ...(detail === undefined ? {} : { detail: cut(detail) }),
      refuse: () => {
        if (answered) return;
        answered = true;
        sink.respond(
          ask.refusal === undefined
            ? { id, error: { code: -32000, message: CODEX_DENY_MESSAGE } }
            : { id, result: ask.refusal },
        );
      },
    });
  }

  private notification(method: string, params: Json): void {
    const { sink } = this;
    const thread = text(params.threadId);
    const main = thread === undefined || this.thread === undefined || thread === this.thread;
    switch (method) {
      case "turn/started": {
        if (!main) return;
        const turn = isObject(params.turn) ? text(params.turn.id) : undefined;
        if (this.thread === undefined && thread !== undefined) this.thread = thread;
        this.turn = turn;
        this.usage = undefined;
        this.errorSaid = false;
        return;
      }
      case "item/agentMessage/delta":
        if (main && typeof params.delta === "string" && params.delta !== "") {
          sink.event({ type: "message.delta", text: params.delta });
        }
        return;
      case "item/commandExecution/outputDelta":
        if (main && typeof params.delta === "string" && typeof params.itemId === "string") {
          sink.event({ type: "tool.output.delta", tool: params.itemId, text: params.delta });
        }
        return;
      case "item/started":
      case "item/completed": {
        const item = isObject(params.item) ? params.item : undefined;
        if (item === undefined) return;
        const id = text(item.id);
        if (method === "item/completed" && item.type === "agentMessage") {
          const said = text(item.text) ?? "";
          if (main && said.trim() !== "") sink.event({ type: "message.completed", text: said });
          return;
        }
        const tool = codexTool(item);
        if (tool === undefined || id === undefined) return;
        if (method === "item/started") {
          if (!main && isCodexKodelCall(tool.name)) sink.subagentCall?.(tool.name);
          sink.event({
            type: "tool.started",
            tool: id,
            name: tool.name,
            ...(tool.summary === undefined ? {} : { summary: tool.summary }),
          });
        } else {
          const status = text(item.status);
          const failure = isObject(item.error) ? text(item.error.message) : undefined;
          const output = text(item.aggregatedOutput) ?? failure;
          sink.event({
            type: "tool.completed",
            tool: id,
            ok: status !== undefined && TOOL_DONE.has(status),
            ...(output === undefined || output === "" ? {} : { summary: cut(output) }),
          });
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        if (!main) return;
        const last =
          isObject(params.tokenUsage) && isObject(params.tokenUsage.last)
            ? params.tokenUsage.last
            : undefined;
        if (last === undefined) return;
        const input = number(last.inputTokens) ?? 0;
        const cached = number(last.cachedInputTokens) ?? 0;
        const used = this.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        used.input += Math.max(0, input - cached);
        used.cacheRead += cached;
        used.cacheWrite += number(last.cacheWriteInputTokens) ?? 0;
        used.output += number(last.outputTokens) ?? 0;
        this.usage = used;
        // the last call holds the whole conversation: that is how full the context is
        const total = number(last.totalTokens) ?? input + (number(last.outputTokens) ?? 0);
        const window = isObject(params.tokenUsage)
          ? number(params.tokenUsage.modelContextWindow)
          : undefined;
        this.context = {
          used: Math.round(total),
          ...(window === undefined || window <= 0 ? {} : { window: Math.round(window) }),
        };
        return;
      }
      case "account/rateLimits/updated": {
        const limits = isObject(params.rateLimits) ? params.rateLimits : undefined;
        if (limits === undefined) return;
        const windows = (["primary", "secondary"] as const).flatMap((key) => {
          const window = isObject(limits[key]) ? (limits[key] as Json) : undefined;
          const percent = window === undefined ? undefined : number(window.usedPercent);
          if (window === undefined || percent === undefined) return [];
          const resets = number(window.resetsAt);
          return [
            {
              name: windowName(number(window.windowDurationMins), key),
              used: Math.min(1, Math.max(0, percent / 100)),
              ...(resets === undefined
                ? {}
                : { resets_at: Math.round(resets < 1e12 ? resets * 1000 : resets) }),
            },
          ];
        });
        if (windows.length > 0) sink.event({ type: "usage.limits", windows });
        return;
      }
      case "error": {
        if (!main || params.willRetry === true) return;
        const message = isObject(params.error) ? text(params.error.message) : undefined;
        if (message !== undefined && message !== "") {
          this.errorSaid = true;
          sink.event({ type: "error", message });
        }
        return;
      }
      case "turn/completed": {
        if (!main) return; // a sub-agent's turn ends inside the main one
        const turn = isObject(params.turn) ? params.turn : {};
        const status = text(turn.status);
        const failure = isObject(turn.error) ? text(turn.error.message) : undefined;
        if (status === "failed" && failure !== undefined && !this.errorSaid) {
          sink.event({ type: "error", message: failure });
        }
        const said =
          this.interruptAsked || status === "interrupted"
            ? "interrupted"
            : status === "completed"
              ? "ok"
              : "error";
        const used = this.usage;
        const context = this.context;
        this.interruptAsked = false;
        this.usage = undefined;
        this.errorSaid = false;
        this.turn = undefined;
        sink.event({
          type: "turn.completed",
          status: said,
          ...(used === undefined
            ? {}
            : {
                tokens: {
                  input: used.input,
                  output: used.output,
                  ...(used.cacheRead > 0 ? { cache_read: used.cacheRead } : {}),
                  ...(used.cacheWrite > 0 ? { cache_write: used.cacheWrite } : {}),
                },
              }),
          ...(context === undefined ? {} : { context }),
        });
        return;
      }
      default:
        if (!CODEX_KNOWN_METHODS.has(method)) sink.unknown(`a notification ${method.slice(0, 80)}`);
    }
  }
}

// ── the socket ──────────────────────────────────────────────────────────────

interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

type WebSocketMaker = new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocketLike;

/**
 * Opens the runtime's own WebSocket with a bearer token on the upgrade (Node 22's and Bun's both take `headers`).
 * Resolves when it is open; a refusal (401) or a late answer rejects, without the token in the error.
 */
export function openEngineSocket(
  url: string,
  token: string,
  timeoutMs: number = CODEX_LISTEN_MS,
): Promise<WebSocketLike> {
  const Maker = (globalThis as { WebSocket?: unknown }).WebSocket as WebSocketMaker | undefined;
  if (Maker === undefined) return Promise.reject(new Error("this runtime has no WebSocket"));
  return new Promise((resolve, reject) => {
    let ws: WebSocketLike;
    try {
      ws = new Maker(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (error) {
      reject(new Error(`the engine's socket could not be opened: ${(error as Error).message}`));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // never opened
      }
      reject(new Error("the engine's socket did not open in time"));
    }, timeoutMs);
    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    const refused = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("the engine refused the socket"));
    };
    ws.addEventListener("error", refused);
    ws.addEventListener("close", refused);
  });
}

/** JSON-RPC as codex's app-server speaks it: no `jsonrpc` field, ids of kodel's own requests are numbers. */
export class CodexRpc {
  private next = 0;
  private readonly waiting = new Map<
    number,
    { done: (value: Json) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private closed = false;

  constructor(
    private readonly ws: WebSocketLike,
    on: { message(raw: string): void; close(): void },
    private readonly requestMs: number = CODEX_REQUEST_MS,
  ) {
    ws.addEventListener("message", (event) => {
      const data = event.data;
      const raw =
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? new TextDecoder().decode(data)
            : String(data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        on.message(raw);
        return;
      }
      if (isObject(parsed) && parsed.method === undefined && typeof parsed.id === "number") {
        const pending = this.waiting.get(parsed.id);
        if (pending !== undefined) {
          this.waiting.delete(parsed.id);
          clearTimeout(pending.timer);
          pending.done(parsed);
          return;
        }
      }
      on.message(raw);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [id, pending] of this.waiting) {
        clearTimeout(pending.timer);
        pending.done({ id, error: { code: -1, message: "the engine's socket closed" } });
      }
      this.waiting.clear();
      on.close();
    });
  }

  /** Sends a request; resolves with its result, rejects with the error codex answered. */
  async request(method: string, params: Json): Promise<Json> {
    const answer = await this.call(method, params);
    if (isObject(answer.error)) {
      throw new Error(`${method}: ${text(answer.error.message) ?? "the engine refused it"}`);
    }
    return isObject(answer.result) ? answer.result : {};
  }

  /** Sends a request; resolves with the whole answer (`result` or `error`). */
  call(method: string, params: Json): Promise<Json> {
    if (this.closed) {
      return Promise.resolve({ error: { code: -1, message: "the engine's socket is closed" } });
    }
    const id = ++this.next;
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        done({ id, error: { code: -1, message: `${method} was not answered in time` } });
      }, this.requestMs);
      this.waiting.set(id, { done, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  write(message: Json): void {
    if (this.closed || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      // the socket is going: its close says so
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // closed
    }
  }
}

/**
 * `kodel ws-check <url>` (not a command of the CLI): opens the socket with the token of `KODEL_WS_CHECK_TOKEN`, asks
 * `initialize` and prints what answered. The packaging checks run it on the built file under plain Node and Bun.
 */
export async function wsCheckMain(
  url: string,
  token: string,
  out: (text: string) => void,
): Promise<number> {
  try {
    const ws = await openEngineSocket(url, token, 10_000);
    const rpc = new CodexRpc(ws, { message: () => {}, close: () => {} }, 10_000);
    const hello = await rpc.request("initialize", {
      clientInfo: { name: "kodel", title: "kodel", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    rpc.close();
    out(`ok ${text(hello.userAgent) ?? ""}\n`);
    return 0;
  } catch (error) {
    out(`refused: ${(error as Error).message}\n`);
    return 1;
  }
}

// ── the adapter ─────────────────────────────────────────────────────────────

/** The ANSI colours codex may put around its words on stderr. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape is what is stripped
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const PORT = /ws:\/\/127\.0\.0\.1:(\d+)/;

const textInput = (said: string): Json[] => [{ type: "text", text: said, text_elements: [] }];

/** How codex is told the permissions of the session (the contract's table). */
export function codexApproval(permissions: EngineStart["permissions"]): Json {
  return permissions === "auto"
    ? { approvalPolicy: "on-request", approvalsReviewer: "auto_review" }
    : { approvalPolicy: "never" };
}

/** The sandbox of every turn (codex spike, sandbox writes): the worktree, the `.git` paths of a commit, the network; `/tmp` closed. */
export function codexSandboxPolicy(cwd: string): Json {
  return {
    type: "workspaceWrite",
    writableRoots: codexWritableRoots(cwd),
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: true,
  };
}

/** The person's MCP servers, off for the thread: every server `config/read` names besides kodel's. */
export function codexForeignServersOff(config: unknown): Json {
  const servers = isObject(config) && isObject(config.mcp_servers) ? config.mcp_servers : {};
  return Object.fromEntries(
    Object.keys(servers)
      .filter((name) => name !== "kodel" && /^[A-Za-z0-9_-]+$/.test(name))
      .map((name) => [`mcp_servers.${name}.enabled`, false]),
  );
}

export class CodexSdkAdapter implements EngineAdapter {
  readonly engine = CODEX_ENGINE;
  readonly capabilities = CODEX_CAPABILITIES;

  constructor(private readonly options: { listenMs?: number; requestMs?: number } = {}) {}

  isWhole(raw: Record<string, unknown>): boolean {
    return typeof raw.method === "string" && CODEX_WHOLE_METHODS.has(raw.method);
  }

  isKodelCall(name: string): boolean {
    return isCodexKodelCall(name);
  }

  async start(request: EngineStart, listener: EngineListener): Promise<EngineSession> {
    // The token lives here only: the server gets its hash, no file and no environment holds it.
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest("hex");
    let tmp: string | undefined;
    if (request.dir !== undefined) {
      tmp = join(request.dir, "tmp");
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
    }
    const env = {
      ...codexEnv(request.env),
      ...(tmp === undefined ? {} : { TMPDIR: tmp }),
      ...(request.mcp === undefined ? {} : { [MCP_TOKEN_ENV]: request.mcp.token }),
    };
    const argv =
      request.mcp === undefined ? request.argv : codexOverHttp(request.argv, request.mcp.url);
    const child = await spawnEngine(
      {
        argv: [...argv, "--ws-token-sha256", hash],
        cwd: request.cwd,
        env,
        ...(request.wrap === undefined ? {} : { wrap: request.wrap }),
      },
      ["ignore", "pipe", "pipe"],
    );
    const { stdout, stderr } = child;
    stdout?.resume();
    let said = "";
    let heard = "";
    let portFound: ((port: number) => void) | undefined;
    let gone = false;
    let fail: ((error: Error) => void) | undefined;
    stderr?.setEncoding("utf8");
    stderr?.on("data", (chunk: string) => {
      said = (said + chunk).slice(-STDERR_KEEP);
      if (portFound !== undefined) {
        heard = (heard + chunk.replace(ANSI, "")).slice(-STDERR_KEEP);
        const port = PORT.exec(heard)?.[1];
        if (port !== undefined) portFound(Number(port));
      }
    });

    let rpc: CodexRpc | undefined;
    let interruptWhenKnown = false;
    const reader = new CodexStreamReader({
      event: (event) => {
        if (!gone) listener.event(event);
      },
      native: (raw) => listener.native(raw),
      permission: (asked) => listener.permission(asked),
      unknown: (why) => listener.unknown(why),
      respond: (message) => rpc?.write(message),
    });

    child.once("close", (code, signal) => {
      gone = true;
      rpc?.close();
      fail?.(new Error(`codex ended before it answered (${signal ?? `exit code ${code}`})`));
      if (code !== 0 && signal === null && said.trim() !== "") {
        listener.event({ type: "error", message: `codex said: ${said.replace(ANSI, "").trim()}` });
      }
      listener.exit({ code, signal: signal ?? null });
    });

    const approval = codexApproval(request.permissions);
    // Under kodel's sandbox codex's own would nest (`sandbox-exec` refuses to run inside another): kodel's holds.
    // A session that may write nothing (a manager) is read-only on every turn, whatever else holds it.
    const sandbox = () =>
      request.readOnly === true
        ? { type: "readOnly" }
        : request.wrap === undefined
          ? codexSandboxPolicy(request.cwd)
          : { type: "dangerFullAccess" };
    // The model and the effort of the next turns: a person's change is taken by the next `turn/start`.
    let model = request.model;
    let effort = request.effort;

    const ready = new Promise<EngineReady>((resolveReady, rejectReady) => {
      let settled = false;
      fail = (error) => {
        if (settled) return;
        settled = true;
        fail = undefined;
        rejectReady(error);
      };
      const listenMs = this.options.listenMs ?? CODEX_LISTEN_MS;
      const port = new Promise<number>((resolvePort, rejectPort) => {
        const timer = setTimeout(
          () => rejectPort(new Error("codex did not say where it listens")),
          listenMs,
        );
        portFound = (value) => {
          portFound = undefined;
          clearTimeout(timer);
          resolvePort(value);
        };
      });
      (async () => {
        // Inside a container its port is the container's: the sandbox gives the host's port that leads there.
        const inside = await port;
        const at = request.reach === undefined ? inside : await request.reach(inside);
        const ws = await openEngineSocket(`ws://127.0.0.1:${at}`, token, listenMs);
        const client = new CodexRpc(
          ws,
          {
            message: (raw) => reader.line(raw),
            close: () => {
              if (!gone) fail?.(new Error("codex closed its socket"));
            },
          },
          this.options.requestMs ?? CODEX_REQUEST_MS,
        );
        rpc = client;
        const hello = await client.request("initialize", {
          clientInfo: { name: "kodel", title: "kodel", version: "1" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
        client.notify("initialized");
        // A read-only session (a manager) has no sandbox of kodel's around it: the person's servers are turned off
        // only by this list, so a config codex did not give means no thread.
        const config = await client
          .request("config/read", { cwd: request.cwd })
          .catch((error: unknown) => {
            if (request.readOnly === true) throw error;
            return {} as Json;
          });
        if (
          request.readOnly === true &&
          !(isObject(config.config) && isObject(config.config.mcp_servers ?? {}))
        ) {
          throw new Error("codex did not say which MCP servers its config has");
        }
        const thread = {
          cwd: request.cwd,
          ...approval,
          // Read-only at the start: a writable sandbox here makes codex trust the checkout in the person's config.
          sandbox: "read-only",
          config: codexForeignServersOff(config.config),
          ...(request.model === undefined ? {} : { model: request.model }),
        };
        const opened =
          request.resume === undefined
            ? await client.request("thread/start", thread)
            : await client.request("thread/resume", {
                threadId: request.resume,
                excludeTurns: true,
                ...thread,
              });
        const id = isObject(opened.thread) ? text(opened.thread.id) : undefined;
        if (id === undefined) throw new Error("codex named no thread");
        reader.thread = id;
        const version = /\d+\.\d+\.\d+/.exec(text(hello.userAgent) ?? "")?.[0];
        return {
          nativeId: id,
          ...(request.resume === undefined ? { observed: true } : {}),
          ...(version === undefined ? {} : { engineVersion: version }),
        } satisfies EngineReady;
      })().then(
        (value) => {
          if (settled) return;
          settled = true;
          fail = undefined;
          resolveReady(value);
        },
        (error: unknown) => fail?.(error instanceof Error ? error : new Error(String(error))),
      );
    });

    const interruptNow = (): void => {
      const thread = reader.thread;
      const turn = reader.turn;
      if (rpc === undefined || thread === undefined) return;
      if (turn === undefined) {
        interruptWhenKnown = true;
        return;
      }
      interruptWhenKnown = false;
      void rpc.call("turn/interrupt", { threadId: thread, turnId: turn });
    };

    return {
      pid: child.pid as number,
      ready,
      send: (said) => {
        const client = rpc;
        const thread = reader.thread;
        if (client === undefined || thread === undefined)
          throw new Error("codex has no thread yet");
        void client
          .call("turn/start", {
            threadId: thread,
            input: textInput(said),
            cwd: request.cwd,
            ...approval,
            sandboxPolicy: sandbox(),
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
          })
          .then((answer) => {
            const result = isObject(answer.result) ? answer.result : undefined;
            const turn =
              result !== undefined && isObject(result.turn) ? text(result.turn.id) : undefined;
            if (turn !== undefined && reader.turn === undefined) reader.turn = turn;
            if (interruptWhenKnown) interruptNow();
            if (isObject(answer.error) && !gone) {
              listener.event({
                type: "error",
                message: `codex did not start the turn: ${text(answer.error.message) ?? "no reason"}`,
              });
              listener.event({ type: "turn.completed", status: "error" });
            }
          });
      },
      steer: async (said) => {
        const client = rpc;
        const thread = reader.thread;
        const turn = reader.turn;
        if (client === undefined || thread === undefined || turn === undefined) return false;
        const answer = await client.call("turn/steer", {
          threadId: thread,
          expectedTurnId: turn,
          input: textInput(said),
        });
        return answer.error === undefined;
      },
      interrupt: () => {
        reader.interrupting();
        interruptNow();
      },
      setModel: (next) => {
        model = next;
      },
      setEffort: (next) => {
        effort = next;
      },
      end: () => {
        rpc?.close();
      },
    };
  }
}

/** The adapter the holder makes for an sdk session of codex. */
export const codexEngineAdapter = (): EngineAdapter => new CodexSdkAdapter();

// ── replays of recorded streams ─────────────────────────────────────────────

/**
 * Plays a recorded stream of codex through the reader the adapter uses: each message the server sent, and where the
 * recording says kodel sent an interrupt, the interrupt. A permission is refused as the holder refuses it; a
 * `turn/steer` the server answered with a result is counted as a message that entered a running turn.
 */
export function replayCodexStream(recorded: string): StreamReplay {
  const adapter = new CodexSdkAdapter();
  const out: StreamReplay = {
    events: [],
    whole: 0,
    heldBack: 0,
    permissions: [],
    unknown: [],
    responses: [],
    subagentKodelCalls: [],
    steered: 0,
  };
  const reader = new CodexStreamReader({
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
    respond: (message) => out.responses.push(message),
    subagentCall: (name) => out.subagentKodelCalls.push(name),
  });
  const steers = new Set<unknown>();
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
      if (sent.method === "turn/interrupt") reader.interrupting();
      if (sent.method === "turn/steer") steers.add(sent.id);
      continue;
    }
    if (isObject(parsed) && parsed.method === undefined && parsed.id !== undefined) {
      const result = isObject(parsed.result) ? parsed.result : undefined;
      if (result !== undefined && isObject(result.thread) && reader.thread === undefined) {
        reader.thread = text(result.thread.id);
      }
      if (steers.has(parsed.id) && result !== undefined) out.steered = (out.steered ?? 0) + 1;
      continue;
    }
    reader.message(parsed);
  }
  return out;
}
