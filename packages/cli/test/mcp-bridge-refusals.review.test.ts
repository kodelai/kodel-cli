/**
 * Review 2026-12-11: the refusals of the worker's MCP bridge (TASK-M4CA). Each request goes over node:http so the
 * Host header is exactly what the test says (fetch may rewrite it).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type McpBridge, startMcpBridge } from "../src/mcp-bridge";

const SERVER = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const server = new McpServer({ name: "fake", version: "1" });
server.registerTool("whoami", { description: "pid" }, async () => ({
  content: [{ type: "text", text: String(process.pid) }],
}));
await server.connect(new StdioServerTransport());
`;

let bridges: McpBridge[] = [];
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(bridges.map((b) => b.close()));
  bridges = [];
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

const start = async (argv?: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "review-bridge-"));
  cleanup.push(dir);
  const script = join(__dirname, `.fake-mcp-review-${process.pid}.ts`);
  writeFileSync(script, SERVER);
  cleanup.push(script);
  const bridge = await startMcpBridge({
    argv: argv ?? [process.execPath, script],
    env: { ...(process.env as Record<string, string>) },
    cwd: dir,
    listen: "127.0.0.1",
    connect: "127.0.0.1",
  });
  bridges.push(bridge);
  return bridge;
};

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "x", version: "1" },
  },
};

interface Raw {
  status: number;
  body: string;
}

/** One request with exactly these headers; the body as given (a string is sent as it is). */
const raw = (
  bridge: McpBridge,
  o: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer },
): Promise<Raw> => {
  const url = new URL(bridge.url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        method: o.method ?? "POST",
        path: o.path ?? url.pathname,
        headers: {
          host: `127.0.0.1:${url.port}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...o.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    // A body the bridge refuses half way may end the socket before it is all written.
    req.on("error", (e) => reject(e));
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
};

const auth = (bridge: McpBridge) => ({ authorization: `Bearer ${bridge.token}` });

describe("review MCP bridge refusals", () => {
  test("review_bridge_refuses_a_start_without_a_command", async () => {
    await expect(
      startMcpBridge({
        argv: [],
        env: {},
        cwd: tmpdir(),
        listen: "127.0.0.1",
        connect: "127.0.0.1",
      }),
    ).rejects.toThrow("no command");
  });

  test("review_bridge_answers_another_path_with_404", async () => {
    const bridge = await start();
    const r = await raw(bridge, {
      path: "/other",
      headers: auth(bridge),
      body: JSON.stringify(INIT),
    });
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error.message).toBe("not found");
  });

  test("review_bridge_refuses_every_host_name_it_is_not_served_by", async () => {
    const bridge = await start();
    const port = new URL(bridge.url).port;
    for (const host of [
      `evil.example:${port}`,
      `127.0.0.1:${Number(port) + 1}`,
      "127.0.0.1",
      `127.0.0.1.evil.example:${port}`,
    ]) {
      const r = await raw(bridge, {
        headers: { ...auth(bridge), host },
        body: JSON.stringify(INIT),
      });
      expect({ host, status: r.status }).toEqual({ host, status: 403 });
      expect(JSON.parse(r.body).error.message).toBe("unknown host");
    }
    // The host is checked before the token: a page learns nothing of the token from the answer.
    const noToken = await raw(bridge, {
      headers: { host: `evil.example:${port}` },
      body: JSON.stringify(INIT),
    });
    expect(noToken.status).toBe(403);
    // localhost is one of its names.
    const local = await raw(bridge, {
      headers: { ...auth(bridge), host: `localhost:${port}` },
      body: JSON.stringify(INIT),
    });
    expect(local.status).toBe(200);
  }, 30_000);

  test("review_bridge_refuses_any_origin_even_its_own", async () => {
    const bridge = await start();
    const port = new URL(bridge.url).port;
    for (const origin of [`http://127.0.0.1:${port}`, "null", ""]) {
      const r = await raw(bridge, {
        headers: { ...auth(bridge), origin },
        body: JSON.stringify(INIT),
      });
      expect({ origin, status: r.status }).toEqual({ origin, status: 403 });
    }
  });

  test("review_bridge_takes_only_a_bearer_token_of_its_own", async () => {
    const bridge = await start();
    for (const authorization of [
      bridge.token,
      `Basic ${bridge.token}`,
      `Bearer ${bridge.token}x`,
      `Bearer ${bridge.token.slice(0, -1)}`,
      `Bearer ${bridge.token} extra`,
      "Bearer",
    ]) {
      const r = await raw(bridge, { headers: { authorization }, body: JSON.stringify(INIT) });
      expect({ authorization, status: r.status }).toEqual({ authorization, status: 401 });
    }
    const lower = await raw(bridge, {
      headers: { authorization: `bearer ${bridge.token}` },
      body: JSON.stringify(INIT),
    });
    expect(lower.status).toBe(200);
  }, 30_000);

  test("review_bridge_refuses_a_body_that_is_not_json_or_too_large", async () => {
    const bridge = await start();
    const bad = await raw(bridge, { headers: auth(bridge), body: "{not json" });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error.message).toBe("not JSON");
    // Past 4 MiB the bridge stops reading: the request is refused, or its socket is ended before the answer.
    const big = Buffer.alloc(5 * 1024 * 1024, 0x20);
    const answer = await raw(bridge, { headers: auth(bridge), body: big }).catch(() => undefined);
    if (answer !== undefined) expect(answer.status).toBe(400);
    // The bridge still serves after it.
    const ok = await raw(bridge, { headers: auth(bridge), body: JSON.stringify(INIT) });
    expect(ok.status).toBe(200);
  }, 30_000);

  test("review_bridge_opens_a_session_only_with_initialize", async () => {
    const bridge = await start();
    const list = await raw(bridge, {
      headers: auth(bridge),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(list.status).toBe(400);
    expect(JSON.parse(list.body).error.message).toBe("no session");
    const get = await raw(bridge, { method: "GET", headers: auth(bridge) });
    expect(get.status).toBe(400);
    const empty = await raw(bridge, { headers: auth(bridge) });
    expect(empty.status).toBe(400);
  });

  test("review_bridge_refuses_a_session_it_does_not_know", async () => {
    const bridge = await start();
    const r = await raw(bridge, {
      headers: { ...auth(bridge), "mcp-session-id": "made-up" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body).error.message).toBe("the session is not known");
  });

  test("review_bridge_says_when_the_server_does_not_start", async () => {
    const bridge = await start([join(tmpdir(), "no-such-kodel-binary-review")]);
    const r = await raw(bridge, { headers: auth(bridge), body: JSON.stringify(INIT) });
    expect(r.status).toBe(500);
    expect(JSON.parse(r.body).error.message).toContain("the server did not start");
  });

  test("review_bridge_keeps_at_most_four_servers_and_drops_the_oldest", async () => {
    const bridge = await start();
    const clients: Client[] = [];
    for (let i = 0; i < 5; i++) {
      const client = new Client({ name: `c${i}`, version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(bridge.url), {
          requestInit: { headers: auth(bridge) },
        }),
      );
      clients.push(client);
    }
    const [first, ...rest] = clients;
    // The oldest pair is closed: its session is no longer known.
    await expect(first?.callTool({ name: "whoami", arguments: {} })).rejects.toThrow();
    for (const c of rest) {
      const answer = await c.callTool({ name: "whoami", arguments: {} });
      expect((answer.content as { text: string }[])[0]?.text).toMatch(/^\d+$/);
    }
    await Promise.allSettled(clients.map((c) => c.close()));
  }, 60_000);

  test("review_bridge_refuses_everything_once_closed", async () => {
    const bridge = await start();
    const url = bridge.url;
    await bridge.close();
    bridges = bridges.filter((b) => b !== bridge);
    await expect(
      fetch(url, {
        method: "POST",
        headers: { ...auth(bridge), "content-type": "application/json" },
        body: JSON.stringify(INIT),
      }),
    ).rejects.toThrow();
  });
});
