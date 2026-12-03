/**
 * The handler on `node:http`, and what a function from a request to a response cannot do: the event
 * streams and the MCP endpoints. The runs of every project are read once every `pollMs` for all the
 * pages that listen, and a page is told a project's list only when it changed.
 *
 * A stop and a rebuilt project drain the same way: nothing new is taken, what is being answered gets
 * its answer for at most `drainMs`, then it is cut with an error; the streams end.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { redactText } from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../manager-service";
import { clientAddress } from "./address";
import { type AgentStream, parseCursor } from "./agent";
import {
  API_VERSION,
  type Handler,
  MAX_BODY,
  projectViews,
  redactAll,
  type WebRequest,
} from "./handler";
import { createMcpEndpoint, createMcpGate, type McpEndpoint } from "./mcp-http";
import type { NodeWebProject, NodeWebSource } from "./node-web";
import { isMcpRoute, matchRoute, STREAM_ROUTES } from "./scope";
import type { TokenStore } from "./tokens";

export interface WebServerMcp {
  tokens: TokenStore;
  /** Whether a browser page at `origin` may call; a client that sends no Origin is not a page. */
  originAllowed(origin: string, host: string | undefined): boolean;
  audit(line: string, project: string): void;
  /** Sessions per project (32). */
  maxSessions?: number;
  sweepMs?: number;
}

export interface WebServerOptions {
  handler: Handler;
  source: NodeWebSource;
  /** How often the runs are read for the event stream. */
  pollMs?: number;
  /** A comment line to keep proxies from closing a quiet stream. */
  keepAliveMs?: number;
  /** `--mcp`: an endpoint per project; without it those paths are not found. */
  mcp?: WebServerMcp;
}

export interface WebServer {
  server: Server;
  /** A project was rebuilt or removed: its MCP sessions end once their calls are answered, its streams close. */
  retireProject(id: string, drainMs: number): Promise<void>;
  /** Tells the pages that listen that a project's state changed (`event: node`). */
  projectChanged(id: string): void;
  /** Takes nothing new, answers what it is answering for at most `drainMs`, ends every stream and session. */
  close(drainMs?: number): Promise<void>;
}

function headersOf(req: IncomingMessage): WebRequest["headers"] {
  const out: WebRequest["headers"] = {};
  for (const [key, value] of Object.entries(req.headers)) {
    out[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () =>
      resolve(chunks.length === 0 ? undefined : Buffer.concat(chunks).toString("utf8")),
    );
    req.on("error", reject);
  });
}

