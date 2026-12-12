/**
 * Review 2026-12-11, component cli-web: the gaps the review found in the node's web server. A stream of a manager
 * conversation or of a plugin's session after its device is revoked, the voice upgrade (which Bun never emits on
 * its own, so the event is emitted here by hand on a socket that is a plain stream), a `{name}` of an address that
 * decodes to a path, and the refusals of every route whatever its parameters say.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Duplex } from "node:stream";
import { LocalPipelineHost } from "@kodel-ai/local";
import type { VoiceEngine } from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../src/manager-service";
import type { NodeVoice } from "../src/voice/node-voice";
import { demoApi } from "../src/web/command";
import type { NodeConnectors } from "../src/web/connectors";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  type Handler,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import type { NodeWebSource } from "../src/web/node-web";
import { webPipelines } from "../src/web/pipelines";
import type { NodePluginDev } from "../src/web/plugin-dev";
import type { NodePlugins } from "../src/web/plugins";
import {
  matchRoute,
  pathLikeParam,
  routeKey,
  SCOPE,
  STREAM_ROUTES,
  TUNNEL_ROUTES,
  UPGRADE_ROUTES,
} from "../src/web/scope";
import { startWebServer, type WebServer } from "../src/web/server";
import { TokenStore } from "../src/web/tokens";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-web-review-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createNetServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the review's socket tests: ${loopback}`);
const portTest = test.skipIf(loopback !== undefined);

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const json = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

function request(
  method: string,
  path: string,
  options: {
    cookie?: string;
    body?: unknown;
    origin?: string;
    headers?: Record<string, string>;
  } = {},
): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  const headers: WebRequest["headers"] = { host: HOST, ...options.headers };
  if (options.cookie !== undefined) headers.cookie = `${COOKIE}=${options.cookie}`;
  if (method !== "GET") {
    headers.origin = options.origin ?? `http://${HOST}`;
    headers["content-type"] = "application/json";
  }
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    body: JSON.stringify(options.body ?? {}),
    ip: "10.0.0.1",
  };
}

/** A stream of a conversation that stays open until it is closed, and counts its closes. */
function openStream() {
  const state = { closed: 0, ended: undefined as (() => void) | undefined };
  const stream = {
    manager: { id: "m_1", title: "a conversation", state: "running" },
    onEvent: () => undefined,
    onEnd: (listener: () => void) => {
      state.ended = listener;
    },
    close: () => {
      state.closed++;
    },
  };
  return { state, stream };
}

const unused = (what: string) => async () => {
  throw new Error(`${what} is not used by this test`);
};

/** A manager service that only opens streams: every other call fails the test. */
function fakeManagers(events: () => ReturnType<typeof openStream>["stream"]): ManagerService {
  return {
    engines: unused("engines"),
    list: async () => [],
    get: unused("get"),
    start: unused("start"),
    send: unused("send"),
    setModel: unused("setModel"),
    setEffort: unused("setEffort"),
    setOptions: unused("setOptions"),
    interrupt: unused("interrupt"),
    stop: unused("stop"),
    note: unused("note"),
    events: async () => events() as unknown as Awaited<ReturnType<ManagerService["events"]>>,
  };
}

/** A port whose every call is written down and answered `ok`: what reached it past the handler's checks. */
function recorder<T extends object>(calls: string[], name: string): T {
  return new Proxy(
    {},
    {
      // What a test set on the port itself (a stream to open) is kept; every other call is written down.
      get: (target, key) =>
        Reflect.has(target, key)
          ? Reflect.get(target, key)
          : typeof key === "string"
            ? async (...args: unknown[]) => {
                calls.push(`${name}.${key}(${args.map((a) => JSON.stringify(a)).join(", ")})`);
                return { ok: true };
              }
            : undefined,
    },
  ) as T;
}

async function pairedDevice(devices: DeviceStore) {
  const redeemed = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  if (!redeemed) throw new Error("no pairing");
  return { id: redeemed.device.id, credential: redeemed.credential };
}

