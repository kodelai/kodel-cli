// TASK-WS: the node's proxy of the ports of workspaces, attacked through the real server of the node: a forward's host
// never reaches the node's routes, nothing of the node's credentials reaches the program, a link is taken once, a page
// of a neighbouring forward is refused, and the node's routes refuse a host that is not theirs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createServer as createNetServer, connect as netConnect } from "node:net";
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
  shareForward,
  unshareForward,
} from "@kodel-ai/local";
import { createForwardProxy, forwardIdOfHost } from "../src/web/forwards";
import { webForwards } from "../src/web/forwards-api";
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
  // A WebSocket-like upgrade: the program answers 101 and echoes what comes after it.
  app.on("upgrade", (req, socket) => {
    seen.push({ headers: { ...req.headers }, url: req.url ?? "" });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: Upgrade\r\n\r\n",
    );
    socket.pipe(socket);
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

  test("tws_an_upgrade_reaches_the_program_only_past_the_same_checks", async () => {
    // The proxy's upgrade, behind a server of raw sockets: Bun's node:http emits no `upgrade`, Node does (the
    // artifact runs on Node), so the checks are driven here the same way under both.
    const proxy = createForwardProxy({ stateBase: state, probe });
    const front = createNetServer((socket) => {
      let buffered = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        const [line = "", ...rest] = buffered.subarray(0, end).toString().split("\r\n");
        const [method, url] = line.split(" ");
        const headers: Record<string, string> = {};
        for (const h of rest) {
          const at = h.indexOf(":");
          headers[h.slice(0, at).trim().toLowerCase()] = h.slice(at + 1).trim();
        }
        const id = forwardIdOfHost(headers.host);
        if (id === undefined) {
          socket.destroy();
          return;
        }
        void proxy.upgrade(
          { method, url, headers } as never,
          socket,
          buffered.subarray(end + 4),
          id,
        );
      };
      socket.on("data", onData);
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
    const frontPort = (front.address() as { port: number }).port;
    // The program: answers an upgrade with 101 and echoes the bytes after it, and writes down what it was sent.
    const wsSeen: string[] = [];
    const program = createNetServer((socket) => {
      socket.once("data", (chunk: Buffer) => {
        wsSeen.push(chunk.toString());
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: Upgrade\r\n\r\n",
        );
        socket.pipe(socket);
      });
    });
    await new Promise<void>((r) => program.listen(0, "127.0.0.1", () => r()));
    const wsForward = await openForward({
      stateBase: state,
      workspace: forward.workspace,
      port: (program.address() as { port: number }).port,
      visibility: "owner",
      createdVia: "agent",
      check: async () => ({ ok: true, pid: 103 }),
    });
    const mine = await login(wsForward);
    const raw = (headers: Record<string, string>): Promise<string> =>
      new Promise((resolve) => {
        const socket = netConnect(frontPort, "127.0.0.1", () => {
          const lines = [
            "GET /socket HTTP/1.1",
            ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          ];
          socket.write(`${lines.join("\r\n")}\r\n\r\n`);
          setTimeout(() => socket.write("ping"), 100);
        });
        let got = "";
        socket.on("data", (d) => {
          got += d.toString();
        });
        setTimeout(() => {
          socket.destroy();
          resolve(got);
        }, 500);
        socket.on("error", () => resolve(got));
      });
    try {
      const base = { host: hostOf(wsForward), connection: "Upgrade", upgrade: "echo" };
      // No cookie, a neighbour's page: refused, and the program never sees them.
      expect(await raw(base)).toContain("401");
      expect(await raw({ ...base, cookie: mine, origin: `http://${hostOf(other)}` })).toContain(
        "403",
      );
      expect(wsSeen).toEqual([]);
      // Positive control: with its cookie it is upgraded and the bytes flow both ways.
      const ok = await raw({
        ...base,
        cookie: `${mine}; kodel_device=secret`,
        authorization: "Bearer x",
      });
      expect(ok).toContain("101 Switching Protocols");
      expect(ok).toContain("ping");
      const sent = (wsSeen[0] ?? "").toLowerCase();
      expect(sent).toContain("upgrade: echo");
      expect(sent).not.toContain("authorization");
      expect(sent).not.toContain("cookie");
      expect(sent).not.toContain("secret");
    } finally {
      front.close();
      program.close();
    }
  });

  test("tws_a_shared_port_opens_by_its_link_until_the_share_is_taken_back", async () => {
    const f = await openForward({
      stateBase: state,
      workspace: forward.workspace,
      port: appPort,
      visibility: "owner",
      createdVia: "person",
      check: async () => ({ ok: true, pid: 103 }),
    });
    const token = (await shareForward(state, f.id)) as string;
    const visit = () => call(`/__kodel/login?s=${token}`, { host: hostOf(f) });
    const first = await visit();
    expect(first.status).toBe(302);
    // Many browsers, many times.
    expect((await visit()).status).toBe(302);
    const cookie = String((first.headers["set-cookie"] as string[])[0]).split(";")[0] ?? "";
    expect((await call("/", { host: hostOf(f), cookie })).status).toBe(200);
    await unshareForward(state, f.id);
    expect((await visit()).status).toBe(403);
    expect((await call("/", { host: hostOf(f), cookie })).status).toBe(401);
  });

  test("tws_the_window_sees_and_links_only_its_projects_forwards", async () => {
    const mine = webForwards(join(top, "shop"), state);
    expect((await mine.list()).map((f) => f.id)).toContain(forward.id);
    const { url } = await mine.link(forward.id);
    expect(url).toStartWith(`http://ws-${forward.id}.localhost:${nodePort}/__kodel/login?t=`);
    // The link it made opens the port once.
    const path = url.slice(url.indexOf("/__kodel"));
    expect((await call(path, { host: hostOf(forward) })).status).toBe(302);
    expect((await call(path, { host: hostOf(forward) })).status).toBe(403);
    // Another project neither lists nor acts on it.
    const theirs = webForwards(join(top, "elsewhere"), state);
    expect(await theirs.list()).toEqual([]);
    await expect(theirs.link(forward.id)).rejects.toThrow("no such forwarded port");
    await expect(theirs.close(forward.id)).rejects.toThrow("no such forwarded port");
  });

  test("left_a_workspace_record_that_cannot_be_read_does_not_take_down_the_list", async () => {
    const path = join(top, "ws-broken");
    mkdirSync(path, { recursive: true });
    const record = createWorkspaceRecord(state, {
      project: join(top, "shop"),
      path,
      owner: { kind: "run", runId: "r_0000000fw_0003" },
      isolation: "worktree",
      status: "ready",
      repos: [],
    });
    const broken = await openForward({
      stateBase: state,
      workspace: record.id,
      port: appPort + 2,
      visibility: "owner",
      createdVia: "agent",
      check: async () => forwardTarget(state, record.id, appPort + 2, probe),
    });
    writeFileSync(join(state, "workspaces", `${record.id}.json`), "{ not json");
    const ids = (await webForwards(join(top, "shop"), state).list()).map((f) => f.id);
    expect(ids).toContain(forward.id);
    expect(ids).not.toContain(broken.id);
    await expect(webForwards(join(top, "shop"), state).link(broken.id)).rejects.toThrow(
      "no such forwarded port",
    );
    await closeForward(state, broken.id).catch(() => undefined);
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
