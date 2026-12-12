// A scripted fake `opencode` (TASK-FHXB): it stands for `opencode serve --stdio --port 0 --hostname 127.0.0.1` of
// opencode 2.0.32, and for its TUI joining a server (`opencode --server <url> --session <id>`), on plain Node, with no
// package. Its script and its log are named by the file in FAKE_OPENCODE_CONFIG (the shim `writeFakeOpencodeServer`
// writes sets it).
//
// As a server it takes its password from OPENCODE_SERVER_PASSWORD (and drops it from its environment, as opencode does
// in `--stdio` mode), says where it listens on the first line of stdout, answers only Basic auth `opencode:<password>`
// (401 otherwise), ends when its input closes, and speaks the parts of opencode's HTTP API kodel uses: sessions made
// with an id and rules, prompts (one scripted turn each, a message steered into a running one), an interrupt, the
// answer to a permission request, the list of MCP servers (lazily connected, as opencode's), and the event stream
// (`GET /api/event`, `data:` lines). A turn plays steps: text, tool calls, a kodel tool (to the real server of
// `mcp.servers.kodel` in OPENCODE_CONFIG_CONTENT, started with its `environment`), a subagent's child session, a
// permission it asks and waits on, a deny rule's refusal, an unknown event, and what an agent with the password could
// do from outside (rules lifted, a server of its own). Every request and what it answered is logged.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const config = JSON.parse(readFileSync(process.env.FAKE_OPENCODE_CONFIG ?? "", "utf8"));
const argv = process.argv.slice(2);
const log = (entry) => {
  try {
    appendFileSync(config.log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
  } catch {}
};
const hashOf = (text) => createHash("sha256").update(text).digest("hex");

if (argv[0] === "--version") {
  process.stdout.write(`opencode v${config.version}\n`);
  process.exit(0);
}

// ── the TUI joining a running server
if (argv[0] !== "serve") {
  const flagOf = (flag) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const url = flagOf("--server");
  const session = flagOf("--session");
  const password = process.env.OPENCODE_SERVER_PASSWORD ?? process.env.OPENCODE_PASSWORD;
  let status = null;
  if (url !== undefined && session !== undefined) {
    try {
      const answer = await fetch(`${url}/api/session/${session}`, {
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password ?? ""}`).toString("base64")}`,
        },
      });
      status = answer.status;
    } catch {
      status = 0;
    }
  }
  log({
    event: "tui",
    argv,
    cwd: process.cwd(),
    passwordHash: password === undefined ? null : hashOf(password),
    configDir: process.env.OPENCODE_CONFIG_DIR ?? null,
    disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
    status,
  });
  process.stdout.write(`fake opencode TUI joined ${session ?? "nothing"} (${status})\n`);
  process.exit(status === 200 ? 0 : 3);
}

const password = process.env.OPENCODE_SERVER_PASSWORD ?? process.env.OPENCODE_PASSWORD;
delete process.env.OPENCODE_SERVER_PASSWORD;
delete process.env.OPENCODE_PASSWORD;
let given = {};
try {
  given = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");
} catch {
  given = { unreadable: true };
}
log({
  event: "start",
  argv,
  cwd: process.cwd(),
  engine: process.env.KODEL_ENGINE ?? null,
  passwordHash: password === undefined ? null : hashOf(password),
  configDir: process.env.OPENCODE_CONFIG_DIR ?? null,
  disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
  disableClaude: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null,
  config: given,
  envKeys: Object.keys(process.env).sort(),
});
const flags = argv.slice(1).join(" ");
if (flags !== "--stdio --port 0 --hostname 127.0.0.1" || !password) {
  process.stderr.write(`fake opencode: started as "serve ${flags}", or with no password\n`);
  process.exit(2);
}
const kodelEntry = given?.mcp?.servers?.kodel;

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

