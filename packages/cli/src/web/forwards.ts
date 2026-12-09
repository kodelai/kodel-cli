/**
 * The proxy of the ports of workspaces (TASK-WS, `docs/workspaces.md`, "Ports"): a request whose Host is
 * `ws-<id>.localhost:<port>` goes to the program the forward names, never to the node's routes. A browser gets in with a
 * one-time link (`/__kodel/login?t=…`) exchanged for a cookie of that host only; the node's own credentials (its device
 * cookie, a token) are never passed on, the program's cookies cannot name another domain, and a request from another
 * origin (a neighbouring forward's page) is refused.
 */
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import {
  cookieAllowed,
  FORWARD_COOKIE,
  forwardTarget,
  markForwardDead,
  type ProcessProbe,
  readForward,
  useLoginToken,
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

/** The most of a request's body the proxy holds while it finds the program (it may try two addresses). */
const MAX_FORWARD_BODY = 32 * 1024 * 1024;

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FORWARD_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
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
}

export interface ForwardProxy {
  handle(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>;
}

export function createForwardProxy(options: ForwardProxyOptions): ForwardProxy {
  const checked = new Map<string, number>();
  const now = options.now ?? Date.now;

  const handle = async (req: IncomingMessage, res: ServerResponse, id: string) => {
    const record = readForward(options.stateBase, id);
    if (record === undefined || record.status !== "open") {
      page(res, 404, "There is no open port here.");
      return;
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
        page(res, 403, "A request from another page is not taken here.");
        return;
      }
    }
    const url = new URL(req.url ?? "/", "http://forward");
    if (url.pathname === LOGIN_PATH) {
      const token = url.searchParams.get("t") ?? "";
      const secret =
        req.method === "GET" ? await useLoginToken(options.stateBase, id, token, now()) : undefined;
      if (secret === undefined) {
        page(
          res,
          403,
          `This link was used or is too old: ask for a new one (kodel port link ${id}).`,
        );
        return;
      }
      res.writeHead(302, {
        location: "/",
        "set-cookie": `${FORWARD_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax${options.secureCookie === true ? "; Secure" : ""}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end();
      return;
    }
    const cookies = cookiesOf(req.headers.cookie);
    const secret = cookies.find(([name]) => name === FORWARD_COOKIE)?.[1];
    if (!cookieAllowed(record, secret)) {
      page(res, 401, `Open this port with a link from Kodel: kodel port link ${id}.`);
      return;
    }
    if ((req.headers.upgrade ?? "") !== "") {
      page(res, 501, "A connection upgrade (WebSocket) is not forwarded yet.");
      return;
    }
    const last = checked.get(id);
    if (last === undefined || now() - last > CHECK_MS) {
      const target = forwardTarget(options.stateBase, record.workspace, record.port, options.probe);
      if (!target.ok) {
        checked.delete(id);
        await markForwardDead(options.stateBase, id, target.reason);
        page(res, 502, `The program of this port is gone: ${target.reason}.`);
        return;
      }
      checked.set(id, now());
    }
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    const kept = cookies.filter(([name]) => name !== FORWARD_COOKIE && name !== DEVICE_COOKIE);
    if (kept.length > 0) headers.cookie = kept.map(([n, v]) => `${n}=${v}`).join("; ");
    headers.host = `localhost:${record.port}`;
    // A program on `localhost` may listen on IPv4 or IPv6 only: the other is tried when the first refuses.
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readAll(req);
    const tryAt = (address: string, last: boolean) =>
      new Promise<void>((resolve) => {
        const upstream = httpRequest(
          {
            host: address,
            port: record.port,
            method: req.method,
            path: req.url ?? "/",
            headers,
          },
          (answer) => {
            const out: Record<string, string | string[]> = {};
            for (const [key, value] of Object.entries(answer.headers)) {
              if (value === undefined) continue;
              const lower = key.toLowerCase();
              if (
                lower === "connection" ||
                lower === "keep-alive" ||
                lower === "transfer-encoding"
              ) {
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
        upstream.once("error", (error: NodeJS.ErrnoException) => {
          if (!last && error.code === "ECONNREFUSED" && !res.headersSent) {
            void tryAt("::1", true).then(resolve);
            return;
          }
          checked.delete(id);
          if (!res.headersSent) page(res, 502, "The program of this port does not answer.");
          else res.destroy();
          resolve();
        });
        upstream.end(body);
      });
    await tryAt("127.0.0.1", false);
  };

  return { handle };
}
