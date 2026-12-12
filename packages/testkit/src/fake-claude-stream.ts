/**
 * A scripted fake `claude` that speaks stream-json (TASK-FHXB): a program that stands for `claude -p --input-format
 * stream-json --output-format stream-json`, for the tests that drive an sdk session through the real adapter, the
 * real holder or the built kodel. It is written to a folder under the engine's own name, so a launcher finds it on
 * `PATH` and starts it with the argv of the real profile; it runs on plain Node.
 *
 * What it does: it answers the probes (`--version`, `auth status --json`); started as an sdk worker it logs its
 * start (argv, conversation, permission mode, model, the marks of its environment), answers `initialize` with its
 * version, and plays one scripted turn for each user message it reads, the way claude writes them: `system/init`,
 * partial text (`stream_event`), `assistant` and `user` messages with tool calls and results, `rate_limit_event`,
 * then a `result`. A turn can:
 *
 * - `say` text (two partial pieces, then the whole message);
 * - call a tool (`tool`), or a kodel tool (`kodel`): with `mcp: true` the call goes to the kodel server of its
 *   `--mcp-config`, for real, over stdio; `$RUN` in the arguments is the run id the turn's message names;
 * - `drive` the run: `pipeline_next_step`, then for each `node` answer run `do` (a shell command, in the step's
 *   workdir) and `pipeline_complete_step`, until an answer is not a step (a wait, the end); a subagent's call of a
 *   kodel tool is written with `parent_tool_use_id` (`parent: true`);
 * - `ask` a permission over the protocol (`can_use_tool`) and wait for kodel's answer, which it logs;
 * - `hang` until it is interrupted (a `control_request` `interrupt`), `wait`, report `limits`, write an `unknown`
 *   event and a broken line, `exit`.
 *
 * Its input closing ends it. Every line it reads is logged (`FakeClaudeStream.events()`).
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEventLog } from "./event-log";

export type FakeClaudeStep =
  | { say: string }
  | {
      tool: string;
      input?: Record<string, unknown>;
      output?: string;
      error?: boolean;
      parent?: boolean;
    }
  | { kodel: string; args?: Record<string, unknown>; parent?: boolean }
  | { drive: true; do?: string }
  | { ask: string; input?: Record<string, unknown> }
  | { hang: true }
  | { wait: number }
  | { limits: number }
  | { unknown: true }
  | { exit: number };

export interface FakeClaudeTurn {
  steps: FakeClaudeStep[];
  /** The turn ends in an error result. */
  error?: boolean;
  cost?: number;
}

export interface FakeClaudeStreamOptions {
  /** The folder the program is written to: put it first on `PATH`. */
  dir: string;
  /** The program's name. */
  name?: string;
  /** The Node that runs it. */
  node?: string;
  /** What `--version` says and `initialize` answers. */
  version?: string;
  /** One per user message, in order. */
  turns?: FakeClaudeTurn[];
  /** Every turn past `turns`; by default it drives the run (`drive`) and says so. */
  rest?: FakeClaudeTurn;
  /** Calls of kodel tools go to the server of `--mcp-config`; without it they are answered `{}`. */
  mcp?: boolean;
  /** Other commands beside it: a name and the argv it stands for (`kodel: ["node", "<artifact>"]`). */
  shims?: Record<string, readonly string[]>;
}

export interface FakeClaudeStart {
  pid: number;
  argv: string[];
  cwd: string;
  session?: string;
  resumed: boolean;
  permissionMode?: string;
  model?: string;
  engine: string | null;
}

export interface FakeClaudeStream {
  bin: string;
  program: string;
  /** Every line of the log, oldest first: `start`, `turn`, `kodel`, `answer`, `interrupt`, `end`. */
  events(): Record<string, unknown>[];
  starts(): FakeClaudeStart[];
}

