/**
 * The proxy of the ports of workspaces (TASK-WS, `docs/workspaces.md`, "Ports"): a request whose Host is
 * `ws-<id>.localhost:<port>` goes to the program the forward names, never to the node's routes. A browser gets in with a
 * one-time link (`/__kodel/login?t=…`) exchanged for a cookie of that host only; the node's own credentials (its device
 * cookie, a token) are never passed on, the program's cookies cannot name another domain, and a request from another
 * origin (a neighbouring forward's page) is refused.
 */

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import {
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
  STATUS_CODES,
} from "node:http";
import { connect, createServer as createNetServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  cookieAllowed,
  dockerClientEnv,
  FORWARD_COOKIE,
  type ForwardRecord,
  forwardTarget,
  markForwardDead,
  type ProcessProbe,
  RELAY_SCRIPT,
  readForward,
  useLoginToken,
  useShareToken,
} from "@kodel-ai/local";
import { COOKIE as DEVICE_COOKIE } from "./handler";

const FORWARD_HOST = /^ws-([0-9a-f]{32})\.localhost(?::\d{1,5})?$/;
export const LOGIN_PATH = "/__kodel/login";
/** How long a check that the forward's program still listens is trusted. */
const CHECK_MS = 5_000;

/** The id of the forward a Host names, or none for the node's own. */
export function forwardIdOfHost(host: string | undefined): string | undefined {
  if (host === undefined) return undefined;
  return FORWARD_HOST.exec(host.toLowerCase())?.[1];
}

/** The address a forward is opened at, on a node whose own address is `nodeOrigin` (`http://localhost:4317`). */
export function forwardOrigin(nodeOrigin: string, id: string): string {
  const url = new URL(nodeOrigin);
  return `${url.protocol}//ws-${id}.localhost${url.port === "" ? "" : `:${url.port}`}`;
}

const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

function cookiesOf(header: string | undefined): [string, string][] {
  if (header === undefined) return [];
  return header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.includes("="))
    .map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as [string, string];
    });
}

/** The program's `Set-Cookie`: no `Domain`, and never one of kodel's names. */
export function programCookies(values: string[]): string[] {
  return values
    .filter((value) => {
      const name = value.split("=", 1)[0]?.trim();
      return name !== FORWARD_COOKIE && name !== DEVICE_COOKIE;
    })
    .map((value) =>
      value
        .split(";")
        .filter((attr) => !/^\s*domain\s*=/i.test(attr))
        .join(";"),
    );
}

const page = (res: ServerResponse, status: number, text: string) => {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(`${text}\n`);
};

export interface ForwardProxyOptions {
  stateBase: string;
  secureCookie?: boolean;
  probe?: ProcessProbe;
  now?: () => number;
  /** How the program of a forward is reached; this machine's loopback by default. */
  connect?: ForwardConnector;
}

