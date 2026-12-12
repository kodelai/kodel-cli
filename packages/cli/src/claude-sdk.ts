/**
 * Claude-specific: the engine adapter of an sdk session (`worker: sdk`, TASK-FHXB). kodel drives `claude -p
 * --input-format stream-json --output-format stream-json` (the argv is `sdkWorkerArgv`, built by the starter): a
 * turn is a user message written to its input, everything it does comes back as stream-json on its output and is
 * normalized here into the events of the session (`sessions/events.ts`) by the same parse the print worker's digest
 * uses (`parseClaudeEvent`). No package of Anthropic's SDK is used (D-2): this is a client of the protocol.
 *
 * - Interrupt: the protocol's own control request (`{"type":"control_request","request":{"subtype":"interrupt"}}`),
 *   which the SDK sends and claude 2.1.x answers by ending the turn with an error result; no signal is sent, so a
 *   tool the turn started is ended by claude itself. The turn is then reported `interrupted`.
 * - Permissions: `--permission-prompts none` makes claude refuse at once what would prompt; whatever it still asks
 *   over the protocol (`can_use_tool`, a dialog) is handed to the holder, which refuses it, and answered `deny`.
 *   Any other request of claude's is answered with an error, so nothing waits on the host.
 * - The native channel: every raw event goes to the holder, which releases only those `isWhole` names (complete
 *   values, never the partial `stream_event`s).
 * - A call of a kodel tool is a `tool_use` named `mcp__kodel__*`, a subagent's too (it carries `parent_tool_use_id`
 *   and is reported the same way, so the watcher's `lastCall` sees it).
 */