const quote = (part: string): string => `'${part.replaceAll("'", `'\\''`)}'`;

const SCRIPT = String.raw`import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const config = JSON.parse(readFileSync(new URL("./fake-claude-stream.json", import.meta.url), "utf8"));
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write(config.version + " (Claude Code)\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "fake" }) + "\n");
  process.exit(0);
}
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};
const log = (entry) => {
  try {
    appendFileSync(config.log, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
  } catch {}
};
const resumed = valueOf("--resume") !== undefined;
const session = valueOf("--resume") ?? valueOf("--session-id") ?? "00000000-0000-4000-8000-000000000000";
log({
  event: "start",
  argv,
  cwd: process.cwd(),
  session,
  resumed,
  permissionMode: valueOf("--permission-mode"),
  model: valueOf("--model"),
  engine: process.env.KODEL_ENGINE ?? null,
});
if (!argv.includes("-p") || valueOf("--input-format") !== "stream-json") {
  process.stderr.write("fake claude: started without -p --input-format stream-json\n");
  process.exit(2);
}
process.stdout.on("error", () => {});
let n = 0;
const id = (prefix) => prefix + "_" + String(++n).padStart(4, "0");
const emit = (event) => {
  try {
    process.stdout.write(JSON.stringify(event) + "\n");
  } catch {}
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// The kodel server of --mcp-config, over stdio, started at the first call.
let server;
const callKodel = async (name, args) => {
  if (!config.mcp) return {};
  if (server === undefined) {
    const parsed = JSON.parse(valueOf("--mcp-config") ?? "{}");
    const entry = parsed.mcpServers && parsed.mcpServers.kodel;
    if (!entry) throw new Error("no kodel server in --mcp-config");
    if (entry.type === "http") {
      // kodel's server served by the holder (TASK-M4CA): Streamable HTTP, \${VAR} in a header expanded as claude does.
      const headers = {};
      for (const [k, v] of Object.entries(entry.headers ?? {})) {
        headers[k] = String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] ?? "");
      }
      let sessionId;
      let next = 0;
      const post = async (message) => {
        const response = await fetch(entry.url, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify(message),
        });
        sessionId = response.headers.get("mcp-session-id") ?? sessionId;
        const text = await response.text();
        if (message.id === undefined) return undefined;
        if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
          for (const line of text.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              const data = JSON.parse(line.slice(5));
              if (data.id === message.id) return data;
            } catch {}
          }
          return { error: { message: "no answer in the stream" } };
        }
        try {
          return JSON.parse(text);
        } catch {
          return { error: { message: "HTTP " + response.status + ": " + text.slice(0, 200) } };
        }
      };
      const request = (method, params) => post({ jsonrpc: "2.0", id: ++next, method, params });
      server = { child: undefined, request };
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fake-claude", version: config.version },
      });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      log({ event: "mcp", transport: "http", url: entry.url });
    }
  }
  if (server === undefined) {
    const parsed = JSON.parse(valueOf("--mcp-config") ?? "{}");
    const entry = parsed.mcpServers && parsed.mcpServers.kodel;
    const child = spawn(entry.command, entry.args ?? [], {
      env: { ...process.env, ...(entry.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const waiting = new Map();
    let next = 0;
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      rest += chunk;
      let at;
      while ((at = rest.indexOf("\n")) >= 0) {
        const line = rest.slice(0, at);
        rest = rest.slice(at + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        const pending = waiting.get(message.id);
        if (pending) {
          waiting.delete(message.id);
          pending(message);
        }
      }
    });
    child.stderr.on("data", () => {});
    const request = (method, params) =>
      new Promise((done) => {
        const at = ++next;
        waiting.set(at, done);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: at, method, params }) + "\n");
      });
    server = { child, request };
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-claude", version: config.version },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }
  const answer = await server.request("tools/call", { name, arguments: args });
  const text = ((answer.result && answer.result.content) || []).map((c) => c.text ?? "").join("");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = { text };
  }
  if (answer.error) value = { error: answer.error.message };
  return value;
};

let interrupted = false;
let wake;
const answers = new Map();

const initEvent = () => ({
  type: "system",
  subtype: "init",
  cwd: process.cwd(),
  session_id: session,
  tools: ["Task", "Bash", "Read", "Edit", "Write", "mcp__kodel__pipeline_next_step", "mcp__kodel__pipeline_complete_step"],
  mcp_servers: [{ name: "kodel", status: config.mcp ? "connected" : "pending" }],
  model: valueOf("--model") ?? "fake-model",
  permissionMode: valueOf("--permission-mode") ?? "default",
  claude_code_version: config.version,
  uuid: id("u"),
});
const assistant = (content, parent) =>
  emit({
    type: "assistant",
    message: { id: id("msg"), type: "message", role: "assistant", model: "fake-model", content },
    parent_tool_use_id: parent ?? null,
    session_id: session,
    uuid: id("u"),
  });
