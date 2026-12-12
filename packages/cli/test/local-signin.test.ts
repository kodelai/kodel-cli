/**
 * The local sign-in of the node (`<state base>/run/node.sock`): a request that comes in at the unix socket passes
 * as the device `local`, with no cookie and no `Origin`; the manager's endpoint and the pairing are closed there;
 * what a person does over it is named `local` in the audit and in the history; a request at the TCP address is
 * never local. The rules are tested on the handler, with no port; what needs a unix socket (the server, the
 * streams, the file) is skipped, with its reason printed, where none can be bound (`KODEL_REQUIRE_SOCKET=1` makes
 * the skip a failure).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindNodeSocket, nodeSocketPlace } from "@kodel-ai/local";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  HANDLED,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { demoNodeSource, startNodeWeb } from "../src/web/node-web";
import { routeKey, SCOPE, STREAM_ROUTES } from "../src/web/scope";
import { startWebServer } from "../src/web/server";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-local-signin-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

/** What a project's API was made to write, and through which door. */
interface Seen {
  done: string[];
  decideSource: (string | undefined)[];
  cancelSource: (string | undefined)[];
  startVia: (string | undefined)[];
  stopVia: (string | undefined)[];
}

async function fakeApi(project: string, seen: Seen): Promise<WebApi> {
  const base = await demoApi(Date.now());
  return {
    ...base,
    source: "project",
    project,
    sessions: async () => ({
      sessions: [
        {
          id: "r_1",
          title: "a run",
          pipeline: "dev",
          status: "running",
          step: "build",
          since: 0,
          steps: [],
          log: [],
        },
      ],
      proposals: 0,
    }),
    tasks: async () => ({
      status: "ready",
      rows: [{ key: "T-1", title: "a task", state: "todo", status: "todo", runCount: 0 }],
      more: false,
      problems: 0,
      todo: [],
      todoCut: false,
    }),
    task: async () => ({
      status: "ready",
      card: {
        key: "T-1",
        title: "a task",
        state: "todo",
        status: "todo",
        runs: [],
        body: "body",
        comments: [],
        subtasks: [],
      },
    }),
    addTaskComment: async (key) => {
      seen.done.push(`comment ${key}`);
    },
    createTask: async () => {
      seen.done.push("create");
      return { key: "T-2" };
    },
    addComment: async (runId) => {
      seen.done.push(`run comment ${runId}`);
    },
    deleteComment: async (runId) => {
      seen.done.push(`run uncomment ${runId}`);
    },
    check: async () => ({ ok: true, questions: ["Approve?"] }),
    decide: async (_runId, request) => {
      seen.decideSource.push(request.source);
      return { ok: true, message: "Approved." };
    },
    ask: async () => ({ turns: [] }),
    cancel: async (runId, _reason, source) => {
      seen.cancelSource.push(source);
      return {
        ok: true,
        run_id: runId,
        status: "canceled",
        noop: false,
        task: null,
        remove_commands: [],
        agents_left: [],
        notes: [],
      };
    },
    startTask: {
      check: async (_key, via) => {
        seen.startVia.push(via);
        return { ok: true, warnings: [], pipelines: ["dev"] } as never;
      },
      start: async (input) => {
        seen.startVia.push(input.via);
        return { status: "started", run_id: "r_9" } as never;
      },
    },
    stopAgent: async (_runId, via) => {
      seen.stopVia.push(via);
      return { status: "stopped", agent: "kw-r_1", run_id: "r_1", note: "ok" } as never;
    },
    agentSession: async () => ({
      id: "s-1",
      name: "kw-r_1",
      mode: "sdk",
      state: "running",
      capabilities: {} as never,
    }),
    agentInterrupt: async () => ({ ok: true }),
    agentSend: async () => ({ ok: true }),
  };
}

const newSeen = (): Seen => ({
  done: [],
  decideSource: [],
  cancelSource: [],
  startVia: [],
  stopVia: [],
});