import type { ChildProcess } from "node:child_process";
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
} from "@kodel-ai/local";
import {
  type Effort,
  type ModelChoice,
  type SdkCapabilities,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { type ClaudeItem, parseClaudeLine, toolArgument } from "./claude-stream";

export const CLAUDE_ENGINE = "claude";

/**
 * What claude declares (D-12): an interrupt and its usage limits (both in its recorded streams, TC-60); a message
 * sent during a turn waits for its end (`steer` false); its own TUI takes the conversation over only between turns.
 */
export const CLAUDE_CAPABILITIES: SdkCapabilities = sdkCapabilities({
  interrupt: true,
  usageLimits: true,
  // `set_model`, a control request of the protocol: the model of the turns from the next one on.
  setModel: true,
  // `apply_flag_settings` with `effortLevel` (claude 2.1.335 answers it with success): the effort from the next turn.
  setEffort: true,
  nativeAttach: "sequential",
});

/** The raw events the native channel may release: each carries a finished value. Never `stream_event`. */
export const CLAUDE_WHOLE_EVENTS: ReadonlySet<string> = new Set([
  "system",
  "assistant",
  "user",
  "result",
  "rate_limit_event",
]);

export const KODEL_TOOL_PREFIX = "mcp__kodel__";

export const isClaudeKodelCall = (name: string): boolean => name.startsWith(KODEL_TOOL_PREFIX);

/** How long the adapter waits for claude's answer to `initialize` before it goes on without its version. */
export const CLAUDE_INITIALIZE_MS = 10_000;

/** The most of one line of claude's output that is read; a longer one is dropped as an event that cannot be shown. */
export const CLAUDE_LINE_LIMIT = 16 * 1024 * 1024;

/** The requests of claude that are a question to a person: refused through the holder, as a permission. */
const ASKS = new Set(["can_use_tool", "request_user_dialog", "elicitation"]);

/** Why kodel refused what claude asked; claude hands it to the model. */
export const CLAUDE_DENY_MESSAGE =
  "kodel refuses every permission request of a background agent: nobody is there to answer it";

const SUMMARY_CHARS = 300;

/** The few words of a tool's input a person reads beside its name: a command or a path, else the input, cut. */
export function claudeToolSummary(name: string, input: unknown): string | undefined {
  const argument = toolArgument(name, input);
  if (argument !== undefined) return argument;
  if (input === undefined) return undefined;
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    return undefined;
  }
  if (text === "" || text === "{}") return undefined;
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 1)}…` : text;
}

// ── what kodel writes to claude ─────────────────────────────────────────────

/** A turn: a user message of the stream-json input. */
export const claudeUserMessage = (text: string, sessionId: string): Record<string, unknown> => ({
  type: "user",
  message: { role: "user", content: text },
  parent_tool_use_id: null,
  session_id: sessionId,
});

export const claudeControlRequest = (
  requestId: string,
  subtype: "initialize" | "interrupt",
): Record<string, unknown> => ({
  type: "control_request",
  request_id: requestId,
  request: { subtype },
});

/** The control request that sets the model of the next turns. */
export const claudeSetModelRequest = (
  requestId: string,
  model: string,
): Record<string, unknown> => ({
  type: "control_request",
  request_id: requestId,
  request: { subtype: "set_model", model },
});

/** The control request that sets the effort of the next turns, as a flag setting of the session. */
export const claudeSetEffortRequest = (
  requestId: string,
  effort: Effort,
): Record<string, unknown> => ({
  type: "control_request",
  request_id: requestId,
  request: { subtype: "apply_flag_settings", settings: { effortLevel: effort } },
});

/** The answer to a question of claude's: a refusal. */
export const claudeDenyResponse = (requestId: string): Record<string, unknown> => ({
  type: "control_response",
  response: {
    subtype: "success",
    request_id: requestId,
    response: { behavior: "deny", message: CLAUDE_DENY_MESSAGE },
  },
});

/** The answer to a request kodel does not serve (a hook callback, an MCP message of an SDK server). */
export const claudeErrorResponse = (
  requestId: string,
  subtype: string,
): Record<string, unknown> => ({
  type: "control_response",
  response: {
    subtype: "error",
    request_id: requestId,
    error: `kodel does not serve ${subtype.slice(0, 64)} requests`,
  },
});

// ── the reader: claude's lines to the session's events ──────────────────────

export interface ClaudeReaderSink {
  event(event: EngineEvent): void;
  native(raw: Record<string, unknown>): void;
  permission(request: PermissionRequest): void;
  unknown(why: string): void;
  /** A line kodel writes to claude's input (an answer to its request). */
  respond(message: Record<string, unknown>): void;
  /** claude answered a control request of kodel's. */
  answered?(item: Extract<ClaudeItem, { kind: "response" }>): void;
  /** A kodel tool was called by a subagent (for the replays of recorded streams). */
  subagentCall?(name: string): void;
}

/**
 * Pure: reads claude's output one line at a time and says what it means. The same reader runs under the live
 * adapter and under the replays of recorded streams (`fixtures/engine-streams/claude/`).
 */
export class ClaudeStreamReader {
  private interruptAsked = false;
  /**
   * What the conversation had cost at the last result: claude's `total_cost_usd` counts the whole conversation,
   * what a resumed process continues included. Unknown for a resumed process until its first result.
   */
  private spent: number | undefined;

  constructor(
    private readonly sink: ClaudeReaderSink,
    options: { resumed?: boolean } = {},
  ) {
    this.spent = options.resumed === true ? undefined : 0;
  }

  /** kodel asked claude to end the turn: the result that ends it is `interrupted`. */
  interrupting(): void {
    this.interruptAsked = true;
  }

  line(text: string): void {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const { raw, item } = parseClaudeLine(trimmed);
    if (raw !== undefined) this.sink.native(raw);
    this.item(item);
  }

  private item(item: ClaudeItem): void {
    const { sink } = this;
    switch (item.kind) {
      case "message":
        for (const block of item.blocks) {
          if (block.type === "text") {
            // A subagent's words are its own; the session shows what it did (its tools), and its report.
            if (
              item.parent === undefined &&
              item.role === "assistant" &&
              block.text.trim() !== ""
            ) {
              sink.event({ type: "message.completed", text: block.text });
            }
          } else if (block.type === "tool_use") {
            if (item.parent !== undefined && isClaudeKodelCall(block.name)) {
              sink.subagentCall?.(block.name);
            }
            const summary = claudeToolSummary(block.name, block.input);
            sink.event({
              type: "tool.started",
              tool: block.id,
              name: block.name,
              ...(summary === undefined ? {} : { summary }),
            });
          } else {
            sink.event({
              type: "tool.completed",
              tool: block.id,
              ok: !block.isError,
              ...(block.text === "" ? {} : { summary: block.text }),
            });
          }
        }
        return;
      case "partial":
        if (item.parent === undefined && item.text !== "") {
          sink.event({ type: "message.delta", text: item.text });
        }
        return;
      case "result": {
        for (const denial of item.denials) {
          const detail = claudeToolSummary(denial.name, denial.input);
          sink.event({
            type: "permission.denied",
            name: denial.name,
            by: "engine",
            ...(detail === undefined ? {} : { detail }),
          });
        }
        const status = this.interruptAsked ? "interrupted" : item.isError ? "error" : "ok";
        this.interruptAsked = false;
        // A turn costs what the total grew by; the first turn of a resumed process cannot tell its own part.
        const cost =
          item.costUsd === undefined || this.spent === undefined
            ? undefined
            : Math.max(0, item.costUsd - this.spent);
        if (item.costUsd !== undefined) this.spent = item.costUsd;
        sink.event({
          type: "turn.completed",
          status,
          ...(cost === undefined ? {} : { cost: { usd: cost } }),
          ...(item.tokens === undefined ? {} : { tokens: item.tokens }),
          ...(item.context === undefined ? {} : { context: item.context }),
        });
        return;
      }
      case "limits":
        if (item.limits.length > 0) {
          sink.event({
            type: "usage.limits",
            windows: item.limits.map((l) => ({
              name: l.name,
              used: l.used,
              ...(l.resetsAt === undefined ? {} : { resets_at: l.resetsAt }),
            })),
          });
        }
        return;
      case "request": {
        if (!ASKS.has(item.subtype)) {
          sink.respond(claudeErrorResponse(item.requestId, item.subtype));
          return;
        }
        const name = item.toolName ?? item.subtype;
        const detail = claudeToolSummary(name, item.input);
        let answered = false;
        sink.permission({
          name,
          ...(detail === undefined ? {} : { detail }),
          refuse: () => {
            if (answered) return;
            answered = true;
            sink.respond(claudeDenyResponse(item.requestId));
          },
        });
        return;
      }
      case "response":
        sink.answered?.(item);
        return;
      case "unknown":
        sink.unknown(item.why);
        return;
      case "init":
        // Every turn of claude begins with it; one that begins while kodel gave it nothing is claude's own.
        sink.event({ type: "turn.begun" });
        return;
      case "task":
        sink.event({
          type: "task.started",
          task: item.task,
          kind: item.taskKind,
          ...(item.description === undefined ? {} : { description: item.description }),
        });
        return;
      case "task_end":
        sink.event({ type: "task.completed", task: item.task, status: item.status });
        return;
      case "quiet":
        return;
    }
  }
}

// ── the adapter ─────────────────────────────────────────────────────────────

/** Splits a byte stream into lines; a line longer than the limit is dropped and said once. */
function lineSplitter(onLine: (line: string) => void, onTooLong: () => void) {
  let rest = "";
  let dropping = false;
  return {
    push(chunk: string): void {
      let text = rest + chunk;
      rest = "";
      for (;;) {
        const at = text.indexOf("\n");
        if (at < 0) break;
        const line = text.slice(0, at);
        text = text.slice(at + 1);
        if (dropping) {
          dropping = false;
          continue;
        }
        onLine(line);
      }
      if (text.length > CLAUDE_LINE_LIMIT) {
        if (!dropping) onTooLong();
        dropping = true;
        text = "";
      }
      rest = text;
    },
    end(): void {
      if (rest !== "" && !dropping) onLine(rest);
      rest = "";
    },
  };
}

const STDERR_KEEP = 2048;

export class ClaudeSdkAdapter implements EngineAdapter {
  readonly engine = CLAUDE_ENGINE;
  readonly capabilities = CLAUDE_CAPABILITIES;

  constructor(private readonly options: { initializeMs?: number } = {}) {}

  isWhole(raw: Record<string, unknown>): boolean {
    return typeof raw.type === "string" && CLAUDE_WHOLE_EVENTS.has(raw.type);
  }

  isKodelCall(name: string): boolean {
    return isClaudeKodelCall(name);
  }

  async start(request: EngineStart, listener: EngineListener): Promise<EngineSession> {
    const conversation = request.resume ?? request.session;
    if (conversation === undefined) {
      throw new Error("claude is started with the id of its conversation (new or continued)");
    }
    const child: ChildProcess = await spawnEngine(claudeOverHttp(request), [
      "pipe",
      "pipe",
      "pipe",
    ]);
    const { stdin, stdout, stderr } = child;
    if (stdin === null || stdout === null || stderr === null) {
      child.kill("SIGKILL");
      throw new Error("claude was started without its pipes");
    }
    let gone = false;
    let requests = 0;
    const write = (message: Record<string, unknown>): void => {
      if (gone || stdin.destroyed || stdin.writableEnded) return;
      stdin.write(`${JSON.stringify(message)}\n`);
    };
    // A pipe that closes under a write is claude going: its exit says so.
    stdin.on("error", () => {});

    let settle: ((version?: string, models?: ModelChoice[]) => void) | undefined;
    let fail: ((error: Error) => void) | undefined;
    const initializeId = `kodel-${++requests}`;
    const reader = new ClaudeStreamReader(
      {
        event: (event) => {
          if (!gone) listener.event(event);
        },
        native: (raw) => listener.native(raw),
        permission: (asked) => listener.permission(asked),
        unknown: (why) => listener.unknown(why),
        respond: write,
        answered: (item) => {
          if (item.requestId === initializeId) settle?.(item.version, item.models);
        },
      },
      { resumed: request.resume !== undefined },
    );
    const lines = lineSplitter(
      (line) => reader.line(line),
      () => listener.unknown("a line longer than kodel reads"),
    );
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => lines.push(chunk));
    stdout.on("end", () => lines.end());
    let said = "";
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      said = (said + chunk).slice(-STDERR_KEEP);
    });

    // `close`, not `exit`: the last lines of its output are read before its end is said.
    child.once("close", (code, signal) => {
      lines.end();
      gone = true;
      fail?.(new Error(`claude ended before it answered (${signal ?? `exit code ${code}`})`));
      if (code !== 0 && signal === null && said.trim() !== "") {
        listener.event({ type: "error", message: `claude said: ${said.trim()}` });
      }
      listener.exit({ code, signal: signal ?? null });
    });

    // The SDK's first request: claude answers it with its version. One that does not answer is let go.
    const ready = new Promise<EngineReady>((resolve, reject) => {
      const timer = setTimeout(() => settle?.(), this.options.initializeMs ?? CLAUDE_INITIALIZE_MS);
      settle = (version, models) => {
        settle = undefined;
        fail = undefined;
        clearTimeout(timer);
        resolve({
          nativeId: conversation,
          ...(version === undefined ? {} : { engineVersion: version }),
          ...(models === undefined || models.length === 0 ? {} : { models }),
        });
      };
      fail = (error) => {
        settle = undefined;
        fail = undefined;
        clearTimeout(timer);
        reject(error);
      };
    });
    write(claudeControlRequest(initializeId, "initialize"));

    return {
      pid: child.pid as number,
      ready,
      send: (text) => write(claudeUserMessage(text, conversation)),
      interrupt: () => {
        reader.interrupting();
        write(claudeControlRequest(`kodel-${++requests}`, "interrupt"));
      },
      setModel: (model) => write(claudeSetModelRequest(`kodel-${++requests}`, model)),
      setEffort: (effort) => write(claudeSetEffortRequest(`kodel-${++requests}`, effort)),
      end: () => {
        if (!stdin.destroyed && !stdin.writableEnded) stdin.end();
      },
    };
  }
}

/** The adapter the holder makes for an sdk session of claude. */
export const claudeEngineAdapter = (): EngineAdapter => new ClaudeSdkAdapter();

// ── replays of recorded streams ─────────────────────────────────────────────

/** A line of a recording that kodel wrote to the engine, not one the engine wrote. */
export const RECORDED_SENT_KEY = "kodel_sent";

export interface StreamReplay {
  events: EngineEvent[];
  /** The raw events the native channel would release. */
  whole: number;
  /** The raw events it would hold back. */
  heldBack: number;
  permissions: string[];
  unknown: string[];
  /** What kodel answered (denials, errors). */
  responses: Record<string, unknown>[];
  /** Calls of kodel tools made by a subagent. */
  subagentKodelCalls: string[];
  /** Messages that entered a running turn (an engine that declares `steer`). */
  steered?: number;
  /** What made the adapter end the session (opencode: its rules or servers changed from outside kodel). */
  failed?: string[];
  /** The models the engine listed in its answers (claude: to `initialize`), which a change of the model picks from. */
  models?: number;
}

/**
 * Plays a recorded stream of claude through the reader the adapter uses: each line the engine wrote, and, where
 * the recording says kodel wrote an interrupt, the interrupt. A permission is refused as the holder refuses it.
 */
export function replayClaudeStream(
  text: string,
  options: { resumed?: boolean } = {},
): StreamReplay {
  const adapter = new ClaudeSdkAdapter();
  const out: StreamReplay = {
    events: [],
    whole: 0,
    heldBack: 0,
    permissions: [],
    unknown: [],
    responses: [],
    subagentKodelCalls: [],
  };
  const reader = new ClaudeStreamReader(
    {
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
    },
    options,
  );
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const sent = sentOf(line);
    if (sent === undefined) {
      reader.line(line);
      const { item } = parseClaudeLine(line);
      if (item.kind === "response" && item.models !== undefined) {
        out.models = (out.models ?? 0) + item.models.length;
      }
      continue;
    }
    const request = sent.request as { subtype?: unknown } | undefined;
    if (sent.type === "control_request" && request?.subtype === "interrupt") reader.interrupting();
  }
  return out;
}

const sentOf = (line: string): Record<string, unknown> | undefined => {
  if (!line.includes(RECORDED_SENT_KEY)) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    const sent =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)[RECORDED_SENT_KEY]
        : undefined;
    return typeof sent === "object" && sent !== null && !Array.isArray(sent)
      ? (sent as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The start with kodel's server served by the holder (TASK-M4CA): `--mcp-config` names the HTTP endpoint, and the
 * token is read from the environment by claude's own expansion, never written into the argv.
 */
export function claudeOverHttp(request: EngineStart): EngineStart {
  if (request.mcp === undefined) return request;
  const at = request.argv.indexOf("--mcp-config");
  if (at < 0 || at + 1 >= request.argv.length) {
    throw new Error("claude's argv has no --mcp-config to point at kodel's server");
  }
  const config = JSON.stringify({
    mcpServers: {
      kodel: {
        type: "http",
        url: request.mcp.url,
        headers: { Authorization: `Bearer \${${MCP_TOKEN_ENV}}` },
      },
    },
  });
  const argv = [...request.argv];
  argv[at + 1] = config;
  return { ...request, argv, env: { ...request.env, [MCP_TOKEN_ENV]: request.mcp.token } };
}
