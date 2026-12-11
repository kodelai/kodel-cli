/**
 * The node's MCP access: the node's manager over Streamable HTTP at `/v1/node/mcp`, for an MCP client anywhere (T-44,
 * TASK-JEGN). A call carries a token a person made in the window or at a terminal (`Authorization: Bearer ...`); a
 * session belongs to the token that opened it and no other; a session left alone is closed. The server a session gets
 * is the node's manager as far as the token allows (its groups and projects): a client works no run.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PROJECT_ID_PATTERN } from "@kodel-ai/pipeline-core/node";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { clientAddress } from "./address";
import type { McpToken, TokenStore } from "./tokens";

export const NODE_MCP_PATH = "/v1/node/mcp";
/** A request to the endpoint is a JSON-RPC message or a batch: a few kilobytes, never megabytes. */
export const MCP_MAX_BODY = 4 * 1024 * 1024;
const MAX_SESSIONS = 32;
const IDLE_MS = 30 * 60_000;
/** Wrong tokens tolerated from one address in a minute before it is told to wait. */
const FAILURES_PER_MINUTE = 10;

export interface McpGateOptions {
  tokens: TokenStore;
  /** Whether a browser page at `origin` may call; a client that sends no Origin is not a page. */
  originAllowed(origin: string, host: string | undefined): boolean;
  clock?: () => number;
}

/**
 * Who may call an MCP endpoint at all: a page of this server or no page, an address that has not sent
 * too many wrong tokens, and a token. It answers the refusal itself; the node asks it before it looks
 * for the project, so an address learns nothing of the projects without a token.
 */
export interface McpGate {
  check(req: IncomingMessage, res: ServerResponse): Promise<McpToken | undefined>;
}

export function createMcpGate(options: McpGateOptions): McpGate {
  const clock = options.clock ?? Date.now;
  const failures = new Map<string, number[]>();
  return {
    async check(req, res) {
      const origin = header(req, "origin");
      if (origin !== undefined && !options.originAllowed(origin, header(req, "host"))) {
        refuse(res, 403, "Requests from other sites are refused.");
        return undefined;
      }
      const ip = clientAddress(req);
      const now = clock();
      const failed = (failures.get(ip) ?? []).filter((t) => now - t < 60_000);
      if (failed.length >= FAILURES_PER_MINUTE) {
        refuse(res, 429, "Too many wrong tokens; wait a minute.", { "retry-after": "60" });
        return undefined;
      }
      const bearer = /^Bearer\s+(\S+)$/i.exec(header(req, "authorization") ?? "")?.[1];
      const token = await options.tokens.verify(bearer).catch(() => undefined);
      if (!token) {
        failures.set(ip, [...failed, now]);
        if (failures.size > 1_000) {
          for (const [k, times] of failures) {
            if (times.every((t) => now - t >= 60_000)) failures.delete(k);
          }
        }
        refuse(res, 401, "A token from the node's MCP access (or kodel web token add) is needed.", {
          "www-authenticate": 'Bearer realm="kodel"',
        });
        return undefined;
      }
      return token;
    },
  };
}

export interface McpEndpointOptions {
  tokens: TokenStore;
  /** A new server for one session of a token. */
  serverFor(token: McpToken): Promise<McpServer>;
  /** Whether a browser page at `origin` may call; a client that sends no Origin is not a page. */
  originAllowed(origin: string, host: string | undefined): boolean;
  audit(line: string): void;
  clock?: () => number;
  maxSessions?: number;
  idleMs?: number;
  /** How often idle sessions and those of revoked tokens are closed. */
  sweepMs?: number;
}

export interface McpEndpoint {
  /** A call; with `token`, the caller's gate has checked the Origin and the token already. */
  handle(req: IncomingMessage, res: ServerResponse, token?: McpToken): Promise<void>;
  /** How many sessions are open. */
  size(): number;
  /**
   * Takes no new call; the calls in flight get their answers for at most `drainMs`, then every session
   * closes (a client initializes again, at the endpoint that replaced this one).
   */
  retire(drainMs: number): Promise<void>;
  close(): Promise<void>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  token: McpToken;
  lastAt: number;
}

function refuse(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MCP_MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(
          chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8")),
        );
      } catch {
        reject(new Error("not JSON"));
      }
    });
    req.on("error", reject);
  });
}

const RUN_ID = /^r_[0-9a-z]{9}_[0-9a-z]{4}$/;