async function node() {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const seen = newSeen();
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await fakeApi("a", seen) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  const device = (await devices.list())[0];
  return { handler, cookie, audit, seen, devices, deviceId: device?.id ?? "" };
}

function req(
  method: string,
  path: string,
  options: {
    cookie?: string;
    body?: unknown;
    origin?: string;
    local?: boolean;
    headers?: Record<string, string>;
    json?: boolean;
  } = {},
): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  const headers: WebRequest["headers"] = { host: HOST, ...options.headers };
  if (options.cookie !== undefined) headers.cookie = `${COOKIE}=${options.cookie}`;
  if (method !== "GET") {
    if (options.origin !== undefined) headers.origin = options.origin;
    else if (options.local !== true) headers.origin = `http://${HOST}`;
    if (options.json !== false) headers["content-type"] = "application/json";
  }
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    body: JSON.stringify(options.body ?? {}),
    ip: options.local === true ? "" : "10.0.0.1",
    ...(options.local === true ? { local: true as const } : {}),
  };
}

const local = (method: string, path: string, body?: unknown, extra = {}) =>
  req(method, path, { local: true, body, ...extra });

const pathOf = (pattern: string) =>
  pattern.replace("{id}", "a").replace("{run}", "r_1").replace("{key}", "T-1");

describe("lsok the handler on the local socket", () => {
  test("lsok_every_device_path_matches_a_device", async () => {
    const one = await node();
    const two = await node();
    const body = { text: "hi", reason: "a long enough reason", flow: 99, title: "t" };
    let compared = 0;
    for (const route of SCOPE) {
      const key = routeKey(route);
      if (route.auth !== "device" || !HANDLED.has(key)) continue;
      const path = pathOf(route.path);
      const query = route.path.endsWith("/diff") ? "?path=a.ts" : "";
      const viaDevice = await one.handler.handle(
        req(route.method, path + query, { cookie: one.cookie, body }),
      );
      const viaSocket = await two.handler.handle(local(route.method, path + query, body));
      expect([key, viaSocket.status]).toEqual([key, viaDevice.status]);
      const a = bodyOf(viaDevice);
      const b = bodyOf(viaSocket);
      // The one thing that is not the same is who is signed in.
      if (key === "GET /v1/node") {
        // Each node was made at its own millisecond.
        delete (a.node as Record<string, unknown>).started;
        delete (b.node as Record<string, unknown>).started;
      }
      if (key === "POST /v1/pair/code") {
        // Each call issues a code of its own, valid from its own millisecond.
        for (const answer of [a, b]) {
          delete answer.code;
          delete answer.expires_at;
        }
      }
      if (key === "GET /v1/projects/{id}/me") {
        expect(b.device).toEqual({ id: "local", name: "local", createdAt: 0 });
        delete a.device;
        delete b.device;
      }
      expect([key, b]).toEqual([key, a]);
      compared++;
    }
    expect(compared).toBeGreaterThanOrEqual(24);
    // Nothing the socket reaches is a route of the table that a device may not call.
    // The streams are served on the socket by the server itself, each with who called (`server.ts`).
    expect([...STREAM_ROUTES].sort()).toEqual([
      "GET /v1/events",
      "GET /v1/managers/{manager}/events",
      "GET /v1/node/plugins/dev/{plugin}/sessions/{session}/events",
      "GET /v1/projects/{id}/runs/{run}/agent/events",
      "GET /v1/projects/{id}/runs/{run}/feed/events",
      "GET /v1/projects/{id}/workers/{wid}/events",
    ]);
  });

  test("lsok_write_needs_json_ignores_origin", async () => {
    const { handler, seen } = await node();
    const path = at("a", "/runs/r_1/comments");
    const body = {
      node: "build",
      attempt: 1,
      location: "a.ts:1",
      description: "this is wrong",
    };
    // Not JSON: refused, on the socket as anywhere.
    const text = await handler.handle(local("POST", path, body, { json: false }));
    expect(text.status).toBe(415);
    // A page of another site, or none at all: both pass, because the socket is not a page.
    for (const origin of [undefined, "https://evil.example"]) {
      const answer = await handler.handle(
        local("POST", path, body, origin === undefined ? {} : { origin }),
      );
      expect([origin, answer.status]).toEqual([origin, 200]);
    }
    expect(seen.done).toEqual(["run comment r_1", "run comment r_1"]);
  });

  test("lsok_closes_mcp_and_pairing", async () => {
    const { handler, devices } = await node();
    const code = (await devices.createPairing()).code;
    const paired = await handler.handle(local("POST", "/v1/pair", { code, name: "x" }));
    expect([paired.status, bodyOf(paired).code]).toEqual([404, "not_found"]);
    // The code was not spent: the socket never redeemed it.
    expect(await devices.redeemPairing(code, "y")).toBeDefined();
    for (const route of SCOPE.filter((r) => r.auth === "token")) {
      for (const authorization of [undefined, "Bearer kodel_whatever"]) {
        const answer = await handler.handle(
          local(
            route.method,
            pathOf(route.path),
            {},
            authorization ? { headers: { authorization } } : {},
          ),
        );
        expect([route.path, answer.status, bodyOf(answer).code]).toEqual([
          route.path,
          401,
          "not_paired",
        ]);
      }
    }
  });

  test("lsok_tcp_without_cookie_is_still_401", async () => {
    const { handler, cookie } = await node();
    const forged = {
      "x-forwarded-for": "",
      forwarded: "for=local",
      "x-real-ip": "local",
      host: "local",
      "x-kodel-local": "1",
      local: "true",
    };
    for (const [method, path] of [
      ["GET", at("a", "/runs")],
      ["GET", "/v1/projects"],
      ["POST", at("a", "/tasks")],
    ] as const) {
      const bare = await handler.handle(req(method, path, { body: { title: "t" } }));
      expect([path, bare.status]).toEqual([path, 401]);
      const faked = await handler.handle(
        req(method, path, { body: { title: "t" }, headers: forged }),
      );
      // Never in: a GET has no cookie (401); a POST with a host that is not the page's is a foreign page (403).
      expect([path, faked.status === 401 || faked.status === 403]).toEqual([path, true]);
      // The foreign page is still refused before anything, with or without the forged headers.
      if (method === "POST") {
        const foreign = await handler.handle(
          req(method, path, {
            cookie,
            body: { title: "t" },
            origin: "https://evil.example",
            headers: forged,
          }),
        );
        expect(foreign.status).toBe(403);
      }
    }
    // The marker lives in the request the server made, never in what a client sends.
    const withEmptyPeer = await handler.handle({ ...req("GET", at("a", "/runs")), ip: "" });
    expect(withEmptyPeer.status).toBe(401);
  });

  test("lsok_actions_are_audited_as_local", async () => {
    const { handler, audit, cookie, deviceId } = await node();
    const act = async (r: WebRequest) => {
      const answer = await handler.handle(r);
      expect([r.method, r.path, answer.status]).toEqual([r.method, r.path, 200]);
      return bodyOf(answer);
    };
    const doEverything = async (
      make: (method: string, path: string, body: unknown) => WebRequest,
    ) => {
      await act(make("POST", at("a", "/tasks"), { title: "t" }));
      await act(make("POST", at("a", "/tasks/T-1/comments"), { text: "hi" }));
      await act(
        make("POST", at("a", "/runs/r_1/comments"), {
          node: "build",
          attempt: 1,
          location: "a.ts:1",
          description: "d",
        }),
      );
      await act(
        make("DELETE", at("a", "/runs/r_1/comments"), { node: "build", attempt: 1, index: 0 }),
      );
      const check = await act(
        make("POST", at("a", "/runs/r_1/decisions/check"), {
          ref: { kind: "gate", node: "build", attempt: 1 },
          decision: "approve",
        }),
      );
      await act(make("POST", at("a", "/runs/r_1/decisions"), { flow: check.flow }));
      const cancel = await act(
        make("POST", at("a", "/runs/r_1/cancel/check"), { reason: "a duplicate run" }),
      );
      await act(make("POST", at("a", "/runs/r_1/cancel/decide"), { flow: cancel.flow }));
      const start = await act(make("POST", at("a", "/tasks/T-1/start"), {}));
      await act(make("POST", at("a", "/tasks/T-1/start"), { flow: start.flow }));
      const stop = await act(make("POST", at("a", "/runs/r_1/agent/stop"), {}));
      await act(make("POST", at("a", "/runs/r_1/agent/stop"), { flow: stop.flow }));
      await act(make("POST", at("a", "/runs/r_1/agent/interrupt"), {}));
      await act(make("POST", at("a", "/runs/r_1/agent/send"), { text: "hello there" }));
    };
    await doEverything((m, p, b) => local(m, p, b));
    const localLines = audit.splice(0);
    expect(localLines.length).toBeGreaterThanOrEqual(10);
    for (const line of localLines) {
      expect(line).toMatch(/^local[ :]/);
      expect(line).not.toMatch(/device/);
    }
    expect(localLines).toContain("local: approve r_1 build#1: written");
    expect(localLines).toContain("local created task T-2");
    expect(localLines.some((l) => l.startsWith("local started T-1 (run r_9)"))).toBe(true);
    // A device's lines are what they were, byte for byte.
    await doEverything((m, p, b) => req(m, p, { cookie, body: b }));
    const deviceLines = audit.splice(0);
    expect(deviceLines).toContain(`device ${deviceId} "phone": approve r_1 build#1: written`);
    expect(deviceLines).toContain(`device ${deviceId} created task T-2`);
    expect(deviceLines.every((l) => l.startsWith(`device ${deviceId}`))).toBe(true);
    expect(deviceLines).toHaveLength(localLines.length);
  });

  test("lsok_source_reaches_the_api", async () => {
    const { handler, seen, cookie } = await node();
    const act = async (make: (m: string, p: string, b: unknown) => WebRequest) => {
      const check = bodyOf(
        await handler.handle(
          make("POST", at("a", "/runs/r_1/decisions/check"), {
            ref: { kind: "gate", node: "build", attempt: 1 },
            decision: "approve",
          }),
        ),
      );
      await handler.handle(make("POST", at("a", "/runs/r_1/decisions"), { flow: check.flow }));
      const cancel = bodyOf(
        await handler.handle(
          make("POST", at("a", "/runs/r_1/cancel/check"), { reason: "a duplicate run" }),
        ),
      );
      await handler.handle(make("POST", at("a", "/runs/r_1/cancel/decide"), { flow: cancel.flow }));
      const start = bodyOf(await handler.handle(make("POST", at("a", "/tasks/T-1/start"), {})));
      await handler.handle(make("POST", at("a", "/tasks/T-1/start"), { flow: start.flow }));
      const stop = bodyOf(await handler.handle(make("POST", at("a", "/runs/r_1/agent/stop"), {})));
      await handler.handle(make("POST", at("a", "/runs/r_1/agent/stop"), { flow: stop.flow }));
    };
    await act((m, p, b) => local(m, p, b));
    expect(seen.decideSource).toEqual(["local"]);
    expect(seen.cancelSource).toEqual(["local"]);
    expect(seen.startVia).toEqual(["local", "local"]);
    expect(seen.stopVia).toEqual(["local"]);
    await act((m, p, b) => req(m, p, { cookie, body: b }));
    expect(seen.decideSource).toEqual(["local", undefined]);
    expect(seen.cancelSource).toEqual(["local", undefined]);
    expect(seen.startVia).toEqual(["local", "local", "web", "web"]);
    expect(seen.stopVia).toEqual(["local", "web"]);
  });

  test("lsok_flow_is_not_a_devices_flow", async () => {
    const { handler, cookie, seen } = await node();
    const ref = { kind: "gate", node: "build", attempt: 1 };
    const checkedByDevice = bodyOf(
      await handler.handle(
        req("POST", at("a", "/runs/r_1/decisions/check"), {
          cookie,
          body: { ref, decision: "approve" },
        }),
      ),
    );
    const byLocal = await handler.handle(
      local("POST", at("a", "/runs/r_1/decisions"), { flow: checkedByDevice.flow }),
    );
    expect([byLocal.status, bodyOf(byLocal).code]).toEqual([409, "not_checked"]);
    const checkedByLocal = bodyOf(
      await handler.handle(
        local("POST", at("a", "/runs/r_1/decisions/check"), { ref, decision: "approve" }),
      ),
    );
    const byDevice = await handler.handle(
      req("POST", at("a", "/runs/r_1/decisions"), { cookie, body: { flow: checkedByLocal.flow } }),
    );
    expect([byDevice.status, bodyOf(byDevice).code]).toEqual([409, "not_checked"]);
    expect(seen.decideSource).toEqual([]);
    // Two local clients are one person to the node (an accepted risk, docs/daemon.md): one finishes the other's check.
    const again = bodyOf(
      await handler.handle(
        local("POST", at("a", "/runs/r_1/decisions/check"), { ref, decision: "approve" }),
      ),
    );
    const other = await handler.handle(
      local("POST", at("a", "/runs/r_1/decisions"), { flow: again.flow }),
    );
    expect(other.status).toBe(200);
    expect(seen.decideSource).toEqual(["local"]);
  });

  test("lsok_me_and_pairing_limit", async () => {
    const { handler, audit } = await node();
    const me = bodyOf(await handler.handle(local("GET", at("a", "/me"))));
    expect(me.device).toEqual({ id: "local", name: "local", createdAt: 0 });
    // Many requests at the socket's pairing path (an empty peer address) do not use up the network's tries.
    for (let i = 0; i < 60; i++) {
      await handler.handle(local("POST", "/v1/pair", { code: "wrong", name: "x" }));
    }
    const tcp = await handler.handle(
      req("POST", "/v1/pair", { body: { code: "wrong", name: "x" } }),
    );
    expect([tcp.status, bodyOf(tcp).code]).toEqual([403, "bad_code"]);
    expect(audit.filter((l) => l.includes("from "))).toEqual([]);
  });

  test("lsok_the_socket_reaches_the_pages_files_and_health", async () => {
    const { handler } = await node();
    for (const path of ["/", "/healthz", "/app.js"]) {
      expect((await handler.handle(local("GET", path))).status).toBe(200);
    }
  });
});

