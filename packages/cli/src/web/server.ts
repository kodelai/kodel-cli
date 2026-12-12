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
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ManagerService } from "../manager-service";
import type { VoiceQuestion } from "../voice/relay";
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
import { createMcpEndpoint, type McpEndpoint } from "./mcp-http";
import type { NodeWebSource } from "./node-web";
import { isMcpRoute, matchRoute, STREAM_ROUTES, TUNNEL_ROUTES, UPGRADE_ROUTES } from "./scope";
import type { McpToken, TokenStore } from "./tokens";
import { acceptWebSocket, refuseUpgrade, type WsConnection, websocketKey } from "./websocket";

export interface WebServerMcp {
  tokens: TokenStore;
  /** The node's manager server for one session of a token. */
  serverFor(token: McpToken): Promise<McpServer>;
  /** Whether MCP access is on now (the window's switch, or `--mcp`); off, the endpoint is not found. */
  enabled(): Promise<boolean>;
  /** Whether a browser page at `origin` may call; a client that sends no Origin is not a page. */
  originAllowed(origin: string, host: string | undefined): boolean;
  audit(line: string): void;
  /** Sessions at once (32). */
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
  /** The node's MCP endpoint (`/v1/node/mcp`); without it that path is not found. */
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

/**
 * Whether the client of a stream went away while the stream was being opened: its `close` comes once, before anyone
 * listens for it on the stream, so it is listened for from the start (on the request too: Bun closes only that one).
 */
const watchLeave = (req: IncomingMessage, res: ServerResponse): (() => boolean) => {
  let left = false;
  const leave = () => {
    left = true;
  };
  req.once("close", leave);
  res.once("close", leave);
  return () => left || req.destroyed || res.destroyed;
};

export function startWebServer(options: WebServerOptions): WebServer {
  const { handler, source } = options;
  const pollMs = options.pollMs ?? 2_000;
  const keepAliveMs = options.keepAliveMs ?? 25_000;
  /** Each open stream of the node's events, with the headers that opened it and whether it came by the socket: the device is checked again at every tick. */
  const streams = new Map<ServerResponse, { headers: WebRequest["headers"]; local: boolean }>();
  /**
   * Each open stream of a run's agent or of its feed, of a manager conversation and of a plugin's session, with the
   * headers that opened it and its door (the device is checked again at every ping), and its project when it has one.
   */
  const agentStreams = new Map<
    ServerResponse,
    { headers: WebRequest["headers"]; local: boolean; stream: { close(): void }; project?: string }
  >();
  /** The voices of manager conversations that are open, with what opened them: a stop or a revoke ends them. */
  const voices = new Map<WsConnection, { headers: WebRequest["headers"]; local: boolean }>();
  /** The last list of runs each project's pages were sent, as sent. */
  const last = new Map<string, string>();
  /**
   * The sessions started by hand, by project: what was last sent, and the text of what changed last. A change is the
   * list or the state of a session; its output and the time of its last message are not (they would be a change every
   * moment), so `last_at` is left out of what is compared and a page reads the stream for the rest.
   */
  const lastWorkers = new Map<string, { key: string; text: string }>();
  /** The proposed pipelines of each project, as last sent (`event: pipeline_proposals`). */
  const lastProposals = new Map<string, string>();
  let lastNode: string | undefined;
  /** The last list of manager conversations the pages were sent, compared by what changes it for them (last word to 5 s). */
  let lastManagersKey: string | undefined;
  let lastManagers: string | undefined;
  let polling = false;
  /** The calls being answered: a stop waits for them. */
  const inflight = new Set<ServerResponse>();
  let closing = false;
  /** The one MCP endpoint of the node: the manager of every project, as far as a token allows. */
  const endpoint: McpEndpoint | undefined =
    options.mcp === undefined
      ? undefined
      : createMcpEndpoint({
          tokens: options.mcp.tokens,
          serverFor: options.mcp.serverFor,
          originAllowed: options.mcp.originAllowed,
          audit: options.mcp.audit,
          ...(options.mcp.maxSessions === undefined
            ? {}
            : { maxSessions: options.mcp.maxSessions }),
          ...(options.mcp.sweepMs === undefined ? {} : { sweepMs: options.mcp.sweepMs }),
        });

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
        const pipelines = project.api.pipelines;
        if (pipelines !== undefined) {
          try {
            const text = JSON.stringify(
              redactAll(
                { project: view.id, proposals: await pipelines.proposals() },
                project.redact,
              ),
            );
            if (text !== lastProposals.get(view.id)) {
              lastProposals.set(view.id, text);
              broadcast("pipeline_proposals", text);
            }
          } catch {
            // The same: the next tick reads them again.
          }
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
      for (const id of [...lastProposals.keys()]) if (!listed.has(id)) lastProposals.delete(id);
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
    for (const [ws, open] of [...voices]) {
      // The same for a talk: a revoked device neither hears the voice nor reads through its tools any more.
      void handler
        .authenticate(open.headers, open.local)
        .catch(() => undefined)
        .then((still) => {
          if (!still) ws.close(1008, "the device is no longer paired");
        });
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
    const left = watchLeave(req, res);
    const passed = await handler.gate(requestOf(req, url, local));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    if (left()) return;
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    streams.set(res, { headers: headersOf(req), local });
    req.on("close", () => streams.delete(res));
    lastNode ??= nodeText();
    send(res, "node", lastNode);
    for (const text of last.values()) send(res, "runs", text);
    if (lastManagers !== undefined) send(res, "managers", lastManagers);
    for (const { text } of lastWorkers.values()) send(res, "workers", text);
    for (const text of lastProposals.values()) send(res, "pipeline_proposals", text);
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
    const left = watchLeave(req, res);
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
    // A client gone while the feed was opened would never close it: its readers would poll for nobody.
    if (left()) {
      stream.close();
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
    const left = watchLeave(req, res);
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
    if (left()) {
      stream.close();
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

  type ConversationStream = Awaited<ReturnType<ManagerService["events"]>>;

  /**
   * The stream of a conversation of the node's (a manager's, a plugin's session): every session of its chain in order,
   * `id: <session>:<seq>`. It is kept with the run's streams, so a revoked device is cut off at the next ping.
   */
  const conversationStream = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    local: boolean,
    open: (
      params: Record<string, string>,
      from: ReturnType<typeof parseCursor>,
    ) => Promise<ConversationStream | undefined>,
    missing: string,
  ) => {
    const left = watchLeave(req, res);
    const passed = await handler.gate(requestOf(req, url, local));
    if (!passed.ok) {
      res.writeHead(passed.response.status, passed.response.headers).end(passed.response.body);
      return;
    }
    const headers = headersOf(req);
    const from = parseCursor(headers["last-event-id"]) ?? parseCursor(url.searchParams.get("from"));
    let stream: ConversationStream | undefined;
    try {
      stream = await open(passed.params, from);
    } catch {
      stream = undefined;
    }
    if (stream === undefined) {
      refuse(res, 404, "not_found", missing);
      return;
    }
    if (left()) {
      stream.close();
      return;
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write("retry: 3000\n\n");
    res.write(`event: agent\ndata: ${JSON.stringify(redactAll(stream.manager, redactText))}\n\n`);
    agentStreams.set(res, { headers, local, stream });
    req.on("close", () => endAgent(res));
    stream.onEvent((event, session) => {
      res.write(
        `id: ${session}:${event.seq}\ndata: ${JSON.stringify(redactAll(event, redactText))}\n\n`,
      );
    });
    stream.onEnd(() => {
      if (!agentStreams.has(res)) return;
      res.write("event: end\ndata: {}\n\n");
      endAgent(res);
    });
  };

  /** The stream of a conversation with a manager. */
  const managerEvents = (req: IncomingMessage, res: ServerResponse, url: URL, local: boolean) =>
    conversationStream(
      req,
      res,
      url,
      local,
      async (params, from) => source.managers?.()?.events(params.manager ?? "", from),
      "There is no such conversation.",
    );

  /** The stream of a conversation about a plugin developed on the node (TASK-YX58), as a manager's. */
  const pluginDevEvents = (req: IncomingMessage, res: ServerResponse, url: URL, local: boolean) =>
    conversationStream(
      req,
      res,
      url,
      local,
      async (params, from) =>
        (await source.pluginDev?.()?.sessions(params.plugin ?? ""))?.events(
          params.session ?? "",
          from,
        ),
      "There is no such session.",
    );

  /** A call of the node's MCP endpoint: not found while MCP access is off; the endpoint checks the token. */
  const mcpCall = async (req: IncomingMessage, res: ServerResponse) => {
    if (endpoint === undefined || !(await options.mcp?.enabled().catch(() => false))) {
      refuse(res, 404, "not_found", "No such thing.");
      return;
    }
    await endpoint.handle(req, res);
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
        await mcpCall(req, res);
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
    // A client that went away while it was checked gets no answer, and no talk is opened (and paid for) for nobody.
    if (socket.destroyed) return;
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
    if (socket.destroyed || closing) {
      await recorder?.close();
      socket.destroy();
      return;
    }
    const ws = acceptWebSocket(socket, key, head);
    voices.set(ws, { headers: request.headers, local });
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
        start: async (question) => {
          const first: VoiceQuestion = { text: question, via: "voice" };
          return (await managers.start(first)).id;
        },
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
  /**
   * node:http stops listening for a socket's errors before it emits `upgrade`: a client that resets the connection
   * while the node awaits a check would be an error nobody handles, and the node would go down with it.
   */
  const guarded =
    (upgrade: (req: IncomingMessage, socket: Socket, head: Buffer) => void) =>
    (req: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on("error", () => socket.destroy());
      upgrade(req, socket, head);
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
  server.on(
    "upgrade",
    guarded((req: IncomingMessage, socket: Socket, head: Buffer) => {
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
    }),
  );
  const localServer = made(true);
  localServer.on("upgrade", guarded(upgradeOf(true)));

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
    if (socket.destroyed) return;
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
    // The node's MCP sessions stay: a project gone from the registry is refused at their next call.
    void drainMs;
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
      for (const ws of [...voices.keys()]) ws.close(1001, "the node is stopping");
      for (const res of [...agentStreams.keys()]) endAgent(res);
      const until = Date.now() + drainMs;
      const drained = (async () => {
        while (inflight.size > 0 && Date.now() < until) await sleep(10);
      })();
      await Promise.all([drained, ...(endpoint === undefined ? [] : [endpoint.retire(drainMs)])]);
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