const toolResult = (toolUseId, text, isError, parent) =>
  emit({
    type: "user",
    message: { role: "user", content: [{ tool_use_id: toolUseId, type: "tool_result", content: text, is_error: isError }] },
    parent_tool_use_id: parent ?? null,
    session_id: session,
    uuid: id("u"),
  });
const say = (text) => {
  const half = Math.ceil(text.length / 2);
  for (const piece of [text.slice(0, half), text.slice(half)]) {
    if (piece === "") continue;
    emit({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } },
      parent_tool_use_id: null,
      session_id: session,
      uuid: id("u"),
    });
  }
  assistant([{ type: "text", text }]);
};
const fill = (value, run) =>
  JSON.parse(JSON.stringify(value ?? {}).split("$RUN").join(run ?? ""));
const kodel = async (name, args, parent) => {
  const toolUseId = id("toolu");
  const full = "mcp__kodel__" + name;
  assistant([{ type: "tool_use", id: toolUseId, name: full, input: args }], parent);
  const answer = await callKodel(name, args);
  log({ event: "kodel", name, args, parent: parent ?? null, answer });
  toolResult(toolUseId, [{ type: "text", text: JSON.stringify(answer) }], answer.error !== undefined, parent);
  return answer;
};

const play = async (step, run) => {
  if (step.say !== undefined) say(step.say);
  else if (step.tool !== undefined) {
    const toolUseId = id("toolu");
    const parent = step.parent ? "toolu_parent" : undefined;
    assistant([{ type: "tool_use", id: toolUseId, name: step.tool, input: step.input ?? {} }], parent);
    toolResult(toolUseId, step.output ?? "", step.error === true, parent);
  } else if (step.kodel !== undefined) {
    if (step.parent) {
      const task = id("toolu");
      assistant([{ type: "tool_use", id: task, name: "Task", input: { description: "a subagent", prompt: "call kodel" } }]);
      await kodel(step.kodel, fill(step.args, run), task);
      toolResult(task, [{ type: "text", text: "the subagent is done" }], false);
    } else await kodel(step.kodel, fill(step.args, run));
  } else if (step.drive) {
    let last = "nothing";
    for (let i = 0; i < 30 && !interrupted; i++) {
      const answer = await kodel("pipeline_next_step", { run_id: run });
      if (answer.node === undefined) {
        last = Object.keys(answer).filter((key) => key !== "ok")[0] ?? "nothing";
        break;
      }
      if (step.do !== undefined) {
        const ran = spawnSync("sh", ["-c", step.do], { cwd: answer.node.workdir ?? process.cwd(), stdio: "ignore" });
        log({ event: "do", status: ran.status });
      }
      await kodel("pipeline_complete_step", { run_id: run, node_slug: answer.node.slug, attempt: answer.node.attempt });
    }
    say("The run of " + run + " is at: " + last + ".");
  } else if (step.ask !== undefined) {
    const requestId = id("perm");
    const answered = new Promise((done) => answers.set(requestId, done));
    emit({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: step.ask, input: step.input ?? {}, permission_suggestions: [] },
    });
    const answer = await answered;
    log({ event: "answer", request_id: requestId, answer });
    const toolUseId = id("toolu");
    assistant([{ type: "tool_use", id: toolUseId, name: step.ask, input: step.input ?? {} }]);
    toolResult(toolUseId, (answer.response && answer.response.message) || "denied", true);
  } else if (step.hang) {
    await new Promise((done) => {
      wake = done;
    });
  } else if (step.wait !== undefined) {
    await Promise.race([sleep(step.wait), new Promise((done) => (wake = done))]);
  } else if (step.limits !== undefined) {
    emit({
      type: "rate_limit_event",
      // as claude 2.1.332 says it: the use of each window in unifiedWindows, none at the top
      rate_limit_info: { status: "allowed", resetsAt: 1795003600, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: step.limits, resetsAt: 1795003600, status: "allowed" } } },
      uuid: id("u"),
      session_id: session,
    });
  } else if (step.unknown) {
    emit({ type: "fake_event_of_a_newer_claude", session_id: session });
    try {
      process.stdout.write("{\"type\":\"assistant\",\n");
    } catch {}
  } else if (step.exit !== undefined) {
    log({ event: "exit", code: step.exit });
    process.exit(step.exit);
  }
};