// ── a real unix socket ──────────────────────────────────────────────────────

/** A short folder that can be written: a unix socket's path is limited to about a hundred bytes. */
function shortDir(): string {
  const roots = ["/tmp", process.env.TMPDIR ?? ""].filter((r) => r !== "");
  for (const root of roots) {
    try {
      const made = mkdtempSync(join(root, "kls-"));
      if (Buffer.byteLength(join(made, "run", "node.sock")) <= 100) return made;
      rmSync(made, { recursive: true, force: true });
    } catch {
      // the next root
    }
  }
  throw new Error("no short folder that can be written");
}

const unixProbe = await new Promise<string | undefined>((resolve) => {
  let base: string;
  try {
    base = shortDir();
  } catch (error) {
    resolve(`a unix socket cannot be bound here (${(error as Error).message})`);
    return;
  }
  const probe = createNetServer();
  probe.once("error", (error) => {
    rmSync(base, { recursive: true, force: true });
    resolve(`a unix socket cannot be bound here (${error.message})`);
  });
  probe.listen(join(base, "p.sock"), () =>
    probe.close(() => {
      rmSync(base, { recursive: true, force: true });
      resolve(undefined);
    }),
  );
});
if (unixProbe !== undefined) {
  if (process.env.KODEL_REQUIRE_SOCKET === "1") throw new Error(unixProbe);
  console.log(`skipped: the local sign-in socket tests: ${unixProbe}`);
}
const socketTest = test.skipIf(unixProbe !== undefined);

