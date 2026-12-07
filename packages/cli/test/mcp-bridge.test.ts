// TASK-M4CA: the worker's MCP server is served by the holder over HTTP with a session token, outside the sandbox.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type McpBridge, startMcpBridge } from "../src/mcp-bridge";

/** A stdio MCP server with one tool that answers with its own pid and a variable of its environment. */
const SERVER = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const server = new McpServer({ name: "fake", version: "1" });
server.registerTool("whoami", { description: "pid" }, async () => ({
  content: [{ type: "text", text: JSON.stringify({ pid: process.pid, mark: process.env.MARK ?? null }) }],
}));
await server.connect(new StdioServerTransport());
`;

let bridges: McpBridge[] = [];
const scripts: string[] = [];
afterEach(async () => {
  await Promise.all(bridges.map((b) => b.close()));
  bridges = [];
  for (const file of scripts.splice(0)) rmSync(file, { force: true });
});

const start = async () => {
  const dir = mkdtempSync(join(tmpdir(), "m4ca-bridge-"));
  const script = join(__dirname, `.fake-mcp-${process.pid}.ts`);
  writeFileSync(script, SERVER);
  scripts.push(script);
  const bridge = await startMcpBridge({
    argv: [process.execPath, script],
    env: { ...(process.env as Record<string, string>), MARK: "outside" },
    cwd: dir,
    listen: "127.0.0.1",
    connect: "127.0.0.1",
  });
  bridges.push(bridge);
  return bridge;
};

const connect = async (bridge: McpBridge, token = bridge.token) => {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(bridge.url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
};

describe("TASK-M4CA worker MCP bridge", () => {
  test("m4ca_bridge_serves_the_tools_of_a_server_it_starts_itself", async () => {
    const bridge = await start();
    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const client = await connect(bridge);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["whoami"]);
    const answer = await client.callTool({ name: "whoami", arguments: {} });
    const text = (answer.content as { text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text).mark).toBe("outside");
    await client.close();
  }, 30_000);

  test("m4ca_bridge_refuses_without_the_token_and_from_another_host", async () => {
    const bridge = await start();
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "x", version: "1" },
      },
    };
    const post = (headers: Record<string, string>) =>
      fetch(bridge.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(init),
      });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer wrong" })).status).toBe(401);
    expect(
      (await post({ authorization: `Bearer ${bridge.token}`, origin: "http://evil" })).status,
    ).toBe(403);
    const port = new URL(bridge.url).port;
    const rebinding = await fetch(bridge.url.replace("127.0.0.1", "127.0.0.1"), {
      method: "POST",
      headers: {
        host: `evil.example:${port}`,
        authorization: `Bearer ${bridge.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(init),
    });
    expect([403, 400]).toContain(rebinding.status);
    await expect(connect(bridge, "wrong")).rejects.toThrow();
  }, 30_000);

  test("m4ca_bridge_gives_a_reconnecting_client_a_fresh_server", async () => {
    const bridge = await start();
    const pidOf = async (client: Client) =>
      JSON.parse(
        (
          (await client.callTool({ name: "whoami", arguments: {} })).content as { text: string }[]
        )[0]?.text ?? "",
      ).pid as number;
    const a = await connect(bridge);
    const b = await connect(bridge);
    expect(await pidOf(a)).not.toBe(await pidOf(b));
    await a.close();
    await b.close();
  }, 30_000);
});