export interface ForwardProxy {
  handle(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>;
  /** A connection upgrade (WebSocket) to a forward's program, after the same checks as a request. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, id: string): Promise<void>;
}

/** Where a forward's program is reached: an address of this machine's loopback, or a unix socket that leads to it. */
export type ForwardAddress = { host: string; port: number } | { socketPath: string };
export type ForwardConnector = (port: number) => Promise<ForwardAddress>;

/** IPv4 first, then IPv6: a program on `localhost` may listen on one of them only. */
export const loopbackConnector: ForwardConnector = (port) =>
  new Promise((resolve, reject) => {
    const attempt = (host: string, last: boolean) => {
      const probe = connect({ host, port });
      probe.once("connect", () => {
        probe.destroy();
        resolve({ host, port });
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (!last && error.code === "ECONNREFUSED") attempt("::1", true);
        else reject(error);
      });
    };
    attempt("127.0.0.1", false);
  });

const dial = (where: ForwardAddress): Duplex =>
  "socketPath" in where ? connect({ path: where.socketPath }) : connect(where);

type Admitted =
  | { ok: true; record: ForwardRecord; cookies: [string, string][] }
  | { ok: false; status: number; text: string; headers?: Record<string, string> };

export function createForwardProxy(options: ForwardProxyOptions): ForwardProxy {
  const checked = new Map<string, number>();
  const now = options.now ?? Date.now;
  const loopback = options.connect ?? loopbackConnector;
  /** The container a forward's program runs in, from the last check; none for one on this machine. */
  const inContainer = new Map<string, string>();
  const relays = new Map<string, { key: string; server: Server; path: string }>();
  const connectTo = async (id: string, port: number): Promise<ForwardAddress> => {
    const container = inContainer.get(id);
    if (container === undefined) return loopback(port);
    return { socketPath: await relayOf(id, container, port) };
  };
  /**
   * A unix socket of the node that leads into the container's port: one `docker exec` relay per connection, as the
   * sandbox's `reach` does, but on a socket in the state base that no sandbox opens rather than on a port of loopback.
   */
  const relayOf = async (id: string, container: string, port: number): Promise<string> => {
    const key = `${container}:${port}`;
    const kept = relays.get(id);
    if (kept?.key === key) return kept.path;
    kept?.server.close();
    const dir = join(options.stateBase, "run", "fwd");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let path = join(dir, `${id.slice(0, 16)}.sock`);
    // A unix socket's path is short (104 bytes on macOS): a deep state base keeps them in a private temp folder.
    if (path.length > 100)
      path = join(mkdtempSync(join(tmpdir(), "kf-")), `${id.slice(0, 8)}.sock`);
    rmSync(path, { force: true });
    const server = createNetServer((socket) => {
      const relay = spawn(
        "docker",
        ["exec", "-i", container, "node", "-e", RELAY_SCRIPT, String(port)],
        { env: dockerClientEnv(process.env), stdio: ["pipe", "pipe", "ignore"] },
      );
      relay.on("exit", () => socket.destroy());
      relay.on("error", () => socket.destroy());
      socket.on("error", () => relay.kill());
      socket.on("close", () => relay.stdin?.end());
      relay.stdin?.on("error", () => {});
      if (relay.stdin) socket.pipe(relay.stdin);
      relay.stdout?.pipe(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
    chmodSync(path, 0o600);
    relays.set(id, { key, server, path });
    return path;
  };
  const dropRelay = (id: string) => {
    relays.get(id)?.server.close();
    relays.delete(id);
    inContainer.delete(id);
  };

  /** The checks every request and upgrade of a forward's host passes, the login links included. */
  const admit = async (req: IncomingMessage, id: string): Promise<Admitted> => {
    const record = readForward(options.stateBase, id);
    if (record === undefined || record.status !== "open") {
      dropRelay(id);
      return { ok: false, status: 404, text: "There is no open port here." };
    }
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let from: string | undefined;
      try {
        from = new URL(origin).host;
      } catch {
        from = undefined;
      }
      if (from === undefined || from !== host) {
        return { ok: false, status: 403, text: "A request from another page is not taken here." };
      }
    }
    const url = new URL(req.url ?? "/", "http://forward");
    if (url.pathname === LOGIN_PATH) {
      const once = url.searchParams.get("t");
      const shared = url.searchParams.get("s");
      const get = req.method === "GET" && (req.headers.upgrade ?? "") === "";
      const secret = !get
        ? undefined
        : once !== null
          ? await useLoginToken(options.stateBase, id, once, now())
          : shared !== null
            ? await useShareToken(options.stateBase, id, shared, now())
            : undefined;
      if (secret === undefined) {
        return {
          ok: false,
          status: 403,
          text: `This link was used, is too old or was taken back: ask for a new one (kodel port link ${id}).`,
        };
      }
      return {
        ok: false,
        status: 302,
        text: "",
        headers: {
          location: "/",
          "set-cookie": `${FORWARD_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax${options.secureCookie === true ? "; Secure" : ""}`,
          "referrer-policy": "no-referrer",
        },
      };
    }
    const cookies = cookiesOf(req.headers.cookie);
    const secret = cookies.find(([name]) => name === FORWARD_COOKIE)?.[1];
    if (!cookieAllowed(record, secret)) {
      return {
        ok: false,
        status: 401,
        text: `Open this port with a link from Kodel: kodel port link ${id}.`,
      };
    }
    const last = checked.get(id);
    if (last === undefined || now() - last > CHECK_MS) {
      const target = forwardTarget(options.stateBase, record.workspace, record.port, options.probe);
      if (!target.ok) {
        checked.delete(id);
        dropRelay(id);
        await markForwardDead(options.stateBase, id, target.reason);
        return {
          ok: false,
          status: 502,
          text: `The program of this port is gone: ${target.reason}.`,
        };
      }
      if (target.container === undefined) inContainer.delete(id);
      else inContainer.set(id, target.container);
      checked.set(id, now());
    }
    return { ok: true, record, cookies };
  };

  /** The request's headers as the program gets them: none of kodel's credentials, its own Host. */
  const headersFor = (
    req: IncomingMessage,
    record: ForwardRecord,
    cookies: [string, string][],
  ): Record<string, string | string[]> => {
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    const kept = cookies.filter(([name]) => name !== FORWARD_COOKIE && name !== DEVICE_COOKIE);
    if (kept.length > 0) headers.cookie = kept.map(([n, v]) => `${n}=${v}`).join("; ");
    headers.host = `localhost:${record.port}`;
    return headers;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, id: string) => {
    const admitted = await admit(req, id);
    if (!admitted.ok) {
      if (admitted.headers !== undefined) {
        res.writeHead(admitted.status, { ...admitted.headers, "cache-control": "no-store" });
        res.end();
      } else page(res, admitted.status, admitted.text);
      return;
    }
    const { record, cookies } = admitted;
    if ((req.headers.upgrade ?? "") !== "") {
      page(res, 400, "An upgrade is answered on its own connection.");
      return;
    }
    let where: ForwardAddress;
    try {
      where = await connectTo(id, record.port);
    } catch {
      checked.delete(id);
      page(res, 502, "The program of this port does not answer.");
      return;
    }
    await new Promise<void>((resolve) => {
      const upstream = httpRequest(
        {
          ...where,
          agent: false,
          method: req.method,
          path: req.url ?? "/",
          headers: headersFor(req, record, cookies),
        },
        (answer) => {
          const out: Record<string, string | string[]> = {};
          for (const [key, value] of Object.entries(answer.headers)) {
            if (value === undefined) continue;
            const lower = key.toLowerCase();
            if (lower === "connection" || lower === "keep-alive" || lower === "transfer-encoding") {
              continue;
            }
            out[key] =
              lower === "set-cookie"
                ? programCookies(Array.isArray(value) ? value : [value])
                : value;
          }
          res.writeHead(answer.statusCode ?? 502, out);
          answer.pipe(res);
          answer.once("end", resolve);
          answer.once("error", () => {
            res.destroy();
            resolve();
          });
        },
      );
      upstream.once("error", () => {
        checked.delete(id);
        if (!res.headersSent) page(res, 502, "The program of this port does not answer.");
        else res.destroy();
        resolve();
      });
      req.pipe(upstream);
    });
  };

  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer, id: string) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status: number, text: string) => {
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
      );
    };
    const admitted = await admit(req, id);
    if (!admitted.ok) {
      refuse(admitted.status === 302 ? 403 : admitted.status, admitted.text || "Not here.");
      return;
    }
    const { record, cookies } = admitted;
    let upstream: Duplex;
    try {
      upstream = dial(await connectTo(id, record.port));
    } catch {
      checked.delete(id);
      refuse(502, "The program of this port does not answer.");
      return;
    }
    const headers = headersFor(req, record, cookies);
    headers.connection = "Upgrade";
    headers.upgrade = String(req.headers.upgrade);
    const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      for (const one of Array.isArray(value) ? value : [value]) {
        if (/[\r\n]/.test(one)) continue;
        lines.push(`${key}: ${one}`);
      }
    }
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("close", () => socket.destroy());
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };

  return { handle, upgrade };
}
