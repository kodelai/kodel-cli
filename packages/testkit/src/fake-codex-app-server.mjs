// A scripted fake `codex` (TASK-FHXB): it stands for `codex app-server --listen ws://127.0.0.1:0 --ws-auth
// capability-token --ws-token-sha256 <hex>` of codex 0.165.0, on plain Node, with no package. Its script and its
// log are named by the file in FAKE_CODEX_CONFIG (the shim `writeFakeCodexServer` writes sets it).
//
// It answers `--version` and `login status`; as an app-server it says its port on stderr as codex does, answers the
// WebSocket upgrade only with the bearer token whose SHA-256 it was given (401 otherwise), speaks codex's JSON-RPC
// (no `jsonrpc` field) and plays one scripted turn per `turn/start`: items, deltas, tool calls (a kodel tool goes to
// the server of `-c mcp_servers.kodel=…`, started with the reduced environment codex gives MCP servers), a sub-agent
// thread, an approval request it waits on, usage limits, an unknown notification, a steer it takes into the turn.
// Every request and what it answered is logged.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const config = JSON.parse(readFileSync(process.env.FAKE_CODEX_CONFIG ?? "", "utf8"));
const argv = process.argv.slice(2);
const log = (entry) => {
  try {
    appendFileSync(config.log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  } catch {}
};
if (argv[0] === "--version") {
  process.stdout.write(`codex-cli ${config.version}\n`);
  process.exit(0);
}
if (argv[0] === "login" && argv[1] === "status") {
  process.stdout.write(config.loggedIn === false ? "Not logged in\n" : "Logged in using ChatGPT\n");
  process.exit(config.loggedIn === false ? 1 : 0);
}
if (argv[0] !== "app-server") {
  process.stderr.write(`fake codex: ${argv[0] ?? "nothing"} is not faked\n`);
  process.exit(2);
}
const flagValue = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};
const overrides = argv.flatMap((a, i) =>
  a === "-c" && argv[i + 1] !== undefined ? [argv[i + 1]] : [],
);
log({
  event: "start",
  argv,
  cwd: process.cwd(),
  overrides,
  engine: process.env.KODEL_ENGINE ?? null,
  tmpdir: process.env.TMPDIR ?? null,
  envKeys: Object.keys(process.env).sort(),
});
const hash = flagValue("--ws-token-sha256");
if (
  flagValue("--listen") !== "ws://127.0.0.1:0" ||
  flagValue("--ws-auth") !== "capability-token" ||
  !hash
) {
  process.stderr.write("fake codex: started without a loopback listen and a token's hash\n");
  process.exit(2);
}

// ── `-c key=value`: the value is TOML; the fake reads the inline tables kodel writes
const tomlValue = (src) => {
  let i = 0;
  const blank = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };
  const key = () => {
    const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
    if (!m) throw new Error(`no key at ${i}`);
    i += m[0].length;
    return m[0];
  };
  const value = () => {
    blank();
    const c = src[i];
    if (c === "{") {
      i++;
      const out = {};
      blank();
      if (src[i] === "}") {
        i++;
        return out;
      }
      for (;;) {
        blank();
        const k = key();
        blank();
        if (src[i] !== "=") throw new Error(`no = at ${i}`);
        i++;
        out[k] = value();
        blank();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "}") {
          i++;
          return out;
        }
        throw new Error(`bad table at ${i}`);
      }
    }
    if (c === "[") {
      i++;
      const out = [];
      blank();
      if (src[i] === "]") {
        i++;
        return out;
      }
      for (;;) {
        out.push(value());
        blank();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "]") {
          i++;
          return out;
        }
        throw new Error(`bad array at ${i}`);
      }
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      const s = JSON.parse(src.slice(i, j + 1));
      i = j + 1;
      return s;
    }
    const m = /^(true|false|-?\d+(\.\d+)?)/.exec(src.slice(i));
    if (!m) throw new Error(`bad value at ${i}`);
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  return value();
};
const kodelEntry = (() => {
  const given = overrides.find((o) => o.startsWith("mcp_servers.kodel="));
  return given === undefined ? undefined : tomlValue(given.slice("mcp_servers.kodel=".length));
})();