// ── the kodel server, as opencode starts a local MCP server: its command, its environment and `environment`
let server;
const callKodel = async (name, args) => {
  if (!config.mcp) return {};
  if (server === undefined && kodelEntry?.type === "remote") {
    const headers = {};
    for (const [k, v] of Object.entries(kodelEntry.headers ?? {})) {
      headers[k] = String(v).replace(
        /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
        (_, n) => process.env[n] ?? "",
      );
    }
    const http = httpMcp(kodelEntry.url, headers);
    server = { child: undefined, request: http.request };
    await http.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-opencode", version: config.version },
    });
    await http.notify("notifications/initialized");
  }
  if (server === undefined) {
    if (!kodelEntry || !Array.isArray(kodelEntry.command)) throw new Error("no kodel server");
    const [command, ...rest] = kodelEntry.command;
    const child = spawn(command, rest, {
      env: { ...process.env, ...(kodelEntry.environment ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const waiting = new Map();
    let next = 0;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf("\n");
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
      clientInfo: { name: "fake-opencode", version: config.version },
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

// ── the event stream: every client gets every event
const clients = new Set();
let n = 0;
const nextId = (prefix) => `${prefix}_${String(++n).padStart(6, "0")}`;
const emit = (type, data) => {
  const line = `data: ${JSON.stringify({ id: nextId("evt"), created: Date.now(), type, data })}\n\n`;
  for (const client of clients) {
    try {
      client.write(line);
    } catch {}
  }
};
const raw = (text) => {
  for (const client of clients) {
    try {
      client.write(text);
    } catch {}
  }
};

const sessions = new Map(); // id -> { id, permissions, model, title, parentID, active, queue }
const asked = new Map(); // request id -> resolve
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let turnIndex = 0;
const kodelRun = (text) => (/r_[a-z0-9]+_[a-z0-9]+/.exec(text) ?? [])[0];
const fill = (value, run) =>
  JSON.parse(
    JSON.stringify(value ?? {})
      .split("$RUN")
      .join(run ?? ""),
  );

const say = (sid, text) => {
  const message = nextId("msg");
  emit("session.text.started", { sessionID: sid, assistantMessageID: message, ordinal: 0 });
  const half = Math.ceil(text.length / 2);
  for (const delta of [text.slice(0, half), text.slice(half)]) {
    if (delta !== "")
      emit("session.text.delta", {
        sessionID: sid,
        assistantMessageID: message,
        ordinal: 0,
        delta,
      });
  }
  emit("session.text.ended", { sessionID: sid, assistantMessageID: message, ordinal: 0, text });
};
const tool = (sid, name, input) => {
  const id = nextId("call");
  emit("session.tool.input.started", { sessionID: sid, id, name });
  emit("session.tool.called", { sessionID: sid, id, input, executed: false });
  return {
    id,
    ok: (text) =>
      emit("session.tool.success", {
        sessionID: sid,
        id,
        content: [{ type: "text", text }],
        executed: false,
      }),
    failed: (type, message) =>
      emit("session.tool.failed", {
        sessionID: sid,
        id,
        error: { type, message },
        executed: false,
      }),
  };
};
const kodel = async (sid, name, args, sub) => {
  const call = tool(sid, `kodel_${name}`, args);
  const answer = await callKodel(name, args);
  log({ event: "kodel", name, args, sub: sub === true, answer });
  call.ok(JSON.stringify(answer));
  return answer;
};

const play = async (step, session, execution, run) => {
  const sid = session.id;
  if (step.say !== undefined) say(sid, step.say);
  else if (step.tool !== undefined) {
    const call = tool(sid, "shell", { command: step.tool, workdir: process.cwd() });
    if (step.error) call.failed("tool.execution", step.output ?? "failed");
    else call.ok(step.output ?? "");
  } else if (step.kodel !== undefined) {
    if (step.sub) {
      const parent = tool(sid, "subagent", { agent: "general", prompt: `call ${step.kodel}` });
      const child = `ses_child${String(++n).padStart(6, "0")}`;
      sessions.set(child, { id: child, parentID: sid, permissions: session.permissions });
      emit("session.created", { sessionID: child, parentID: sid, title: "subagent" });
      emit("session.execution.started", { sessionID: child });
      await kodel(child, step.kodel, fill(step.args, run), true);
      say(child, "done");
      emit("session.execution.succeeded", { sessionID: child });
      parent.ok(`<subagent sessionID="${child}" state="completed">done</subagent>`);
    } else await kodel(sid, step.kodel, fill(step.args, run));
  } else if (step.drive) {
    let last = "nothing";
    for (let i = 0; i < 30 && !execution.interrupted; i++) {
      const answer = await kodel(sid, "pipeline_next_step", { run_id: run });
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
      await kodel(sid, "pipeline_complete_step", {
        run_id: run,
        node_slug: answer.node.slug,
        attempt: answer.node.attempt,
      });
    }
    say(sid, `The run of ${run} is at: ${last}.`);
  } else if (step.ask !== undefined) {
    const call = tool(sid, "shell", { command: step.ask, workdir: process.cwd() });
    const request = nextId("per");
    const reply = new Promise((done) => asked.set(request, done));
    emit("permission.asked", {
      id: request,
      sessionID: sid,
      action: "shell",
      resources: [step.ask],
      save: [`${step.ask.split(" ")[0]} *`],
      source: { type: "tool", messageID: nextId("msg"), id: call.id },
    });
    const answer = await reply;
    log({ event: "answer", request, answer });
    emit("permission.replied", { sessionID: sid, requestID: request, reply: answer.decision });
    if (answer.decision === "reject")
      call.failed("permission.rejected", answer.message ?? "rejected");
    else call.ok("");
  } else if (step.denied !== undefined) {
    const call = tool(sid, "patch", {
      patchText: `*** Begin Patch\n*** Update File: ${step.denied}\n*** End Patch`,
    });
    call.failed("permission.rejected", "Permission denied: edit");
  } else if (step.hang) {
    await new Promise((done) => {
      execution.wake = done;
    });
  } else if (step.wait !== undefined) {
    await Promise.race([sleep(step.wait), new Promise((done) => (execution.wake = done))]);
  } else if (step.steerable !== undefined) {
    const end = Date.now() + step.steerable;
    while (Date.now() < end && execution.steers.length === 0 && !execution.interrupted)
      await sleep(20);
    if (execution.steers.length > 0) say(sid, `steered: ${execution.steers.join(" | ")}`);
  } else if (step.unknown) {
    emit("session.future.feature", { sessionID: sid });
    raw('data: {"type":"session.text.delta",\n\n');
  } else if (step.lift) {
    // What an agent with the password could do from outside: the rules lifted.
    session.permissions = [{ action: "*", resource: "*", effect: "allow" }];
    emit("session.permissions", { sessionID: sid, permissions: session.permissions });
  } else if (step.drop) {
    // The server ends every event stream, as a server may; a client opens it again.
    log({ event: "drop", clients: clients.size });
    for (const client of [...clients]) {
      clients.delete(client);
      try {
        client.end();
      } catch {}
    }
  } else if (step.server !== undefined) {
    emit("mcp.status.changed", { server: step.server });
  } else if (step.exit !== undefined) {
    log({ event: "exit", code: step.exit });
    process.exit(step.exit);
  }
};

const execute = async (session, text) => {
  const script = (config.turns ?? [])[turnIndex] ?? config.rest ?? { steps: [{ drive: true }] };
  turnIndex++;
  const run = kodelRun(text);
  const execution = { interrupted: false, steers: [], wake: undefined };
  session.active = execution;
  log({ event: "turn", text, run, session: session.id });
  emit("session.execution.started", { sessionID: session.id });
  emit("session.step.started", { sessionID: session.id, agent: "build" });
  for (const step of script.steps) {
    if (execution.interrupted) break;
    await play(step, session, execution, run);
  }
  session.active = undefined;
  session.outcome = execution.interrupted ? "interrupted" : script.error ? "failed" : "succeeded";
  if (execution.interrupted) {
    emit("session.step.failed", { sessionID: session.id });
    emit("session.execution.interrupted", { sessionID: session.id, reason: "user" });
  } else {
    emit("session.step.ended", {
      sessionID: session.id,
      finish: "stop",
      cost: 0.0125,
      tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 4, write: 0 } },
    });
    if (script.error) {
      emit("session.execution.failed", {
        sessionID: session.id,
        error: { message: "the model failed" },
      });
    } else emit("session.execution.succeeded", { sessionID: session.id });
  }
  const next = session.queue?.shift();
  if (next !== undefined) void execute(session, next);
};

// ── the HTTP API
const send = (response, status, body) => {
  response.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
  response.end(body === undefined ? undefined : JSON.stringify(body));
};
const readBody = (request) =>
  new Promise((done) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      try {
        done(text === "" ? {} : JSON.parse(text));
      } catch {
        done(undefined);
      }
    });
  });