describe("review cli-web: streams outlive no revoke", () => {
  async function served(extra: Partial<NodeWebSource>) {
    const devices = new DeviceStore(join(dir, "web"));
    const source: NodeWebSource = { ...sourceOf([{ api: await demoApi(Date.now()) }]), ...extra };
    const handler = createHandler({
      source,
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
    });
    const web = startWebServer({ handler, source, pollMs: 30, keepAliveMs: 30 });
    await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", () => resolve()));
    const address = web.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const device = await pairedDevice(devices);
    return {
      web,
      base: `http://127.0.0.1:${port}`,
      devices,
      device,
      cookie: `${COOKIE}=${device.credential}`,
    };
  }

  /** Reads a stream until `until` holds, it ends, or `ms` pass. */
  async function readUntil(res: Response, until: (text: string) => boolean, ms = 3_000) {
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no stream");
    const decoder = new TextDecoder();
    let text = "";
    const end = Date.now() + ms;
    try {
      while (!until(text) && Date.now() < end) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<undefined>((r) =>
            setTimeout(() => r(undefined), Math.max(1, end - Date.now())),
          ),
        ]);
        if (chunk === undefined) break;
        if (chunk.done) return { text, ended: true };
        text += decoder.decode(chunk.value, { stream: true });
      }
      return { text, ended: false };
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  portTest("review_node_events_stream_ends_once_its_device_is_revoked", async () => {
    const n = await served({});
    try {
      const res = await fetch(`${n.base}/v1/events`, { headers: { cookie: n.cookie } });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("no stream");
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("retry:");
      expect(await n.devices.revoke(n.device.id)).toBe(true);
      const end = Date.now() + 3_000;
      let done = false;
      while (!done && Date.now() < end) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<undefined>((r) => setTimeout(() => r(undefined), 3_000)),
        ]);
        if (chunk === undefined) break;
        done = chunk.done;
      }
      expect(done).toBe(true);
    } finally {
      await n.web.close(100);
    }
  });

  portTest("review_manager_and_plugin_dev_streams_refuse_an_unpaired_caller", async () => {
    const managers = fakeManagers(() => openStream().stream);
    const pluginDev = recorder<NodePluginDev>([], "pluginDev");
    pluginDev.sessions = async () => managers;
    const n = await served({ managers: () => managers, pluginDev: () => pluginDev });
    try {
      for (const path of [
        "/v1/managers/m_1/events",
        "/v1/node/plugins/dev/weather/sessions/s_1/events",
      ]) {
        const none = await fetch(`${n.base}${path}`);
        expect([path, none.status]).toEqual([path, 401]);
        await none.body?.cancel();
        const { token } = await new TokenStore(join(dir, "web")).add({
          name: "laptop",
          rights: "all",
          projects: "all",
        });
        const bearer = await fetch(`${n.base}${path}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect([path, bearer.status]).toEqual([path, 401]);
        await bearer.body?.cancel();
      }
    } finally {
      await n.web.close(100);
    }
  });

  portTest("review_manager_events_stream_ends_once_its_device_is_revoked", async () => {
    const opened = openStream();
    const n = await served({ managers: () => fakeManagers(() => opened.stream) });
    try {
      const res = await fetch(`${n.base}/v1/managers/m_1/events`, {
        headers: { cookie: n.cookie },
      });
      expect(res.status).toBe(200);
      expect(await n.devices.revoke(n.device.id)).toBe(true);
      const read = await readUntil(res, () => false, 1_500);
      expect(read.text).toContain("event: agent");
      expect(read.ended).toBe(true);
      expect(opened.state.closed).toBeGreaterThan(0);
    } finally {
      await n.web.close(100);
    }
  });

  portTest("review_plugin_dev_events_stream_ends_once_its_device_is_revoked", async () => {
    const opened = openStream();
    const managers = fakeManagers(() => opened.stream);
    const pluginDev = recorder<NodePluginDev>([], "pluginDev");
    pluginDev.sessions = async () => managers;
    const n = await served({ pluginDev: () => pluginDev });
    try {
      const res = await fetch(`${n.base}/v1/node/plugins/dev/weather/sessions/s_1/events`, {
        headers: { cookie: n.cookie },
      });
      expect(res.status).toBe(200);
      expect(await n.devices.revoke(n.device.id)).toBe(true);
      const read = await readUntil(res, () => false, 1_500);
      expect(read.text).toContain("event: agent");
      expect(read.ended).toBe(true);
      expect(opened.state.closed).toBeGreaterThan(0);
    } finally {
      await n.web.close(100);
    }
  });

  portTest("review_a_stream_whose_client_left_while_it_opened_is_closed", async () => {
    const opened = openStream();
    let entered: () => void = () => undefined;
    const inOpen = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const managers = fakeManagers(() => opened.stream);
    managers.events = async () => {
      entered();
      await held;
      return opened.stream as unknown as Awaited<ReturnType<ManagerService["events"]>>;
    };
    const n = await served({ managers: () => managers });
    try {
      const abort = new AbortController();
      const asked = fetch(`${n.base}/v1/managers/m_1/events`, {
        headers: { cookie: n.cookie },
        signal: abort.signal,
      }).catch(() => undefined);
      await inOpen;
      abort.abort();
      await asked;
      await new Promise((r) => setTimeout(r, 100));
      release();
      // Opened for a client that is gone, the stream is closed at once instead of being read for nobody.
      expect(await eventually(() => opened.state.closed > 0)).toBe(true);
    } finally {
      release();
      await n.web.close(100);
    }
  });

  portTest("review_a_plain_get_of_a_voice_route_is_told_to_upgrade", async () => {
    const n = await served({});
    try {
      for (const path of ["/v1/voice", "/v1/managers/m_1/voice"]) {
        const res = await fetch(`${n.base}${path}`, { headers: { cookie: n.cookie } });
        expect([path, res.status]).toEqual([path, 426]);
        expect(((await res.json()) as { code: string }).code).toBe("upgrade_required");
      }
    } finally {
      await n.web.close(100);
    }
  });
});

/** A socket that is only a stream: what the server writes to it is kept, and it can be made to fail. */
class FakeSocket extends Duplex {
  written = "";
  chunks: Buffer[] = [];
  remoteAddress = "127.0.0.1";
  override _read(): void {}
  override _write(chunk: Buffer, _enc: BufferEncoding, done: (error?: Error | null) => void) {
    this.written += chunk.toString();
    this.chunks.push(Buffer.from(chunk));
    done();
  }
}

/** Waits until `until` holds, up to `ms`. */
async function eventually(until: () => boolean, ms = 2_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  return until();
}

describe("review cli-web: the voice upgrade (emitted by hand: Bun has no upgrade event)", () => {
  async function voiceServer(
    options: {
      voice?: boolean;
      hostAllowed?: (host: string | undefined) => boolean;
      gate?: (inner: Handler["gate"]) => Handler["gate"];
      /** The engine of a voice that is set up; without it the node's voice says none is. */
      engine?: VoiceEngine;
      keepAliveMs?: number;
    } = {},
  ) {
    const devices = new DeviceStore(join(dir, "web"));
    const base = sourceOf([{ api: await demoApi(Date.now()) }]);
    const { engine } = options;
    const source: NodeWebSource =
      options.voice || engine !== undefined
        ? {
            ...base,
            managers: () => fakeManagers(() => openStream().stream),
            voice: () =>
              ({
                active: async () =>
                  engine === undefined
                    ? { ok: false, message: "No voice provider is set up." }
                    : {
                        ok: true,
                        voice: { provider: "fake", engine, settings: { record: false } },
                      },
              }) as unknown as NodeVoice,
          }
        : base;
    const inner = createHandler({
      source,
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
    });
    const handler: Handler = {
      ...inner,
      gate: options.gate ? options.gate(inner.gate) : inner.gate,
    };
    const web = startWebServer({
      handler,
      source,
      keepAliveMs: options.keepAliveMs ?? 60_000,
      ...(options.hostAllowed === undefined ? {} : { hostAllowed: options.hostAllowed }),
    });
    const device = await pairedDevice(devices);
    return { web, devices, device, cookie: `${COOKIE}=${device.credential}` };
  }

  const upgradeHeaders = (extra: Record<string, string> = {}) => ({
    host: HOST,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    ...extra,
  });

  /** Emits an upgrade of `path` on the server and waits until the socket is ended or destroyed. */
  async function upgrade(web: WebServer, path: string, headers: Record<string, string>) {
    const socket = new FakeSocket();
    const req = {
      method: "GET",
      url: path,
      headers,
      socket: socket as unknown as Socket,
    } as unknown as IncomingMessage;
    const finished = new Promise<void>((resolve) => {
      socket.once("finish", () => resolve());
      socket.once("close", () => resolve());
    });
    web.server.emit("upgrade", req, socket, Buffer.alloc(0));
    await Promise.race([finished, new Promise((r) => setTimeout(r, 2_000))]);
    return socket;
  }

  test("review_voice_upgrade_without_a_device_is_refused_with_401", async () => {
    const { web } = await voiceServer({ voice: true });
    try {
      const socket = await upgrade(web, "/v1/voice", upgradeHeaders({ origin: `http://${HOST}` }));
      expect(socket.written).toStartWith("HTTP/1.1 401");
      expect(socket.written).toContain('"not_paired"');
      expect(socket.written).not.toContain("101 Switching");
    } finally {
      await web.close(50);
    }
  });

  test("review_voice_upgrade_from_another_sites_page_is_refused_with_403", async () => {
    const { web, cookie } = await voiceServer({ voice: true });
    try {
      for (const path of ["/v1/voice", "/v1/managers/m_1/voice"]) {
        const foreign = await upgrade(
          web,
          path,
          upgradeHeaders({ cookie, origin: "https://evil.example" }),
        );
        expect([path, foreign.written.slice(0, 12)]).toEqual([path, "HTTP/1.1 403"]);
        expect(foreign.written).toContain('"foreign_origin"');
        // A page sends an Origin on every WebSocket: one that sends none is not let in with a cookie alone either.
        const none = await upgrade(web, path, upgradeHeaders({ cookie }));
        expect([path, none.written.slice(0, 12)]).toEqual([path, "HTTP/1.1 403"]);
      }
    } finally {
      await web.close(50);
    }
  });

  test("review_voice_upgrade_with_an_mcp_token_is_refused", async () => {
    const { web } = await voiceServer({ voice: true });
    try {
      const { token } = await new TokenStore(join(dir, "web")).add({
        name: "laptop",
        rights: "all",
        projects: "all",
      });
      const socket = await upgrade(
        web,
        "/v1/voice",
        upgradeHeaders({ authorization: `Bearer ${token}` }),
      );
      expect(socket.written).toStartWith("HTTP/1.1 401");
      expect(socket.written).not.toContain("101 Switching");
    } finally {
      await web.close(50);
    }
  });

  test("review_voice_upgrade_without_a_websocket_key_is_told_426", async () => {
    const { web, cookie } = await voiceServer({ voice: true });
    try {
      const { "sec-websocket-key": _key, ...rest } = upgradeHeaders({
        cookie,
        origin: `http://${HOST}`,
      });
      const socket = await upgrade(web, "/v1/voice", rest);
      expect(socket.written).toStartWith("HTTP/1.1 426");
    } finally {
      await web.close(50);
    }
  });

  test("review_voice_upgrade_on_a_node_without_a_voice_is_503_after_the_device_check", async () => {
    const { web, cookie } = await voiceServer({ voice: false });
    try {
      const anonymous = await upgrade(
        web,
        "/v1/voice",
        upgradeHeaders({ origin: `http://${HOST}` }),
      );
      expect(anonymous.written).toStartWith("HTTP/1.1 401");
      const paired = await upgrade(
        web,
        "/v1/voice",
        upgradeHeaders({ cookie, origin: `http://${HOST}` }),
      );
      expect(paired.written).toStartWith("HTTP/1.1 503");
      expect(paired.written).toContain('"no_voice"');
    } finally {
      await web.close(50);
    }
    const off = await voiceServer({ voice: true });
    try {
      const paired = await upgrade(
        off.web,
        "/v1/voice",
        upgradeHeaders({ cookie: off.cookie, origin: `http://${HOST}` }),
      );
      expect(paired.written).toStartWith("HTTP/1.1 503");
      expect(paired.written).toContain("No voice provider is set up.");
    } finally {
      await off.web.close(50);
    }
  });

  test("review_voice_upgrade_to_a_host_the_node_does_not_answer_is_dropped_unanswered", async () => {
    const { web, cookie } = await voiceServer({ voice: true, hostAllowed: () => false });
    try {
      const socket = await upgrade(
        web,
        "/v1/voice",
        upgradeHeaders({ cookie, origin: `http://${HOST}` }),
      );
      expect(socket.destroyed).toBe(true);
      expect(socket.written).toBe("");
    } finally {
      await web.close(50);
    }
  });

  test("review_an_upgrade_of_a_path_that_is_no_websocket_is_dropped", async () => {
    const { web, cookie } = await voiceServer({ voice: true });
    try {
      for (const path of ["/v1/projects", "/v1/events", "/v1/managers/m_1/events", "/nope"]) {
        const socket = await upgrade(
          web,
          path,
          upgradeHeaders({ cookie, origin: `http://${HOST}` }),
        );
        expect([path, socket.destroyed]).toEqual([path, true]);
        expect([path, socket.written]).toEqual([path, ""]);
      }
    } finally {
      await web.close(50);
    }
  });

  test("review_a_talk_ends_once_its_device_is_revoked", async () => {
    let sessions = 0;
    let closed = 0;
    const engine: VoiceEngine = {
      id: "fake",
      model: "fake-1",
      open: async () => {
        sessions += 1;
        return {
          sendAudio: () => undefined,
          toolResult: () => undefined,
          onEvent: () => undefined,
          close: () => {
            closed += 1;
          },
        };
      },
    };
    const { web, devices, device, cookie } = await voiceServer({ engine, keepAliveMs: 20 });
    try {
      const socket = new FakeSocket();
      const req = {
        method: "GET",
        url: "/v1/voice",
        headers: upgradeHeaders({ cookie, origin: `http://${HOST}` }),
        socket: socket as unknown as Socket,
      } as unknown as IncomingMessage;
      web.server.emit("upgrade", req, socket, Buffer.alloc(0));
      expect(await eventually(() => socket.written.includes('"type":"ready"'))).toBe(true);
      expect(socket.written).toStartWith("HTTP/1.1 101");
      expect([sessions, closed]).toEqual([1, 0]);
      expect(await devices.revoke(device.id)).toBe(true);
      // The next ping finds the device gone: the talk is closed with 1008 and its session with the provider ends.
      expect(await eventually(() => closed === 1)).toBe(true);
      const last = socket.chunks.at(-1) ?? Buffer.alloc(0);
      expect(last[0]).toBe(0x88);
      expect(last.readUInt16BE(2)).toBe(1008);
    } finally {
      await web.close(50);
    }
  });

  test("review_voice_upgrade_survives_a_socket_error_while_the_device_is_checked", async () => {
    let entered: () => void = () => undefined;
    const inGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let checked: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      checked = resolve;
    });
    const { web } = await voiceServer({
      voice: true,
      gate: (inner) => async (r) => {
        entered();
        await held;
        try {
          return await inner(r);
        } finally {
          checked();
        }
      },
    });
    try {
      const socket = new FakeSocket();
      const req = {
        method: "GET",
        url: "/v1/voice",
        headers: upgradeHeaders({ origin: `http://${HOST}` }),
        socket: socket as unknown as Socket,
      } as unknown as IncomingMessage;
      web.server.emit("upgrade", req, socket, Buffer.alloc(0));
      await inGate;
      // The client resets the connection while the node checks the device: node:http no longer listens for this.
      expect(() => socket.emit("error", new Error("read ECONNRESET"))).not.toThrow();
      expect(socket.destroyed).toBe(true);
      release();
      await done;
      await new Promise((r) => setImmediate(r));
      // Nobody is there to be answered, and no talk is opened for nobody.
      expect(socket.written).toBe("");
    } finally {
      release();
      await web.close(50);
    }
  });
});