const STREAM_HEADERS = {
  ...API_VERSION,
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

const refuse = (res: ServerResponse, status: number, code: string, message: string) =>
  res
    .writeHead(status, {
      ...API_VERSION,
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify({ ok: false, code, message }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function startWebServer(options: WebServerOptions): WebServer {
  const { handler, source } = options;
  const pollMs = options.pollMs ?? 2_000;
  const keepAliveMs = options.keepAliveMs ?? 25_000;
  /** Each open stream of the node's events, with the headers that opened it: the device is checked again at every tick. */
  const streams = new Map<ServerResponse, WebRequest["headers"]>();
  /** Each open stream of a run's agent, with the headers that opened it and its project. */
  const agentStreams = new Map<
    ServerResponse,
    { headers: WebRequest["headers"]; stream: AgentStream; project: string }
  >();
  /** The last list of runs each project's pages were sent, as sent. */
  const last = new Map<string, string>();
  let lastNode: string | undefined;
  /** The last list of manager conversations the pages were sent, compared by what changes it for them (last word to 5 s). */
  let lastManagersKey: string | undefined;
  let lastManagers: string | undefined;
  let polling = false;
  /** The calls being answered: a stop waits for them. */
  const inflight = new Set<ServerResponse>();
  let closing = false;
  /** One MCP endpoint per project, made at its first call, with the server maker it was made from. */
  const endpoints = new Map<
    string,
    { mcp: NonNullable<NodeWebProject["mcp"]>; endpoint: McpEndpoint }
  >();
  const mcpGate = options.mcp ? createMcpGate(options.mcp) : undefined;

  const send = (res: ServerResponse, event: string, text: string) =>
    res.write(`event: ${event}\ndata: ${text}\n\n`);
  const broadcast = (event: string, text: string) => {
    for (const res of streams.keys()) send(res, event, text);
  };
  const nodeText = () => JSON.stringify({ projects: projectViews(source) });

  const poll = async () => {
    if (polling || streams.size === 0) return;
    polling = true;
    try {
      // A device revoked, or signed out, while its page listens is cut off at the next tick.
      for (const [res, headers] of [...streams]) {
        const still = await handler.authenticate(headers).catch(() => undefined);
        if (!still) {
          streams.delete(res);
          res.end();
        }
      }
      if (streams.size === 0) return;
      const node = nodeText();
      if (node !== lastNode) {
        lastNode = node;
        broadcast("node", node);
      }
      const listed = new Set<string>();
      for (const view of source.projects()) {
        const project = source.project(view.id);
        if (!project) continue;
        listed.add(view.id);
        try {
          const loaded = await project.api.sessions();
          const text = JSON.stringify(
            redactAll(
              { project: view.id, sessions: loaded.sessions, proposals: loaded.proposals },
              project.redact,
            ),
          );
          if (text !== last.get(view.id)) {
            last.set(view.id, text);
            broadcast("runs", text);
          }
        } catch {
          // A failed read is tried again at the next tick; the pages keep what they have.
        }
      }
      for (const id of [...last.keys()]) if (!listed.has(id)) last.delete(id);
      await pollManagers();
    } catch {
      // The same: the next tick tries again.
    } finally {
      polling = false;
    }
  };
  /** `event: managers` when the list of conversations changed: state, title or the last word (to 5 s), once. */
  const pollManagers = async () => {
    const service = source.managers?.();
    if (service === undefined) return;
    try {
      const managers = redactAll(await service.list(), redactText);
      const key = JSON.stringify(
        managers.map((m) => ({ ...m, last_at: Math.floor(m.last_at / 5_000) })),
      );
      if (key === lastManagersKey) return;
      lastManagersKey = key;
      lastManagers = JSON.stringify({ managers });
      broadcast("managers", lastManagers);
    } catch {
      // tried again at the next tick
    }
  };
  const timer = setInterval(() => void poll(), pollMs);
  const endAgent = (res: ServerResponse) => {
    const open = agentStreams.get(res);
    if (open === undefined) return;
    agentStreams.delete(res);
    open.stream.close();
    res.end();
  };
  const ping = setInterval(() => {
    for (const res of streams.keys()) res.write(": ping\n\n");
    for (const [res, open] of [...agentStreams]) {
      // A device revoked while its page reads the agent is cut off here, as on the node's stream.
      void handler
        .authenticate(open.headers)
        .catch(() => undefined)
        .then((still) => (still ? res.write(": ping\n\n") : endAgent(res)));
    }
  }, keepAliveMs);
  timer.unref?.();
  ping.unref?.();

  const requestOf = (req: IncomingMessage, url: URL): WebRequest => ({
    method: req.method ?? "GET",
    path: url.pathname,
    query: url.searchParams,
    headers: headersOf(req),
    ip: clientAddress(req),
  });

  const events = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const passed = await handler.gate(requestOf(req, url));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    streams.set(res, headersOf(req));
    req.on("close", () => streams.delete(res));
    lastNode ??= nodeText();
    send(res, "node", lastNode);
    for (const text of last.values()) send(res, "runs", text);
    if (lastManagers !== undefined) send(res, "managers", lastManagers);
    if (source.projects().some((p) => !last.has(p.id)) || lastManagers === undefined) void poll();
  };

  /**
   * The stream of a run's agent (`worker: sdk`): its latest session from the cursor on (`Last-Event-ID`, else
   * `from=<session>:<seq>`), every event with `id: <session>:<seq>`; the engine's native channel only with
   * `native=1`. A paired device only: a token of the MCP endpoint is no device.
   */
  const agentEvents = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const passed = await handler.gate(requestOf(req, url));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    const { project, params } = passed;
    if (!project) {
      refuse(res, 404, "unknown_project", "No project is served under this id.");
      return;
    }
    const runId = params.run ?? "";
    const headers = headersOf(req);
    const query = url.searchParams;
    const native = query.get("native") === "1";
    const from = parseCursor(headers["last-event-id"]) ?? parseCursor(query.get("from"));
    const { api, redact } = project;
    const stream = api.agentEvents
      ? await api.agentEvents(runId, { ...(from === undefined ? {} : { from }), native })
      : undefined;
    if (stream === undefined) {
      refuse(res, 404, "no_agent", "This run has no agent driven over its engine's protocol.");
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    res.write(`event: agent\ndata: ${JSON.stringify(redactAll(stream.agent, redact))}\n\n`);
    agentStreams.set(res, { headers, stream, project: project.id });
    req.on("close", () => endAgent(res));
    const session = stream.agent.id;
    stream.onEvent((event) => {
      if (event.type === "native" && !native) return;
      res.write(
        `id: ${session}:${event.seq}\ndata: ${JSON.stringify(redactAll(event, redact))}\n\n`,
      );
    });
    stream.onEnd(() => {
      if (!agentStreams.has(res)) return;
      res.write("event: end\ndata: {}\n\n");
      endAgent(res);
    });
  };

  /** The stream of a conversation with a manager: every session of its chain in order, `id: <session>:<seq>`. */
  const managerEvents = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const passed = await handler.gate(requestOf(req, url));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    const service = source.managers?.();
    const headers = headersOf(req);
    const from = parseCursor(headers["last-event-id"]) ?? parseCursor(url.searchParams.get("from"));
    let stream: Awaited<ReturnType<ManagerService["events"]>> | undefined;
    try {
      stream = await service?.events(passed.params.manager ?? "", from);
    } catch {
      stream = undefined;
    }
    if (stream === undefined) {
      refuse(res, 404, "not_found", "There is no such conversation.");
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    res.write(`event: agent\ndata: ${JSON.stringify(redactAll(stream.manager, redactText))}\n\n`);
    const open = stream;
    const close = () => {
      open.close();
      res.end();
    };
    req.on("close", () => open.close());
    stream.onEvent((event, session) => {
      res.write(
        `id: ${session}:${event.seq}\ndata: ${JSON.stringify(redactAll(event, redactText))}\n\n`,
      );
    });
    stream.onEnd(() => {
      res.write("event: end\ndata: {}\n\n");
      close();
    });
  };

  const endpointOf = (id: string, mcp: NonNullable<NodeWebProject["mcp"]>): McpEndpoint => {
    const kept = endpoints.get(id);
    if (kept && kept.mcp === mcp) return kept.endpoint;
    // The project was rebuilt without a word to this server: the old endpoint drains on its own.
    if (kept) void kept.endpoint.retire(10_000);
    const settings = options.mcp;
    if (!settings) throw new Error("MCP is off");
    const endpoint = createMcpEndpoint({
      tokens: settings.tokens,
      serverFor: mcp,
      originAllowed: settings.originAllowed,
      audit: (line) => settings.audit(line, id),
      ...(settings.maxSessions === undefined ? {} : { maxSessions: settings.maxSessions }),
      ...(settings.sweepMs === undefined ? {} : { sweepMs: settings.sweepMs }),
    });
    endpoints.set(id, { mcp, endpoint });
    return endpoint;
  };

  /** The token first, then the project: an address without a token learns nothing of the projects. */
  const mcpCall = async (
    req: IncomingMessage,
    res: ServerResponse,
    params: Record<string, string>,
  ) => {
    if (!mcpGate) {
      refuse(res, 404, "not_found", "No such thing.");
      return;
    }
    const token = await mcpGate.check(req, res);
    if (!token) return;
    let id = params.id;
    if (id === undefined) {
      const all = source.projects();
      if (all.length !== 1) {
        refuse(
          res,
          404,
          "not_one_project",
          all.length === 0
            ? "No project is registered with this node: kodel project add, in a project."
            : "More than one project is served here: connect to /v1/projects/<id>/mcp.",
        );
        return;
      }
      id = all[0]?.id ?? "";
    }
    const project = source.project(id);
    if (!project?.mcp) {
      refuse(res, 404, "unknown_project", "No project is served under this id.");
      return;
    }
    await endpointOf(id, project.mcp).handle(req, res, token);
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (closing) {
        refuse(res, 503, "stopping", "The node is stopping.");
        return;
      }
      const url = new URL(req.url ?? "/", "http://local");
      const match = matchRoute(req.method ?? "GET", url.pathname);
      if (match.found && isMcpRoute(match.key)) {
        await mcpCall(req, res, match.params);
        return;
      }
      if (match.found && match.key === "GET /v1/events") {
        await events(req, res, url);
        return;
      }
      if (match.found && match.key === "GET /v1/managers/{manager}/events") {
        await managerEvents(req, res, url);
        return;
      }
      if (match.found && STREAM_ROUTES.has(match.key)) {
        await agentEvents(req, res, url);
        return;
      }
      inflight.add(res);
      res.once("close", () => inflight.delete(res));
      let body: string | undefined;
      try {
        body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
      } catch {
        if (!res.headersSent) res.writeHead(413).end();
        return;
      }
      const answer = await handler.handle({
        ...requestOf(req, url),
        ...(body === undefined ? {} : { body }),
      });
      // A call a stop already cut has had its answer.
      if (res.writableEnded) return;
      res.writeHead(answer.status, answer.headers);
      res.end(req.method === "HEAD" ? undefined : answer.body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  // Every open socket, so a stop can end the ones `closeAllConnections` leaves (under Bun, a stream whose
  // client went away keeps its socket, and `server.close` never calls back).
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;

  const retireProject = async (id: string, drainMs: number) => {
    handler.forget(id);
    last.delete(id);
    for (const [res, open] of [...agentStreams]) if (open.project === id) endAgent(res);
    const kept = endpoints.get(id);
    endpoints.delete(id);
    await kept?.endpoint.retire(drainMs);
  };

  return {
    server,
    retireProject,
    projectChanged(id) {
      last.delete(id);
      lastNode = nodeText();
      broadcast("node", lastNode);
      void poll();
    },
    async close(drainMs = 5_000) {
      closing = true;
      clearInterval(timer);
      clearInterval(ping);
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const res of streams.keys()) res.end();
      streams.clear();
      for (const res of [...agentStreams.keys()]) endAgent(res);
      const until = Date.now() + drainMs;
      const drained = (async () => {
        while (inflight.size > 0 && Date.now() < until) await sleep(10);
      })();
      const sessions = [...endpoints.values()].map((e) => e.endpoint.retire(drainMs));
      endpoints.clear();
      await Promise.all([drained, ...sessions]);
      for (const res of [...inflight]) {
        if (res.headersSent) {
          res.end();
          continue;
        }
        res
          .writeHead(503, {
            ...API_VERSION,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            connection: "close",
          })
          .end(
            JSON.stringify({
              ok: false,
              code: "stopping",
              message: "The node stopped before this call was answered.",
            }),
          );
      }
      server.closeIdleConnections?.();
      await sleep(20);
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      // The port is let go of already; a close that never calls back does not hold the stop.
      await Promise.race([closed, sleep(1_000)]);
    },
  };
}