/** One request at a unix socket, as a client of the desktop app would make it. */
function call(
  socketPath: string,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const text = options.body === undefined ? undefined : JSON.stringify(options.body);
    const r = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          ...(text === undefined ? {} : { "content-type": "application/json" }),
          ...options.headers,
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    r.on("error", reject);
    r.end(text);
  });
}

describe("lsok the unix socket of the node", () => {
  let base: string;
  beforeEach(() => {
    base = shortDir();
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  async function serve(options: { mcp?: boolean } = {}) {
    const devices = new DeviceStore(join(base, "web"));
    const audit: string[] = [];
    const seen = newSeen();
    const source = sourceOf([{ id: "a", api: await fakeApi("a", seen) }]);
    const handler = createHandler({
      source,
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: (line) => audit.push(line),
    });
    const web = startWebServer({
      handler,
      source,
      pollMs: 20,
      keepAliveMs: 1_000,
      ...(options.mcp
        ? {
            mcp: {
              tokens: { verify: async () => undefined, list: async () => [] } as never,
              enabled: async () => true,
              serverFor: async () => {
                throw new Error("no session is opened here");
              },
              originAllowed: () => true,
              audit: () => undefined,
            },
          }
        : {}),
    });
    const bound = await bindNodeSocket(web.localServer, { base });
    if (!bound.ok) throw new Error(bound.reason);
    return { web, bound, audit, seen };
  }

  socketTest("lsok_modes_and_foreign_dir", async () => {
    mkdirSync(join(base, "run"), { mode: 0o700 });
    const { web, bound } = await serve();
    try {
      expect(bound.path).toBe(nodeSocketPlace(base).path);
      expect(statSync(join(base, "run")).mode & 0o777).toBe(0o700);
      expect(lstatSync(bound.path).isSocket()).toBe(true);
      expect(statSync(bound.path).mode & 0o777).toBe(0o600);
    } finally {
      await web.close(50);
      bound.close();
    }
  });

  socketTest("lsok_signs_in_without_cookie_or_origin_and_closes_mcp", async () => {
    for (const mcp of [false, true]) {
      const { web, bound, audit } = await serve({ mcp });
      try {
        const runs = await call(bound.path, "GET", at("a", "/runs"));
        expect(runs.status).toBe(200);
        expect(JSON.parse(runs.body).sessions).toHaveLength(1);
        const write = await call(bound.path, "POST", at("a", "/tasks"), {
          body: { title: "from the desktop" },
          headers: { origin: "https://evil.example" },
        });
        expect(write.status).toBe(200);
        expect(audit).toContain("local created task T-2");
        for (const path of ["/v1/node/mcp"]) {
          for (const headers of [{}, { authorization: "Bearer kodel_x" }] as Record<
            string,
            string
          >[]) {
            const closed = await call(bound.path, "POST", path, { body: {}, headers });
            expect([mcp, path, closed.status]).toEqual([mcp, path, 401]);
          }
        }
        expect(
          (await call(bound.path, "POST", "/v1/pair", { body: { code: "x", name: "y" } })).status,
        ).toBe(404);
      } finally {
        await web.close(50);
        bound.close();
      }
    }
  });

  socketTest("lsok_stream_survives_the_tick", async () => {
    const { web, bound } = await serve();
    try {
      const seenText: string[] = [];
      const open = await new Promise<IncomingMessage>((resolve, reject) => {
        const r = httpRequest(
          { socketPath: bound.path, method: "GET", path: "/v1/events" },
          resolve,
        );
        r.on("error", reject);
        r.end();
      });
      open.on("data", (chunk: Buffer) => seenText.push(chunk.toString("utf8")));
      expect(open.statusCode).toBe(200);
      // Several ticks of the re-check pass; a device without a cookie would be cut at the first.
      await new Promise((r) => setTimeout(r, 200));
      expect(open.complete).toBe(false);
      web.projectChanged("a");
      await new Promise((r) => setTimeout(r, 100));
      expect(seenText.join("")).toContain("event: node");
      open.destroy();
    } finally {
      await web.close(50);
      bound.close();
    }
  });

  socketTest("lsok_close_removes_only_its_socket", async () => {
    const first = await serve();
    // The file of the first went away and another node took the path: the first one's close leaves it be.
    rmSync(first.bound.path);
    const second = await serve();
    first.bound.close();
    expect(lstatSync(second.bound.path).isSocket()).toBe(true);
    await first.web.close(50);
    await second.web.close(50);
    second.bound.close();
    expect(() => lstatSync(second.bound.path)).toThrow();
  });
});

// ── the node's own start-up ─────────────────────────────────────────────────

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createNetServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined)
  console.log(`skipped: the node start-up tests of the local sign-in: ${loopback}`);
const nodeTest = test.skipIf(unixProbe !== undefined || loopback !== undefined);

describe("lsok the node announces the socket", () => {
  const start = async (base: string, localSignIn?: { platform?: NodeJS.Platform }) => {
    let out = "";
    let err = "";
    const node = await startNodeWeb(
      {
        out: (t) => {
          out += t;
        },
        err: (t) => {
          err += t;
        },
        interactive: false,
      },
      {
        source: await demoNodeSource(Date.now()),
        base,
        host: "127.0.0.1",
        port: 0,
        mcp: false,
        interactive: false,
        assets: ASSETS,
        ...(localSignIn === undefined ? {} : { localSignIn }),
      },
    );
    return { node, out: () => out, err: () => err };
  };

  nodeTest("lsok_not_on_windows_or_demo", async () => {
    const base = shortDir();
    try {
      // No `localSignIn` (the demo's start): no socket, no line, and the folder is not even made.
      const demo = await start(base);
      try {
        expect(demo.node.localSocket).toBeUndefined();
        expect(demo.out()).not.toContain("local sign-in");
        expect(() => lstatSync(join(base, "run"))).toThrow();
      } finally {
        await demo.node.close(50);
      }
      // Asked for, but on Windows: said so, and no socket is made.
      const win = await start(base, { platform: "win32" });
      try {
        expect(win.node.localSocket).toBeUndefined();
        expect(win.err()).toContain("local sign-in is off");
        expect(() => lstatSync(join(base, "run"))).toThrow();
      } finally {
        await win.node.close(50);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  nodeTest("lsok_node_announces_and_removes_the_socket", async () => {
    const base = shortDir();
    try {
      const up = await start(base, {});
      const path = join(base, "run", "node.sock");
      expect(up.node.localSocket).toBe(path);
      expect(up.out()).toContain(`local sign-in: ${path}\n`);
      const answer = await call(path, "GET", "/v1/projects");
      expect(answer.status).toBe(200);
      await up.node.close(50);
      expect(() => lstatSync(path)).toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  nodeTest("lsok_a_listener_on_the_path_keeps_the_node_up_without_the_sign_in", async () => {
    const base = shortDir();
    const held = createNetServer();
    try {
      mkdirSync(join(base, "run"), { mode: 0o700 });
      await new Promise<void>((resolve) => held.listen(join(base, "run", "node.sock"), resolve));
      const up = await start(base, {});
      try {
        expect(up.node.localSocket).toBeUndefined();
        expect(up.err()).toContain("local sign-in is off: another process listens on");
        // The other process's socket still answers, and the node's TCP address is up.
        expect(up.node.url).toMatch(/^http:/);
        expect((await fetch(`${up.node.url}/healthz`)).status).toBe(200);
      } finally {
        await up.node.close(50);
      }
      expect(lstatSync(join(base, "run", "node.sock")).isSocket()).toBe(true);
    } finally {
      held.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
