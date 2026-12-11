/**
 * The handler on `node:http`, and what a function from a request to a response cannot do: the event
 * streams and the MCP endpoints. The runs of every project are read once every `pollMs` for all the
 * pages that listen, and a page is told a project's list only when it changed.
 *
 * A stop and a rebuilt project drain the same way: nothing new is taken, what is being answered gets
 * its answer for at most `drainMs`, then it is cut with an error; the streams end.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from "node:http";
import type { Socket } from "node:net";
import { redactText } from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../manager-service";
import { clientAddress } from "./address";
import { type AgentStream, parseCursor } from "./agent";
import { type ForwardProxy, forwardIdOfHost } from "./forwards";
import {
  API_VERSION,
  type Handler,
  MAX_BODY,
  projectViews,
  redactAll,
  type ServedProject,
  type WebRequest,
} from "./handler";
import { createMcpEndpoint, createMcpGate, type McpEndpoint } from "./mcp-http";
import type { NodeWebProject, NodeWebSource } from "./node-web";
import { isMcpRoute, matchRoute, STREAM_ROUTES, TUNNEL_ROUTES, UPGRADE_ROUTES } from "./scope";
import type { TokenStore } from "./tokens";
import { acceptWebSocket, refuseUpgrade, type WsConnection, websocketKey } from "./websocket";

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
  /** The proxy of the ports of workspaces (`ws-<id>.localhost`); without it such a host is not found. */
  forwards?: ForwardProxy;
  /**
   * Whether the node's routes answer a request with this Host; a host they do not is told 421. Left out where the node
   * cannot know its names (it listens on an outside address with no `--url`).
   */
  hostAllowed?: (host: string | undefined) => boolean;
}

