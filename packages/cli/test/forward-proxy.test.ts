// TASK-WS: the node's proxy of the ports of workspaces, attacked through the real server of the node: a forward's host
// never reaches the node's routes, nothing of the node's credentials reaches the program, a link is taken once, a page
// of a neighbouring forward is refused, and the node's routes refuse a host that is not theirs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeForward,
  createWorkspaceRecord,
  type ForwardRecord,
  forwardTarget,
  makeLoginToken,
  openForward,
  type ProcessProbe,
  readForward,
} from "@kodel-ai/local";
import { demoNodeSource, type NodeWeb, startNodeWeb } from "../src/web/node-web";

const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-proxy-")));
const state = join(top, "state");
let listening = true;
const probe: ProcessProbe = {
  listeners: () => (listening ? [103] : []),
  parents: () =>
    new Map([
      [103, 102],
      [102, 101],
      [101, 100],
    ]),
  holders: () => [100],
};

let app: Server;
let appPort = 0;
let node: NodeWeb;
let nodePort = 0;
let forward: ForwardRecord;
let other: ForwardRecord;
const seen: { headers: Record<string, unknown>; url: string }[] = [];

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const call = (path: string, headers: Record<string, string>, method = "GET"): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: nodePort, path, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.once("error", reject);
    req.end();
  });

const hostOf = (f: ForwardRecord) => `ws-${f.id}.localhost:${nodePort}`;

async function login(f: ForwardRecord): Promise<string> {
  const token = (await makeLoginToken(state, f.id)) as string;
  const answer = await call(`/__kodel/login?t=${token}`, { host: hostOf(f) });
  const set = String((answer.headers["set-cookie"] as string[] | undefined)?.[0] ?? "");
  return set.split(";")[0] ?? "";
}

beforeAll(async () => {
  mkdirSync(state, { recursive: true });
  app = createServer((req, res) => {
    seen.push({ headers: { ...req.headers }, url: req.url ?? "" });
    res.setHeader("set-cookie", [
      "app=1; Domain=localhost; Path=/",
      "kodel_device=planted; Path=/",
      "kodel_fwd=planted; Path=/",
    ]);
    res.end(`app ${req.url}`);
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
  appPort = (app.address() as { port: number }).port;
  const path = join(top, "ws");
  mkdirSync(path, { recursive: true });
  const record = createWorkspaceRecord(state, {
    project: join(top, "shop"),
    path,
    owner: { kind: "run", runId: "r_0000000fw_0002" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  });
  const opened = (port: number) =>
    openForward({
      stateBase: state,
      workspace: record.id,
      port,
      visibility: "owner",
      createdVia: "agent",
      check: async () => forwardTarget(state, record.id, port, probe),
    });
  forward = await opened(appPort);
  other = await opened(appPort + 1);
  node = await startNodeWeb(
    { out: () => undefined, err: () => undefined, interactive: false },
    {
      source: await demoNodeSource(Date.now()),
      base: state,
      host: "127.0.0.1",
      port: 0,
      mcp: false,
      assets: { html: "<html></html>", js: "", css: "" } as never,
      forwardProbe: probe,
    },
  );
  nodePort = Number(new URL(node.url).port);
});

afterAll(async () => {
  await node?.close(0);
  await new Promise<void>((r) => app.close(() => r()));
});

describe("TASK-WS the proxy of the ports of workspaces", () => {
  test("tws_a_forwards_host_never_reaches_the_nodes_routes", async () => {
    for (const path of ["/v1/node", "/v1/pair/code", "/", "/v1/projects"]) {
      const answer = await call(path, { host: hostOf(forward) });
      expect(answer.status, path).toBe(401);
      expect(answer.body).not.toContain("{");
    }
    // An unknown or closed forward is not found, never the node.
    const unknown = await call("/v1/node", { host: `ws-${"0".repeat(32)}.localhost:${nodePort}` });
    expect(unknown.status).toBe(404);
    expect(seen).toEqual([]);
  });

  test("tws_a_login_link_is_taken_once", async () => {
    const token = (await makeLoginToken(state, forward.id)) as string;
    const first = await call(`/__kodel/login?t=${token}`, { host: hostOf(forward) });
    expect(first.status).toBe(302);
    const cookie = String((first.headers["set-cookie"] as string[])[0]);
    expect(cookie).toMatch(/^kodel_fwd=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(cookie).not.toContain("Domain");
    expect((await call(`/__kodel/login?t=${token}`, { host: hostOf(forward) })).status).toBe(403);
    // A link of one forward does not open another.
    const theirs = (await makeLoginToken(state, other.id)) as string;
    expect((await call(`/__kodel/login?t=${theirs}`, { host: hostOf(forward) })).status).toBe(403);
  });

  test("tws_the_program_sees_none_of_the_nodes_credentials", async () => {
    const mine = await login(forward);
    const answer = await call("/echo?x=1", {
      host: hostOf(forward),
      cookie: `kodel_device=secret-device; ${mine}; app=1`,
      authorization: "Bearer secret-token",
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe("app /echo?x=1");
    const got = seen.at(-1)?.headers ?? {};
    expect(got.authorization).toBeUndefined();
    expect(String(got.cookie)).toBe("app=1");
    expect(got.host).toBe(`localhost:${appPort}`);
    // The program's cookies name no domain and never one of kodel's.
    expect(answer.headers["set-cookie"]).toEqual(["app=1; Path=/"]);
  });

  test("tws_a_page_of_a_neighbouring_forward_is_refused", async () => {
    const mine = await login(forward);
    const before = seen.length;
    const neighbour = await call(
      "/api",
      { host: hostOf(forward), cookie: mine, origin: `http://${hostOf(other)}` },
      "POST",
    );
    expect(neighbour.status).toBe(403);
    const node_ = await call(
      "/api",
      { host: hostOf(forward), cookie: mine, origin: `http://localhost:${nodePort}` },
      "POST",
    );
    expect(node_.status).toBe(403);
    expect(seen.length).toBe(before);
    // Positive control: its own page is taken.
    const own = await call(
      "/api",
      { host: hostOf(forward), cookie: mine, origin: `http://${hostOf(forward)}` },
      "POST",
    );
    expect(own.status).toBe(200);
  });

  test("tws_the_nodes_routes_refuse_a_host_that_is_not_theirs", async () => {
    expect((await call("/v1/node", { host: "evil.example" })).status).toBe(421);
    expect((await call("/v1/node", { host: `evil.example:${nodePort}` })).status).toBe(421);
    // Positive control: the node's own names.
    for (const host of [`localhost:${nodePort}`, `127.0.0.1:${nodePort}`]) {
      expect((await call("/v1/node", { host })).status, host).not.toBe(421);
    }
  });

  test("tws_a_forward_whose_program_is_gone_is_dead", async () => {
    const mine = await login(other);
    listening = false;
    try {
      // `other` names a port nothing listens on: the check says so and marks it dead.
      const answer = await call("/", { host: hostOf(other), cookie: mine });
      expect(answer.status).toBe(502);
      expect(readForward(state, other.id)?.status).toBe("dead");
      expect((await call("/", { host: hostOf(other), cookie: mine })).status).toBe(404);
    } finally {
      listening = true;
    }
    await closeForward(state, forward.id);
    expect((await call("/", { host: hostOf(forward) })).status).toBe(404);
  });
});