describe("review cli-web: every route's refusals, whatever its parameters say", () => {
  /** Every `{param}` of a route as a value that decodes to a path out of its folder. */
  const hostile = (pattern: string) =>
    pattern.replace(/\{[a-z]+\}/g, (m) =>
      m === "{id}" ? "a" : encodeURIComponent("../../etc/passwd"),
    );

  test("review_match_route_decodes_a_param_to_a_path_the_routes_must_check", () => {
    const match = matchRoute("GET", `/v1/projects/a/pipelines/${encodeURIComponent("../../x")}`);
    expect(match).toMatchObject({
      found: true,
      key: "GET /v1/projects/{id}/pipelines/{name}",
      params: { id: "a", name: "../../x" },
    });
    // An encoding that does not decode is no value at all: nothing is matched with it.
    expect(matchRoute("GET", "/v1/projects/a/pipelines/%E0%A4%A")).toEqual({
      found: false,
      status: 404,
    });
  });

  test("review_every_device_route_refuses_a_token_and_no_credential_with_any_param", async () => {
    const devices = new DeviceStore(join(dir, "web"));
    const handler = createHandler({
      source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
    });
    const { credential } = await pairedDevice(devices);
    const token = (
      await new TokenStore(join(dir, "web")).add({ name: "x", rights: "all", projects: "all" })
    ).token;
    const routes = SCOPE.filter((r) => r.auth === "device");
    expect(routes.length).toBeGreaterThan(100);
    const body = { text: "hi", reason: "a long enough reason", flow: 1, title: "t" };
    for (const route of routes) {
      const key = routeKey(route);
      if (STREAM_ROUTES.has(key) || TUNNEL_ROUTES.has(key) || UPGRADE_ROUTES.has(key)) continue;
      const path = hostile(route.path);
      const bare = await handler.handle(request(route.method, path, { body }));
      expect([key, bare.status]).toEqual([key, 401]);
      const bearer = await handler.handle(
        request(route.method, path, { body, headers: { authorization: `Bearer ${token}` } }),
      );
      expect([key, bearer.status]).toEqual([key, 401]);
      if (route.method !== "GET") {
        const foreign = await handler.handle(
          request(route.method, path, { body, cookie: credential, origin: "https://evil.example" }),
        );
        expect([key, foreign.status]).toEqual([key, 403]);
      }
    }
  });

  test("review_a_param_that_is_a_path_never_reaches_the_plugin_connector_voice_or_dev_ports", async () => {
    const devices = new DeviceStore(join(dir, "web"));
    const calls: string[] = [];
    const pluginDev = recorder<NodePluginDev>(calls, "pluginDev");
    const source: NodeWebSource = {
      ...sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
      pluginDev: () => pluginDev,
    };
    const handler = createHandler({
      source,
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
      plugins: recorder<NodePlugins>(calls, "plugins"),
      connectors: recorder<NodeConnectors>(calls, "connectors"),
      voice: recorder<NodeVoice>(calls, "voice"),
    });
    const { credential } = await pairedDevice(devices);
    const checked = ["{plugin}", "{connector}", "{provider}", "{proposal}", "{source}"];
    const routes = SCOPE.filter(
      (r) =>
        r.auth === "device" &&
        !STREAM_ROUTES.has(routeKey(r)) &&
        (checked.some((p) => r.path.includes(p)) || r.path.endsWith("/secrets/{name}")),
    );
    expect(routes.length).toBeGreaterThan(30);
    const body = {
      text: "hi",
      hashes: { tree: "0".repeat(64) },
      tools: ["a"],
      version: 1,
      shown: "x",
      options: {},
    };
    for (const route of routes) {
      const key = routeKey(route);
      for (const value of ["../../etc/passwd", "..", "a/b", "x\u0000y"]) {
        const path = route.path.replace(/\{[a-z]+\}/g, (m) =>
          m === "{id}" ? "a" : m === "{session}" ? "s_1" : encodeURIComponent(value),
        );
        const answer = await handler.handle(
          request(route.method, path, { body, cookie: credential }),
        );
        // A `..` is resolved by the URL itself and may land on another route (`/v1/node/connectors/../manager` is
        // `/v1/node/manager`): any refusal will do there; the ports' calls are checked below.
        if (value === "..") expect([key, answer.status >= 400]).toEqual([key, true]);
        else expect([key, value, answer.status]).toEqual([key, value, 404]);
      }
    }
    expect(calls).toEqual([]);
    // The control: the same routes with a well-formed name do reach the ports, so the 404s above are the name check.
    for (const route of routes) {
      const path = route.path.replace(/\{[a-z]+\}/g, (m) =>
        m === "{id}" ? "a" : m === "{session}" ? "s_1" : "weather",
      );
      await handler.handle(request(route.method, path, { body, cookie: credential }));
    }
    for (const port of ["plugins.", "connectors.", "voice.", "pluginDev."]) {
      expect([port, calls.some((c) => c.startsWith(port))]).toEqual([port, true]);
    }
  });
});