let turnIndex = 0;
// claude's total_cost_usd is what the conversation cost so far, not one turn
let spent = 0;
const runTurn = async (text) => {
  const turn = (config.turns ?? [])[turnIndex] ?? config.rest ?? { steps: [{ drive: true }] };
  turnIndex++;
  interrupted = false;
  const run = (/r_[a-z0-9]+_[a-z0-9]+/.exec(text) ?? [])[0];
  log({ event: "turn", text, run });
  emit(initEvent());
  for (const step of turn.steps) {
    if (interrupted) break;
    await play(step, run);
  }
  wake = undefined;
  if (interrupted) {
    emit({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, parent_tool_use_id: null, session_id: session, uuid: id("u") });
    emit({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 10, num_turns: 1, session_id: session, total_cost_usd: spent, usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: [], uuid: id("u") });
    return;
  }
  emit({
    type: "result",
    subtype: turn.error ? "error_during_execution" : "success",
    is_error: turn.error === true,
    duration_ms: 10,
    num_turns: 1,
    result: "",
    session_id: session,
    total_cost_usd: (spent += turn.cost ?? 0.01),
    usage: { input_tokens: 10, output_tokens: 5 },
    permission_denials: [],
    uuid: id("u"),
  });
};

const queue = [];
let busy = false;
let closed = false;
const pump = async () => {
  if (busy) return;
  busy = true;
  while (queue.length > 0) await runTurn(queue.shift());
  busy = false;
  if (closed) finish();
};
const finish = () => {
  log({ event: "end" });
  if (server && server.child) server.child.kill();
  process.exit(0);
};
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log({ event: "bad_input", line });
    return;
  }
  if (message.type === "control_request") {
    const subtype = message.request && message.request.subtype;
    log({ event: "control", subtype });
    if (subtype === "interrupt") {
      interrupted = true;
      if (wake) wake();
    }
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response: subtype === "initialize" ? { commands: [], claude_code_version: config.version } : {},
      },
    });
  } else if (message.type === "control_response") {
    const done = answers.get(message.response && message.response.request_id);
    if (done) done(message.response);
  } else if (message.type === "user") {
    const content = message.message && message.message.content;
    queue.push(typeof content === "string" ? content : JSON.stringify(content));
    void pump();
  } else log({ event: "bad_input", line });
});
lines.on("close", () => {
  closed = true;
  if (!busy) finish();
});
`;

/** Writes the fake `claude` into `options.dir`, and answers how a test finds and reads it. */
export function writeFakeClaudeStream(options: FakeClaudeStreamOptions): FakeClaudeStream {
  const { dir } = options;
  const name = options.name ?? "claude";
  const node = options.node ?? "node";
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-claude-stream.mjs");
  const log = join(dir, "fake-claude-stream.log");
  writeFileSync(script, SCRIPT);
  writeFileSync(
    join(dir, "fake-claude-stream.json"),
    JSON.stringify({
      log,
      version: options.version ?? "2.1.332",
      mcp: options.mcp === true,
      turns: options.turns ?? [],
      ...(options.rest === undefined ? {} : { rest: options.rest }),
    }),
  );
  const executable = (file: string, lines: string[]): string => {
    const path = join(dir, file);
    writeFileSync(path, `${["#!/bin/sh", ...lines].join("\n")}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const program = executable(name, [`exec ${quote(node)} ${quote(script)} "$@"`]);
  for (const [shim, argv] of Object.entries(options.shims ?? {})) {
    executable(shim, [`exec ${argv.map(quote).join(" ")} "$@"`]);
  }
  const events = (): Record<string, unknown>[] => readEventLog(log);
  return {
    bin: dir,
    program,
    events,
    starts: () =>
      events()
        .filter((entry) => entry.event === "start")
        .map(({ event: _event, ...start }) => start as unknown as FakeClaudeStart),
  };
}