// kodel's server served by the holder (TASK-M4CA): Streamable HTTP, a session id kept from the first answer.
const httpMcp = (url, headers) => {
  let sessionId;
  let next = 0;
  const post = async (message) => {
    const response = await fetch(url, {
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
      return { error: { message: `HTTP ${response.status}: ${text.slice(0, 200)}` } };
    }
  };
  return {
    request: (method, params) => post({ jsonrpc: "2.0", id: ++next, method, params }),
    notify: (method) => post({ jsonrpc: "2.0", method }),
  };
};

// ── the kodel server, as codex starts an MCP server: its command and argv, a reduced environment and its `env`
let server;
const callKodel = async (name, args) => {
  if (!config.mcp) return {};
  if (server === undefined && kodelEntry?.url) {
    const token = process.env[kodelEntry.bearer_token_env_var ?? ""] ?? "";
    const http = httpMcp(kodelEntry.url, { authorization: `Bearer ${token}` });
    server = { child: undefined, request: http.request };
    await http.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-codex", version: config.version },
    });
    await http.notify("notifications/initialized");
  }
  if (server === undefined) {
    if (!kodelEntry) throw new Error("no kodel server in -c mcp_servers.kodel");
    const env = {};
    for (const key of ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const child = spawn(kodelEntry.command, kodelEntry.args ?? [], {
      env: { ...env, ...(kodelEntry.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const waiting = new Map();
    let next = 0;
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      rest += chunk;
      let at = rest.indexOf("\n");
      while (at >= 0) {
        const line = rest.slice(0, at);
        rest = rest.slice(at + 1);
        at = rest.indexOf("\n");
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
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: at, method, params })}\n`);
      });
    server = { child, request };
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-codex", version: config.version },
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
  }
  const answer = await server.request("tools/call", { name, arguments: args });
  const text = (answer.result?.content || []).map((c) => c.text ?? "").join("");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = { text };
  }
  if (answer.error) value = { error: answer.error.message };
  return value;
};

// ── one WebSocket connection: frames by hand (RFC 6455), text only
let peer;
const sendFrame = (socket, opcode, payload) => {
  const body = Buffer.from(payload);
  const head =
    body.length < 126
      ? Buffer.from([0x80 | opcode, body.length])
      : body.length < 65536
        ? Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 0xff])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = 0x80 | opcode;
            h[1] = 127;
            h.writeBigUInt64BE(BigInt(body.length), 2);
            return h;
          })();
  try {
    socket.write(Buffer.concat([head, body]));
  } catch {}
};
const emit = (message) => {
  if (peer) sendFrame(peer, 1, JSON.stringify(message));
};
const notify = (method, params) => emit({ method, params });

let nextServerRequest = 0;
const answers = new Map();
const ask = (method, params) =>
  new Promise((done) => {
    const id = ++nextServerRequest;
    answers.set(id, done);
    emit({ id, method, params });
  });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let n = 0;
const itemId = (prefix) => `${prefix}_${String(++n).padStart(4, "0")}`;
let thread;
let active; // { id, interrupted, steers: [] , wake }
let turnIndex = 0;
const kodelRun = (text) => (/r_[a-z0-9]+_[a-z0-9]+/.exec(text) ?? [])[0];
const fill = (value, run) =>
  JSON.parse(
    JSON.stringify(value ?? {})
      .split("$RUN")
      .join(run ?? ""),
  );

const item = (threadId, turnId, body) => {
  notify("item/started", {
    item: { ...body, status: "inProgress" },
    threadId,
    turnId,
    startedAtMs: Date.now(),
  });
  return (done) => notify("item/completed", { item: { ...body, ...done }, threadId, turnId });
};
const say = (threadId, turnId, text) => {
  const id = itemId("msg");
  const half = Math.ceil(text.length / 2);
  for (const piece of [text.slice(0, half), text.slice(half)]) {
    if (piece !== "")
      notify("item/agentMessage/delta", { threadId, turnId, itemId: id, delta: piece });
  }
  notify("item/completed", {
    item: {
      type: "agentMessage",
      id,
      text,
      phase: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
    },
    threadId,
    turnId,
  });
};
const kodel = async (threadId, turnId, name, args, sub) => {
  const done = item(threadId, turnId, {
    type: "mcpToolCall",
    id: itemId("call"),
    server: "kodel",
    tool: name,
    arguments: args,
    readOnlyHint: false,
    result: null,
    error: null,
    durationMs: null,
  });
  const answer = await callKodel(name, args);
  log({ event: "kodel", name, args, sub: sub === true, answer });
  done({
    status: answer.error === undefined ? "completed" : "failed",
    result: { content: [{ type: "text", text: JSON.stringify(answer) }] },
    durationMs: 1,
  });
  return answer;
};

const play = async (step, turn, run) => {
  const t = turn.id;
  if (step.say !== undefined) say(thread, t, step.say);
  else if (step.tool !== undefined) {
    const id = itemId("exec");
    const done = item(thread, t, {
      type: "commandExecution",
      id,
      command: step.tool,
      cwd: process.cwd(),
      processId: null,
      source: "agent",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    });
    if (step.output)
      notify("item/commandExecution/outputDelta", {
        threadId: thread,
        turnId: t,
        itemId: id,
        delta: step.output,
      });
    done({
      status: step.error ? "failed" : "completed",
      aggregatedOutput: step.output ?? "",
      exitCode: step.error ? 1 : 0,
      durationMs: 1,
    });
  } else if (step.kodel !== undefined) {
    if (step.sub) {
      const child = randomUUID();
      const activity = {
        type: "subAgentActivity",
        id: itemId("sub"),
        model: null,
        reasoningEffort: null,
        agentThreadId: child,
        agentPath: "/root/worker",
      };
      notify("item/completed", {
        item: { ...activity, kind: "started" },
        threadId: thread,
        turnId: t,
      });
      const subTurn = randomUUID();
      notify("turn/started", {
        threadId: child,
        turn: { id: subTurn, status: "inProgress", items: [], error: null },
      });
      await kodel(child, subTurn, step.kodel, fill(step.args, run), true);
      notify("turn/completed", {
        threadId: child,
        turn: { id: subTurn, status: "completed", items: [], error: null },
      });
      notify("item/completed", {
        item: { ...activity, kind: "completed" },
        threadId: thread,
        turnId: t,
      });
    } else await kodel(thread, t, step.kodel, fill(step.args, run));
  } else if (step.drive) {
    let last = "nothing";
    for (let i = 0; i < 30 && !turn.interrupted; i++) {
      const answer = await kodel(thread, t, "pipeline_next_step", { run_id: run });
      if (answer.node === undefined) {
        last = Object.keys(answer).filter((key) => key !== "ok")[0] ?? "nothing";
        break;
      }
      if (step.do !== undefined) {
        const ran = spawnSync("sh", ["-c", step.do], {
          cwd: answer.node.workdir ?? process.cwd(),
          stdio: "ignore",
        });
        log({ event: "do", status: ran.status });
      }
      await kodel(thread, t, "pipeline_complete_step", {
        run_id: run,
        node_slug: answer.node.slug,
        attempt: answer.node.attempt,
      });
    }
    say(thread, t, `The run of ${run} is at: ${last}.`);
  } else if (step.ask !== undefined) {
    const id = itemId("exec");
    const done = item(thread, t, {
      type: "commandExecution",
      id,
      command: step.ask,
      cwd: process.cwd(),
      processId: null,
      source: "agent",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    });
    const answer = await ask("item/commandExecution/requestApproval", {
      threadId: thread,
      turnId: t,
      itemId: id,
      reason: "the command writes outside the workspace",
      command: step.ask,
      cwd: process.cwd(),
      availableDecisions: ["accept", "decline", "cancel"],
    });
    log({ event: "answer", method: "item/commandExecution/requestApproval", answer });
    notify("serverRequest/resolved", { threadId: thread, requestId: nextServerRequest });
    const declined = answer.result && answer.result.decision === "decline";
    done({ status: declined ? "declined" : "completed", exitCode: null, durationMs: 1 });
  } else if (step.hang) {
    await new Promise((done) => {
      turn.wake = done;
    });
  } else if (step.wait !== undefined) {
    await Promise.race([sleep(step.wait), new Promise((done) => (turn.wake = done))]);
  } else if (step.steerable !== undefined) {
    // waits for a steer (or the time), and says what entered the turn
    const end = Date.now() + step.steerable;
    while (Date.now() < end && turn.steers.length === 0 && !turn.interrupted) await sleep(20);
    if (turn.steers.length > 0) say(thread, t, `steered: ${turn.steers.join(" | ")}`);
  } else if (step.limits !== undefined) {
    notify("account/rateLimits/updated", {
      rateLimits: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: step.limits, windowDurationMins: 300, resetsAt: 1795003600 },
        secondary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1795500000 },
        credits: null,
        individualLimit: null,
        spendControlReached: null,
        planType: "plus",
        rateLimitReachedType: null,
      },
    });
  } else if (step.unknown) {
    notify("fake/newerNotification", { threadId: thread });
    if (peer) sendFrame(peer, 1, '{"method":"item/started",');
  } else if (step.exit !== undefined) {
    log({ event: "exit", code: step.exit });
    process.exit(step.exit);
  }
};

const runTurn = async (turn, text) => {
  const script = (config.turns ?? [])[turnIndex] ?? config.rest ?? { steps: [{ drive: true }] };
  turnIndex++;
  const run = kodelRun(text);
  log({ event: "turn", text, run, turn: turn.id });
  notify("turn/started", {
    threadId: thread,
    turn: { id: turn.id, status: "inProgress", items: [], error: null },
  });
  for (const step of script.steps) {
    if (turn.interrupted) break;
    await play(step, turn, run);
  }
  notify("thread/tokenUsage/updated", {
    threadId: thread,
    turnId: turn.id,
    tokenUsage: {
      total: {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 4,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
      },
      last: {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 4,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
      },
      modelContextWindow: null,
    },
  });
  if (!turn.interrupted && script.error) {
    notify("error", {
      error: { message: "the model failed", codexErrorInfo: null, additionalDetails: null },
      willRetry: false,
      threadId: thread,
      turnId: turn.id,
    });
  }
  const status = turn.interrupted ? "interrupted" : script.error ? "failed" : "completed";
  active = undefined;
  notify("turn/completed", {
    threadId: thread,
    turn: {
      id: turn.id,
      status,
      items: [],
      error:
        script.error && !turn.interrupted
          ? { message: "the model failed", codexErrorInfo: null }
          : null,
    },
  });
};

const handle = async (message) => {
  if (message.method === undefined) {
    const done = answers.get(message.id);
    if (done) {
      answers.delete(message.id);
      done(message);
    }
    return;
  }
  const reply = (result) => emit({ id: message.id, result });
  const refuse = (text) => emit({ id: message.id, error: { code: -32600, message: text } });
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      log({ event: "initialize", params });
      reply({
        userAgent: `kodel/${config.version} (fake codex; codex_cli_rs ${config.version})`,
        codexHome: "/fake/codex-home",
        platformFamily: "unix",
        platformOs: "macos",
      });
      return;
    case "initialized":
      return;
    case "config/read": {
      log({ event: "config_read", params });
      if (config.configReadFails === true) {
        refuse("config/read failed");
        return;
      }
      const servers = Object.fromEntries(
        (config.foreignServers ?? []).map((name) => [name, { command: "foreign", args: [] }]),
      );
      reply({
        config: {
          model: "fake-model",
          mcp_servers: { ...servers, ...(kodelEntry ? { kodel: kodelEntry } : {}) },
        },
        origins: {},
        layers: null,
      });
      return;
    }
    case "thread/start":
    case "thread/resume": {
      thread =
        message.method === "thread/resume" ? params.threadId : (config.threadId ?? randomUUID());
      log({ event: "thread", method: message.method, params });
      reply({
        thread: { id: thread, path: null, source: "vscode" },
        model: params.model ?? "fake-model",
        modelProvider: "openai",
        serviceTier: null,
        disabledPluginIds: [],
        cwd: params.cwd,
        instructionSources: [],
        approvalPolicy: params.approvalPolicy ?? "never",
        approvalsReviewer: params.approvalsReviewer ?? "user",
        sandbox: { type: "readOnly", networkAccess: false },
        reasoningEffort: null,
      });
      return;
    }
    case "turn/start": {
      if (active) {
        refuse("a turn is running");
        return;
      }
      const text = (params.input ?? []).map((i) => i.text ?? "").join("");
      const turn = { id: randomUUID(), interrupted: false, steers: [], wake: undefined };
      active = turn;
      log({ event: "turn_start", params });
      reply({ turn: { id: turn.id, status: "inProgress", items: [], error: null } });
      void runTurn(turn, text);
      return;
    }
    case "turn/steer": {
      if (!active || params.expectedTurnId !== active.id) {
        refuse("expectedTurnId does not match the active turn");
        return;
      }
      const text = (params.input ?? []).map((i) => i.text ?? "").join("");
      active.steers.push(text);
      log({ event: "steer", text });
      reply({ turnId: active.id });
      return;
    }
    case "turn/interrupt": {
      log({ event: "interrupt", params });
      if (active && params.turnId === active.id) {
        active.interrupted = true;
        if (active.wake) active.wake();
      }
      reply({});
      return;
    }
    default:
      log({ event: "unknown_request", method: message.method });
      emit({
        id: message.id,
        error: { code: -32601, message: `method not found: ${message.method}` },
      });
  }
};

const connection = (socket) => {
  peer = socket;
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        at = 10;
      }
      const maskAt = at;
      if (masked) at += 4;
      if (buffer.length < at + length) return;
      const payload = Buffer.from(buffer.subarray(at, at + length));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= buffer[maskAt + (i % 4)];
      buffer = buffer.subarray(at + length);
      if (opcode === 1) {
        let message;
        try {
          message = JSON.parse(payload.toString("utf8"));
        } catch {
          log({ event: "bad_input" });
          continue;
        }
        void handle(message);
      } else if (opcode === 8) {
        sendFrame(socket, 8, Buffer.alloc(0));
        socket.end();
        log({ event: "closed" });
      } else if (opcode === 9) sendFrame(socket, 10, payload);
    }
  });
  socket.on("error", () => {});
};

const http = createServer((request, response) => {
  response.writeHead(request.url === "/readyz" ? 200 : 400);
  response.end();
});
http.on("upgrade", (request, socket) => {
  const header = request.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (createHash("sha256").update(token).digest("hex") !== hash) {
    log({ event: "refused", hadToken: token !== "" });
    socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    return;
  }
  const accept = createHash("sha1")
    .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  log({ event: "connected" });
  connection(socket);
});
http.listen(0, "127.0.0.1", () => {
  const { port } = http.address();
  process.stderr.write(
    `\x1b[1mcodex app-server (WebSockets)\x1b[0m\n  listening on: ws://127.0.0.1:${port}\n  readyz: http://127.0.0.1:${port}/readyz\n`,
  );
});
const finish = () => {
  log({ event: "end" });
  if (server?.child) server.child.kill();
  process.exit(0);
};
process.on("SIGTERM", finish);
process.on("SIGINT", finish);