/**
 * The tools a body calls, for the audit log: the names, never the arguments, but for the one call that
 * ends a run: a cancel names its run, so the log says which run a token canceled (NE3N).
 */
function toolCalls(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((m) => {
    if (typeof m !== "object" || m === null) return [];
    const r = m as Record<string, unknown>;
    if (r.method !== "tools/call" || typeof r.params !== "object" || r.params === null) return [];
    const params = r.params as Record<string, unknown>;
    if (typeof params.name !== "string") return [];
    const name = params.name.slice(0, 80);
    const args =
      typeof params.arguments === "object" && params.arguments !== null
        ? (params.arguments as Record<string, unknown>)
        : {};
    // The project is named (an id, nothing else of the arguments): the log says where a token acted.
    const where =
      typeof args.project === "string" && PROJECT_ID_PATTERN.test(args.project)
        ? ` in ${args.project}`
        : "";
    if (name !== "manager_cancel_run") return [`${name}${where}`];
    const run = args.run_id;
    return [
      typeof run === "string" && RUN_ID.test(run)
        ? `${name}${where} (run ${run})`
        : `${name}${where} (no valid run id)`,
    ];
  });
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

export function createMcpEndpoint(options: McpEndpointOptions): McpEndpoint {
  const clock = options.clock ?? Date.now;
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  const idleMs = options.idleMs ?? IDLE_MS;
  const sessions = new Map<string, Session>();
  const gate = createMcpGate(options);
  /** The calls being answered (a GET is a stream the client keeps open, not a call). */
  let inflight = 0;
  let retired = false;

  const end = async (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.transport.close().catch(() => undefined);
    await s.server.close().catch(() => undefined);
  };

  const sweep = async () => {
    const now = clock();
    // A session whose token was revoked is closed, with its open stream: the next call would be refused anyway.
    const live =
      sessions.size === 0
        ? undefined
        : await options.tokens.list().then(
            (list) => new Set(list.map((t) => t.id)),
            () => undefined,
          );
    for (const [id, s] of sessions) {
      if (now - s.lastAt > idleMs || (live !== undefined && !live.has(s.token.id))) await end(id);
    }
  };
  const timer = setInterval(() => void sweep(), options.sweepMs ?? 60_000);
  timer.unref?.();

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    checked?: McpToken,
  ): Promise<void> => {
    const token = checked ?? (await gate.check(req, res));
    if (!token) return;
    if (retired) {
      refuse(res, 404, "No such session; connect again.");
      return;
    }
    const now = clock();
    if (req.method !== "GET") {
      inflight++;
      res.once("close", () => {
        inflight--;
      });
    }

    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await readJson(req);
      } catch (error) {
        refuse(
          res,
          (error as Error).message === "too large" ? 413 : 400,
          "The body is not understood.",
        );
        return;
      }
    }

    const sid = header(req, "mcp-session-id");
    if (sid !== undefined) {
      const s = sessions.get(sid);
      // A session of another token is answered as one that does not exist: nothing about it leaks.
      if (!s || s.token.id !== token.id) {
        refuse(res, 404, "No such session; connect again.");
        return;
      }
      s.lastAt = now;
      s.token = token;
      for (const tool of toolCalls(body)) {
        options.audit(`token ${token.id} "${token.name}" called ${tool}`);
      }
      await s.transport.handleRequest(req, res, body);
      return;
    }

    if (req.method !== "POST" || !isInitializeRequest(body)) {
      refuse(res, 400, "No session: send initialize first.");
      return;
    }
    if (sessions.size >= maxSessions) await sweep();
    if (sessions.size >= maxSessions) {
      refuse(res, 503, "Too many sessions are open; try again later.");
      return;
    }
    const server = await options.serverFor(token);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, server, token, lastAt: clock() });
        options.audit(`token ${token.id} "${token.name}" opened an MCP session`);
      },
      onsessionclosed: (id) => {
        void end(id);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id !== undefined) sessions.delete(id);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  return {
    handle: (req, res, token) =>
      handle(req, res, token).catch(() => {
        if (!res.headersSent) refuse(res, 500, "The request failed.");
        else res.end();
      }),
    size: () => sessions.size,
    async retire(drainMs) {
      retired = true;
      const until = Date.now() + drainMs;
      while (inflight > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      clearInterval(timer);
      for (const id of [...sessions.keys()]) await end(id);
    },
    async close() {
      clearInterval(timer);
      for (const id of [...sessions.keys()]) await end(id);
    },
  };
}