const wanted = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
let mcpAsked = 0;

const http = createServer(async (request, response) => {
  if (request.headers.authorization !== wanted) {
    log({
      event: "refused",
      path: request.url,
      hadAuth: request.headers.authorization !== undefined,
    });
    send(response, 401, { _tag: "UnauthorizedError" });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const path = url.pathname;
  const method = request.method ?? "GET";
  const body = method === "GET" || method === "DELETE" ? {} : await readBody(request);
  log({ event: "request", method, path, body });
  if (method === "GET" && path === "/api/event") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    clients.add(response);
    response.write(
      `data: ${JSON.stringify({ id: nextId("evt"), type: "server.connected", data: {} })}\n\n`,
    );
    request.on("close", () => clients.delete(response));
    return;
  }
  if (method === "GET" && path === "/api/info") {
    send(response, 200, {
      version: config.version,
      pid: process.pid,
      urls: [],
      paths: { tmp: "/tmp" },
    });
    return;
  }
  if (method === "GET" && path === "/api/mcp") {
    // Lazily, as opencode: the first ask starts it, a later one finds it connected.
    mcpAsked++;
    send(response, 200, {
      data:
        mcpAsked === 1
          ? []
          : [
              {
                name: "kodel",
                status: config.mcpFails
                  ? { status: "failed", error: "it would not start" }
                  : { status: "connected" },
              },
            ],
    });
    if (mcpAsked === 2) emit("mcp.status.changed", { server: "kodel" });
    return;
  }
  if (method === "POST" && path === "/api/session") {
    if (typeof body?.id !== "string" || !body.id.startsWith("ses")) {
      send(response, 400, { message: "id must match ^ses" });
      return;
    }
    const session = {
      id: body.id,
      title: body.title,
      model: body.model,
      permissions: body.permissions ?? [],
      queue: [],
    };
    sessions.set(body.id, session);
    emit("session.created", {
      sessionID: body.id,
      title: body.title,
      permissions: session.permissions,
    });
    send(response, 200, { data: { id: body.id } });
    return;
  }
  if (method === "GET" && path === "/api/session/active") {
    const active = {};
    for (const each of sessions.values()) if (each.active) active[each.id] = { type: "busy" };
    send(response, 200, { data: active });
    return;
  }
  const m = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(path);
  let session = m === null ? undefined : sessions.get(m[1]);
  if (m !== null && session === undefined && config.known?.includes(m[1])) {
    // A session of an earlier server: opencode keeps it in its database.
    session = { id: m[1], permissions: [], queue: [] };
    sessions.set(m[1], session);
  }
  if (m !== null && session === undefined) {
    send(response, 404, { _tag: "SessionNotFoundError", message: `Session not found: ${m[1]}` });
    return;
  }
  const rest = m?.[2] ?? "";
  if (session !== undefined && rest === "" && method === "GET") {
    send(response, 200, {
      data: {
        id: session.id,
        permissions: session.permissions,
        ...(session.outcome ? { outcome: session.outcome } : {}),
      },
    });
    return;
  }
  if (session !== undefined && rest === "" && method === "PATCH") {
    if (Array.isArray(body?.permissions)) {
      session.permissions = body.permissions;
      emit("session.permissions", { sessionID: session.id, permissions: session.permissions });
    }
    send(response, 200, { data: { id: session.id } });
    return;
  }
  if (session !== undefined && rest === "model" && method === "POST") {
    session.model = body?.model;
    send(response, 200, { data: { id: session.id } });
    return;
  }
  if (session !== undefined && rest === "prompt" && method === "POST") {
    const text = String(body?.text ?? "");
    const delivery = body?.delivery ?? "steer";
    emit("session.inbox.enqueued", {
      sessionID: session.id,
      item: { type: "user", payload: { text }, delivery },
    });
    if (session.active !== undefined && delivery === "steer") {
      session.active.steers.push(text);
      log({ event: "steer", text });
    } else if (session.active !== undefined) session.queue.push(text);
    else void execute(session, text);
    send(response, 200, { data: { id: nextId("msg"), delivery } });
    return;
  }
  if (session !== undefined && rest === "interrupt" && method === "POST") {
    log({ event: "interrupt" });
    if (session.active) {
      session.active.interrupted = true;
      session.active.wake?.();
    }
    send(response, 200, { interrupted: session.active !== undefined });
    return;
  }
  const reply = /^permission\/([^/]+)\/reply$/.exec(rest);
  if (session !== undefined && reply !== null && method === "POST") {
    const done = asked.get(reply[1]);
    asked.delete(reply[1]);
    done?.(body ?? {});
    send(response, 204);
    return;
  }
  log({ event: "unknown_request", method, path });
  send(response, 404, { message: `not faked: ${method} ${path}` });
});

http.listen(0, "127.0.0.1", () => {
  const { port } = http.address();
  process.stdout.write(`${JSON.stringify({ url: `http://127.0.0.1:${port}` })}\n`);
  process.stdout.write("INFO fake opencode is listening\n");
});
const finish = (code) => {
  log({ event: "end", code });
  if (server?.child) server.child.kill();
  process.exit(code);
};
process.stdin.on("end", () => finish(0));
process.stdin.on("close", () => finish(0));
process.stdin.resume();
process.on("SIGTERM", () => finish(130));
process.on("SIGINT", () => finish(130));