export interface WebServer {
  server: Server;
  /**
   * The server of the node's unix socket: the same answers, with every request marked `local` (`handler.ts`). It
   * listens only where the caller makes it (`bindNodeSocket`); closed with the main one.
   */
  localServer: Server;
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
  /** Each open stream of the node's events, with the headers that opened it and whether it came by the socket: the device is checked again at every tick. */
  const streams = new Map<ServerResponse, { headers: WebRequest["headers"]; local: boolean }>();
  /** Each open stream of a run's agent or of its feed, with the headers that opened it, its door and its project. */
  const agentStreams = new Map<
    ServerResponse,
    { headers: WebRequest["headers"]; local: boolean; stream: { close(): void }; project: string }
  >();
  /** The last list of runs each project's pages were sent, as sent. */
  const last = new Map<string, string>();
  /**
   * The sessions started by hand, by project: what was last sent, and the text of what changed last. A change is the
   * list or the state of a session; its output and the time of its last message are not (they would be a change every
   * moment), so `last_at` is left out of what is compared and a page reads the stream for the rest.
   */
  const lastWorkers = new Map<string, { key: string; text: string }>();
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
      for (const [res, open] of [...streams]) {
        const still = await handler.authenticate(open.headers, open.local).catch(() => undefined);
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
        const workers = project.api.workers;
        if (workers === undefined) continue;
        try {
          const found = await workers.list();
          const key = JSON.stringify(found.map(({ last_at: _at, ...rest }) => rest));
          if (key !== lastWorkers.get(view.id)?.key) {
            const text = JSON.stringify(
              redactAll({ project: view.id, workers: found }, project.redact),
            );
            lastWorkers.set(view.id, { key, text });
            broadcast("workers", text);
          }
        } catch {
          // The same: the next tick reads the sessions again.
        }
      }
      for (const id of [...last.keys()]) if (!listed.has(id)) last.delete(id);
      await pollManagers();
      for (const id of [...lastWorkers.keys()]) if (!listed.has(id)) lastWorkers.delete(id);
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
        .authenticate(open.headers, open.local)
        .catch(() => undefined)
        .then((still) => (still ? res.write(": ping\n\n") : endAgent(res)));
    }
  }, keepAliveMs);
  timer.unref?.();
  ping.unref?.();

  // On the socket there is no peer address and no header that means anything: the request is `local` because of
  // the server it came in at, and nothing a client sends can make a TCP request local. A TCP request carries its raw
  // peer besides the forwarded address: the rule of a local call (`handler.ts`) believes no forwarded one.
  const requestOf = (req: IncomingMessage, url: URL, local: boolean): WebRequest => ({
    method: req.method ?? "GET",
    path: url.pathname,
    query: url.searchParams,
    headers: headersOf(req),
    ip: local ? "" : clientAddress(req),
    ...(local ? { local: true as const } : { peer: req.socket.remoteAddress ?? "" }),
  });

  const events = async (req: IncomingMessage, res: ServerResponse, url: URL, local: boolean) => {
    const passed = await handler.gate(requestOf(req, url, local));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    streams.set(res, { headers: headersOf(req), local });
    req.on("close", () => streams.delete(res));
    lastNode ??= nodeText();
    send(res, "node", lastNode);
    for (const text of last.values()) send(res, "runs", text);
    if (lastManagers !== undefined) send(res, "managers", lastManagers);
    for (const { text } of lastWorkers.values()) send(res, "workers", text);
    if (source.projects().some((p) => !last.has(p.id)) || lastManagers === undefined) void poll();
  };

  /**
   * The stream of a run's agent (`worker: sdk`): its latest session from the cursor on (`Last-Event-ID`, else
   * `from=<session>:<seq>`), every event with `id: <session>:<seq>`; the engine's native channel only with
   * `native=1`. A paired device only: a token of the MCP endpoint is no device.
   */
  const agentEvents = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
  ) => {
    await agentStream(req, res, url, local, (project, params, from, native) =>
      project.api.agentEvents
        ? project.api.agentEvents(params.run ?? "", {
            ...(from === undefined ? {} : { from }),
            native,
          })
        : Promise.resolve(undefined),
    );
  };

  /**
   * The stream of a run's feed (`@kodel-ai/run-feed`): `RunFeedStreamEvent` frames, the SSE event name its `event`
   * and only an `events` frame with an `id:` (the cursor). `Last-Event-ID` wins over `from`. A paired device only.
   */
  const feedEvents = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
  ) => {
    const passed = await handler.gate(requestOf(req, url, local));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    const { project, params } = passed;
    if (!project) {
      refuse(res, 404, "unknown_project", "No project is served under this id.");
      return;
    }
    const headers = headersOf(req);
    const from = headers["last-event-id"] ?? url.searchParams.get("from") ?? undefined;
    const open = project.api.runFeedEvents;
    const stream = open ? await open(params.run ?? "", from).catch(() => undefined) : undefined;
    if (stream === undefined) {
      refuse(res, 404, "not_found", "This run has nothing to show.");
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    agentStreams.set(res, { headers, local, stream, project: project.id });
    req.on("close", () => endAgent(res));
    stream.onFrame((frame) => {
      const id = frame.event === "events" ? `id: ${frame.id}\n` : "";
      const data = JSON.stringify(redactAll(frame.data, project.redact));
      res.write(`${id}event: ${frame.event}\ndata: ${data}\n\n`);
    });
    stream.onEnd(() => {
      if (agentStreams.has(res)) endAgent(res);
    });
  };

  /** The stream of a session started by hand: the same frames, found by its `wid`. */
  const workerEvents = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
  ) => {
    await agentStream(req, res, url, local, (project, params, from, native) =>
      project.api.workers
        ? project.api.workers.events(params.wid ?? "", {
            ...(from === undefined ? {} : { from }),
            native,
          })
        : Promise.resolve(undefined),
    );
  };

  const agentStream = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
    open: (
      project: ServedProject,
      params: Record<string, string>,
      from: ReturnType<typeof parseCursor>,
      native: boolean,
    ) => Promise<AgentStream | undefined>,
  ) => {
    const passed = await handler.gate(requestOf(req, url, local));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    const { project, params } = passed;
    if (!project) {
      refuse(res, 404, "unknown_project", "No project is served under this id.");
      return;
    }
    const headers = headersOf(req);
    const query = url.searchParams;
    const native = query.get("native") === "1";
    const from = parseCursor(headers["last-event-id"]) ?? parseCursor(query.get("from"));
    const { redact } = project;
    const stream = await open(project, params, from, native);
    if (stream === undefined) {
      refuse(
        res,
        404,
        params.wid === undefined ? "no_agent" : "not_found",
        params.wid === undefined
          ? "This run has no agent driven over its engine's protocol."
          : "There is no such session.",
      );
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    res.write(`event: agent\ndata: ${JSON.stringify(redactAll(stream.agent, redact))}\n\n`);
    agentStreams.set(res, { headers, local, stream, project: project.id });
    req.on("close", () => endAgent(res));
    const session = stream.agent.id;
    stream.onEvent((event, of) => {
      if (event.type === "native" && !native) return;
      res.write(
        `id: ${of ?? session}:${event.seq}\ndata: ${JSON.stringify(redactAll(event, redact))}\n\n`,
      );
    });
    stream.onEnd(() => {
      if (!agentStreams.has(res)) return;
      res.write("event: end\ndata: {}\n\n");
      endAgent(res);
    });
  };

  /** The stream of a conversation with a manager: every session of its chain in order, `id: <session>:<seq>`. */
  const managerEvents = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
  ) => {
    const passed = await handler.gate(requestOf(req, url, local));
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

  /** The stream of a conversation about a plugin developed on the node (TASK-YX58), as a manager's. */
  const pluginDevEvents = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
  ) => {
    const passed = await handler.gate(requestOf(req, url, local));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    const headers = headersOf(req);
    const from = parseCursor(headers["last-event-id"]) ?? parseCursor(url.searchParams.get("from"));
    let stream: Awaited<ReturnType<ManagerService["events"]>> | undefined;
    try {
      const service = await source.pluginDev?.()?.sessions(passed.params.plugin ?? "");
      stream = await service?.events(passed.params.session ?? "", from);
    } catch {
      stream = undefined;
    }
    if (stream === undefined) {
      refuse(res, 404, "not_found", "There is no such session.");
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    res.write(`event: agent\ndata: ${JSON.stringify(redactAll(stream.manager, redactText))}\n\n`);
    const open = stream;
    req.on("close", () => open.close());
    stream.onEvent((event, session) => {
      res.write(
        `id: ${session}:${event.seq}\ndata: ${JSON.stringify(redactAll(event, redactText))}\n\n`,
      );
    });
    stream.onEnd(() => {
      res.write("event: end\ndata: {}\n\n");
      open.close();
      res.end();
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

  const listener = (local: boolean) => (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (closing) {
        refuse(res, 503, "stopping", "The node is stopping.");
        return;
      }
      if (!local) {
        // A forwarded port's host is never the node's: its requests go to the program, whatever their path.
        const forward = forwardIdOfHost(req.headers.host);
        if (forward !== undefined) {
          if (options.forwards === undefined)
            refuse(res, 404, "no_forward", "No port is forwarded here.");
          else await options.forwards.handle(req, res, forward);
          return;
        }
        if (options.hostAllowed !== undefined && !options.hostAllowed(req.headers.host)) {
          refuse(res, 421, "misdirected", "This node does not answer to that host name.");
          return;
        }
      }
      const url = new URL(req.url ?? "/", "http://local");
      const match = matchRoute(req.method ?? "GET", url.pathname);
      if (match.found && isMcpRoute(match.key)) {
        if (local) {
          // The manager's endpoint takes a token and the socket takes none: closed here, with the endpoint on or off.
          refuse(res, 401, "not_paired", "A token is not taken on the local socket.");
          return;
        }
        await mcpCall(req, res, match.params);
        return;
      }
      if (match.found && match.key === "GET /v1/events") {
        await events(req, res, url, local);
        return;
      }
      if (match.found && match.key.endsWith("/workers/{wid}/events")) {
        await workerEvents(req, res, url, local);
        return;
      }
      if (match.found && UPGRADE_ROUTES.has(match.key)) {
        refuse(res, 426, "upgrade_required", "This path is served as a WebSocket.");
        return;
      }
      if (match.found && match.key === "GET /v1/managers/{manager}/events") {
        await managerEvents(req, res, url, local);
        return;
      }
      if (
        match.found &&
        match.key === "GET /v1/node/plugins/dev/{plugin}/sessions/{session}/events"
      ) {
        await pluginDevEvents(req, res, url, local);
        return;
      }
      if (match.found && match.key === "GET /v1/projects/{id}/runs/{run}/feed/events") {
        await feedEvents(req, res, url, local);
        return;
      }
      if (match.found && STREAM_ROUTES.has(match.key)) {
        await agentEvents(req, res, url, local);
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
        ...requestOf(req, url, local),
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
  };
  /** The voices of manager conversations that are open: a stop ends them. */
  const voices = new Set<WsConnection>();
  /** A WebSocket of the node's own (`UPGRADE_ROUTES`): the voice of a manager conversation (`docs/voice.md`). */
  const voiceUpgrade = async (
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    local: boolean,
  ) => {
    const url = new URL(req.url ?? "/", "http://local");
    const match = matchRoute("GET", url.pathname);
    if (!match.found || !UPGRADE_ROUTES.has(match.key)) {
      socket.destroy();
      return;
    }
    const say = (status: number, code: string, message: string) =>
      refuseUpgrade(socket, status, JSON.stringify({ ok: false, code, message }));
    const key = websocketKey(req);
    if (key === undefined) {
      say(426, "upgrade_required", "This path is served as a WebSocket.");
      return;
    }
    const request = requestOf(req, url, local);
    const passed = await handler.gate(request);
    if (!passed.ok) {
      refuseUpgrade(socket, passed.response.status, String(passed.response.body));
      return;
    }
    const managers = source.managers?.();
    const voice = source.voice?.();
    if (managers === undefined || voice === undefined) {
      say(503, "no_voice", "This node has no voice.");
      return;
    }
    const active = await voice.active();
    if (!active.ok) {
      say(503, "no_voice", active.message);
      return;
    }
    // `GET /v1/voice` opens a talk before its conversation exists: the first question to the manager starts one.
    const id = passed.params.manager;
    if (id !== undefined) {
      try {
        await managers.get(id);
      } catch {
        say(404, "not_found", "There is no such conversation.");
        return;
      }
    }
    const { relayVoice, voiceTools } = await import("../voice/relay");
    const { talkContext } = await import("../voice/talks");
    const { settings } = active.voice;
    const talks = source.talks?.();
    const earlier =
      talks === undefined || id === undefined ? [] : await talks.read(id).catch(() => []);
    const recorder = settings.record
      ? await (await import("../voice/recorder"))
          .openVoiceRecorder({ root: voice.recordings, manager: id ?? "new", redact: redactText })
          .catch(() => undefined)
      : undefined;
    const ws = acceptWebSocket(socket, key, head);
    voices.add(ws);
    ws.onClose(() => voices.delete(ws));
    const read = async (path: string) => {
      const answer = await handler.handle({ ...request, path, query: new URLSearchParams() });
      return {
        status: answer.status,
        body:
          typeof answer.body === "string" ? answer.body : Buffer.from(answer.body).toString("utf8"),
      };
    };
    const talkId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    // The conversation of the talk, and what it said before it had one: written down once it has.
    let bound = id;
    const unbound: import("@kodel-ai/node-client").VoiceTalkLine[] = [];
    const bind = (to: string) => {
      if (bound !== undefined) return;
      bound = to;
      for (const line of unbound.splice(0)) void talks?.append(to, line).catch(() => undefined);
      if (ws.open) ws.sendText(JSON.stringify({ type: "manager", id: to }));
    };
    await relayVoice({
      ws,
      engine: active.voice.engine,
      tools: voiceTools({
        conversation: () => bound,
        managers,
        read,
        start: async (question) => (await managers.start({ text: question })).id,
        bind,
      }),
      onPage: (event) => {
        // The person started a conversation by writing while the talk had none: the talk goes on in it.
        if (event.type !== "bind" || typeof event.id !== "string" || bound !== undefined) return;
        const asked = event.id;
        void managers.get(asked).then(
          () => bind(asked),
          () => undefined,
        );
      },
      redact: redactText,
      provider: active.voice.provider,
      ...(settings.language === undefined ? {} : { language: settings.language }),
      ...(settings.limit === undefined ? {} : { limit: settings.limit }),
      context: talkContext(earlier),
      ...(talks === undefined
        ? {}
        : {
            talk: {
              id: talkId,
              write: (line) => {
                if (bound === undefined) unbound.push(line);
                else void talks.append(bound, line).catch(() => undefined);
              },
            },
          }),
      ...(recorder === undefined ? {} : { recorder }),
    });
  };
  const upgradeOf = (local: boolean) => (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (closing) {
      socket.destroy();
      return;
    }
    void voiceUpgrade(req, socket, head, local).catch(() => socket.destroy());
  };
  // Every open socket, so a stop can end the ones `closeAllConnections` leaves (under Bun, a stream whose
  // client went away keeps its socket, and `server.close` never calls back).
  const sockets = new Set<Socket>();
  const made = (local: boolean): Server => {
    const one = createServer(listener(local));
    one.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    one.headersTimeout = 20_000;
    one.requestTimeout = 60_000;
    return one;
  };
  const server = made(false);
  // A connection upgrade is a forwarded port's (a WebSocket of the program), the tunnel of one a client opens to
  // reach it from another machine, or the voice of a manager conversation; the node's other routes take none.
  const nodeUpgrade = upgradeOf(false);
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const forward = forwardIdOfHost(req.headers.host);
    if (forward === undefined) {
      const asked = matchRoute(
        req.method ?? "GET",
        new URL(req.url ?? "/", "http://local").pathname,
      );
      if (asked.found && UPGRADE_ROUTES.has(asked.key)) {
        if (options.hostAllowed !== undefined && !options.hostAllowed(req.headers.host)) {
          socket.destroy();
          return;
        }
        nodeUpgrade(req, socket, head);
        return;
      }
    }
    if (closing || options.forwards === undefined) {
      socket.destroy();
      return;
    }
    if (forward !== undefined) {
      void options.forwards.upgrade(req, socket, head, forward).catch(() => socket.destroy());
      return;
    }
    void tunnel(req, socket, head).catch(() => socket.destroy());
  });
  const localServer = made(true);
  localServer.on("upgrade", upgradeOf(true));

  /**
   * The tunnel of a forwarded port (`GET /v1/projects/{id}/forwards/{forward}/tunnel`, an upgrade): a paired device's
   * client (its credential in `Authorization`, no `Origin`: never a page) gets two-way bytes that are served as a
   * connection of their own by a server that knows that one forward. The browser behind it still logs in to the
   * forward with its link; the tunnel only carries the bytes.
   */
  const tunnel = async (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const answer = (status: number, text: string) =>
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
      );
    socket.on("error", () => socket.destroy());
    const url = new URL(req.url ?? "/", "http://local");
    const match = matchRoute(req.method ?? "GET", url.pathname);
    const proxy = options.forwards;
    if (!match.found || !TUNNEL_ROUTES.has(match.key) || proxy === undefined) {
      socket.destroy();
      return;
    }
    if (options.hostAllowed !== undefined && !options.hostAllowed(req.headers.host)) {
      answer(421, "This node does not answer to that host name.");
      return;
    }
    if (req.headers.origin !== undefined) {
      answer(403, "A tunnel is opened by a client, never by a page.");
      return;
    }
    const passed = await handler.gate(requestOf(req, url, false));
    if (!passed.ok) {
      answer(passed.response.status, "Not paired.");
      return;
    }
    const { id, forward } = passed.params;
    const listed = await source
      .project(id ?? "")
      ?.api.forwards?.list()
      .catch(() => undefined);
    if (forward === undefined || !listed?.some((f) => f.id === forward && f.status === "open")) {
      answer(404, "There is no such open port in this project.");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: kodel-tunnel\r\n\r\n",
    );
    if (head.length > 0) socket.unshift(head);
    const inner = createServer((innerReq, innerRes) => {
      if (forwardIdOfHost(innerReq.headers.host) !== forward) {
        innerRes.writeHead(404).end();
        return;
      }
      void proxy.handle(innerReq, innerRes, forward).catch(() => innerRes.destroy());
    });
    inner.on("upgrade", (innerReq: IncomingMessage, innerSocket: Socket, innerHead: Buffer) => {
      if (forwardIdOfHost(innerReq.headers.host) !== forward) {
        innerSocket.destroy();
        return;
      }
      void proxy
        .upgrade(innerReq, innerSocket, innerHead, forward)
        .catch(() => innerSocket.destroy());
    });
    sockets.add(socket);
    inner.emit("connection", socket);
  };

  const retireProject = async (id: string, drainMs: number) => {
    handler.forget(id);
    last.delete(id);
    lastWorkers.delete(id);
    for (const [res, open] of [...agentStreams]) if (open.project === id) endAgent(res);
    const kept = endpoints.get(id);
    endpoints.delete(id);
    await kept?.endpoint.retire(drainMs);
  };

  return {
    server,
    localServer,
    retireProject,
    projectChanged(id) {
      last.delete(id);
      lastWorkers.delete(id);
      lastNode = nodeText();
      broadcast("node", lastNode);
      void poll();
    },
    async close(drainMs = 5_000) {
      closing = true;
      clearInterval(timer);
      clearInterval(ping);
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // A server that never listened has nothing to close and calls back with an error: that is closed too.
      const localClosed = new Promise<void>((resolve) => localServer.close(() => resolve()));
      for (const res of streams.keys()) res.end();
      streams.clear();
      for (const ws of [...voices]) ws.close(1001, "the node is stopping");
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
      localServer.closeIdleConnections?.();
      await sleep(20);
      server.closeAllConnections();
      localServer.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      // The port is let go of already; a close that never calls back does not hold the stop.
      await Promise.race([Promise.all([closed, localClosed]), sleep(1_000)]);
    },
  };
}