describe("review cli-web: a project that does not open", () => {
  test("review_plugins_secrets_and_grants_of_a_registered_project_that_is_not_open_reach_their_ports", async () => {
    const devices = new DeviceStore(join(dir, "web"));
    const calls: string[] = [];
    // The node serves `a`; `b` is in its registry but its runtime did not open (a broken plugin, say).
    const handler = createHandler({
      source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
      plugins: recorder<NodePlugins>(calls, "plugins"),
      connectors: recorder<NodeConnectors>(calls, "connectors"),
    });
    const { credential } = await pairedDevice(devices);
    const asked = [
      ["GET", "/v1/projects/b/plugins", "plugins.list"],
      ["POST", "/v1/projects/b/plugins/weather/untrust", "plugins.untrust"],
      ["GET", "/v1/projects/b/secrets", "plugins.secrets"],
      ["GET", "/v1/projects/b/connectors", "connectors."],
      ["DELETE", "/v1/projects/b/connectors/weather/grant", "connectors."],
    ] as const;
    for (const [method, path, port] of asked) {
      calls.length = 0;
      const answer = await handler.handle(request(method, path, { cookie: credential }));
      expect([path, answer.status]).toEqual([path, 200]);
      expect([path, calls.some((c) => c.startsWith(port) && c.includes('"b"'))]).toEqual([
        path,
        true,
      ]);
    }
    // The routes of the project's runtime still need it open.
    const runs = await handler.handle(
      request("GET", "/v1/projects/b/runs", { cookie: credential }),
    );
    expect(runs.status).toBe(404);
    expect(json(runs).code).toBe("unknown_project");
  });
});

describe("review cli-web: a pipeline's name in the address stays in the pipelines' folder", () => {
  const pipeline = (name: string) =>
    [
      "version: 1",
      `name: ${name}`,
      "nodes:",
      "  - slug: write",
      "    kind: agent",
      "    prompt: write it",
      "",
    ].join("\n");

  async function pipelinesNode() {
    const root = join(dir, "project");
    const state = join(dir, "state");
    await mkdir(join(root, ".kodel"), { recursive: true });
    await mkdir(state, { recursive: true });
    await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
    const host = new LocalPipelineHost({
      root,
      heartbeatMs: 0,
      environment: { ...process.env, KODEL_STATE_DIR: state },
    });
    const api: WebApi = { ...(await demoApi(Date.now())), pipelines: webPipelines(host) };
    const devices = new DeviceStore(join(dir, "web"));
    const handler = createHandler({
      source: sourceOf([{ api }]),
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
    });
    const { credential } = await pairedDevice(devices);
    const call = (method: string, rest: string, body?: unknown) =>
      handler.handle(request(method, at(api.project, rest), { cookie: credential, body }));
    expect(json(await call("POST", "/pipelines", { yaml: pipeline("review") }))).toMatchObject({
      ok: true,
    });
    return { host, call };
  }

  /** The folder the versions of `review` are kept in: found on disk, not assumed. */
  async function versionsOfReview(folder: string): Promise<string> {
    for (const name of ["pipeline-versions", "versions", ".versions"]) {
      const candidate = join(folder, name, "review");
      if (
        await stat(candidate).then(
          () => true,
          () => false,
        )
      )
        return candidate;
    }
    throw new Error(`no versions folder of review under ${folder}`);
  }

  test("review_a_pipeline_name_that_is_a_path_reads_no_pipeline", async () => {
    const { call } = await pipelinesNode();
    expect((await call("GET", "/pipelines/review")).status).toBe(200);
    for (const name of ["../review", "..%2Freview", "../../etc/passwd", "review/../review"]) {
      const answer = await call("GET", `/pipelines/${encodeURIComponent(name)}`);
      expect([name, answer.status]).toEqual([name, 404]);
    }
  });

  test("review_a_proposal_name_that_is_a_path_removes_nothing_outside_the_proposals", async () => {
    const { call } = await pipelinesNode();
    const bait = join(dir, "bait.json");
    await writeFile(bait, "{}");
    // Enough `..` to climb to the root from any proposals folder, then down to the bait: `<name>.json` is the bait.
    const deep = `${"../".repeat(40)}${bait.slice(1, -".json".length)}`;
    expect(join(dir, "any", "depth", `${deep}.json`)).toBe(bait);
    const read = await call("GET", `/proposals/${encodeURIComponent(deep)}`);
    expect(read.status).not.toBe(200);
    const discard = await call("POST", `/proposals/${encodeURIComponent(deep)}/discard`);
    expect(discard.status).not.toBe(200);
    const accept = await call("POST", `/proposals/${encodeURIComponent(deep)}/accept`, {
      hash: "0".repeat(64),
    });
    expect(accept.status).not.toBe(200);
    expect(await readFile(bait, "utf8")).toBe("{}");
  });

  test("review_a_pipeline_version_is_read_by_its_number_only", async () => {
    const { call } = await pipelinesNode();
    expect((await call("GET", "/pipelines/review/versions/1")).status).toBe(200);
    for (const n of ["0", "-1", "1.5", "x"]) {
      expect([n, (await call("GET", `/pipelines/review/versions/${n}`)).status]).toEqual([n, 404]);
    }
  });

  test("review_a_pipeline_version_name_that_is_a_path_reads_nothing_outside", async () => {
    const { host, call } = await pipelinesNode();
    const kept = await versionsOfReview((await host.pipelinePlace()).folder);
    const outside = join(dir, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "1.yaml"), "not a pipeline: OUTSIDE-TEXT\n");
    // From the folder of one pipeline's versions to a folder of the same depth that is not one.
    const name = relative(join(kept, ".."), outside);
    expect(name).toContain("..");
    const answer = await call("GET", `/pipelines/${encodeURIComponent(name)}/versions/1`);
    expect(String(answer.body)).not.toContain("OUTSIDE-TEXT");
    expect(answer.status).toBe(404);
  });

  test("review_a_pipeline_name_that_is_a_path_never_reaches_the_host", async () => {
    // The web layer refuses such a name itself, whatever the store under it checks.
    const calls: string[] = [];
    const host = new Proxy(
      {},
      {
        get:
          (_target, key) =>
          async (...args: unknown[]) => {
            calls.push(`${String(key)} ${JSON.stringify(args)}`);
            return undefined;
          },
      },
    ) as unknown as LocalPipelineHost;
    const pipelines = webPipelines(host);
    for (const name of [".", "..", "../review", "a/b", "a\\b", "dev\u0000", "dev\n"]) {
      expect(pathLikeParam(name)).toBe(true);
      expect(await pipelines.get(name)).toBeUndefined();
      expect(await pipelines.version(name, 1)).toBeUndefined();
      expect(await pipelines.proposal(name)).toBeUndefined();
      expect((await pipelines.accept(name, "0".repeat(64))).ok).toBe(false);
      expect(await pipelines.discard(name)).toBe(false);
    }
    expect(calls).toEqual([]);
    for (const name of ["dev", "dev.v2", "..dev", "my-pipeline_1"]) {
      expect([name, pathLikeParam(name)]).toEqual([name, false]);
    }
  });
});
