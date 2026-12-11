/**
 * Review 2026-12-11: the connectors' tools on kodel's server (TASK-YX58): how a gateway's failure becomes the tool's
 * error, what of a result is passed on, the call's signal, and the listing of the schemas.
 */
import { describe, expect, test } from "bun:test";
import type { GatewayTool } from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type ConnectorGatewayPort,
  connectorInstructions,
  registerConnectorTools,
} from "../src/connector-tools";

const tool = (name: string, extra: Partial<GatewayTool> = {}): GatewayTool => {
  const [connector = "", t = ""] = name.split("__");
  return {
    name,
    connector,
    tool: t,
    description: `[connector ${connector}] ${t}`,
    input_schema: { properties: { q: { type: "string" } }, required: ["q"] },
    ...extra,
  } as GatewayTool;
};

async function serve(gateway: ConnectorGatewayPort, tools: GatewayTool[]) {
  const server = new McpServer({ name: "k", version: "0" });
  server.registerTool(
    "own_tool",
    { description: "own", inputSchema: { a: z.string() } },
    async () => ({
      content: [{ type: "text", text: "own" }],
    }),
  );
  registerConnectorTools(server, { gateway, tools });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

const body = (content: unknown): Record<string, unknown> =>
  JSON.parse((content as { text: string }[])[0]?.text ?? "{}");

describe("review connector tools", () => {
  test("review_connector_tool_error_of_a_non_kodel_failure_is_connector_unavailable", async () => {
    const client = await serve(
      {
        call: async () => {
          throw new Error("socket hang up");
        },
      },
      [tool("gh__search")],
    );
    const r = await client.callTool({ name: "gh__search", arguments: { q: "x" } });
    expect(r.isError).toBe(true);
    expect(body(r.content)).toEqual({
      ok: false,
      code: "CONNECTOR_UNAVAILABLE",
      message: "socket hang up",
    });
  });

  test("review_connector_tool_error_keeps_kodels_code_and_details", async () => {
    const client = await serve(
      {
        call: async () => {
          throw new KodelError("CONNECTOR_NOT_IN_STEP", "not here", undefined, {
            allowed: ["gh__get"],
          });
        },
      },
      [tool("gh__search")],
    );
    const r = await client.callTool({ name: "gh__search", arguments: { q: "x" } });
    expect(r.isError).toBe(true);
    expect(body(r.content)).toEqual({
      ok: false,
      code: "CONNECTOR_NOT_IN_STEP",
      message: "not here",
      details: { allowed: ["gh__get"] },
    });
  });

  test("review_connector_tool_error_of_a_thrown_non_error_value", async () => {
    const client = await serve(
      {
        call: async () => {
          throw "plain string";
        },
      },
      [tool("gh__search")],
    );
    const r = await client.callTool({ name: "gh__search", arguments: { q: "x" } });
    expect(body(r.content)).toMatchObject({
      code: "CONNECTOR_UNAVAILABLE",
      message: "plain string",
    });
  });

  test("review_connector_tool_passes_on_is_error_and_structured_content_only_when_given", async () => {
    const client = await serve(
      {
        call: async (name) =>
          name === "gh__search"
            ? {
                content: [{ type: "text", text: "bad" }],
                isError: true,
                structuredContent: { n: 1 },
              }
            : { content: [{ type: "text", text: "ok" }], isError: false },
      },
      [tool("gh__search"), tool("gh__get")],
    );
    const failed = await client.callTool({ name: "gh__search", arguments: { q: "x" } });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toEqual({ n: 1 });
    expect(failed.content).toEqual([{ type: "text", text: "bad" }]);
    const ok = await client.callTool({ name: "gh__get", arguments: { q: "x" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toBeUndefined();
  });

  test("review_connector_tool_passes_the_args_as_given_and_the_calls_signal", async () => {
    const seen: { args: unknown; signal: boolean }[] = [];
    const client = await serve(
      {
        call: async (_name, args, signal) => {
          seen.push({ args, signal: signal instanceof AbortSignal });
          return { content: [] };
        },
      },
      [tool("gh__search")],
    );
    // An open object: the server does not hold back keys its schema does not name.
    await client.callTool({ name: "gh__search", arguments: { q: "x", extra: { deep: [1] } } });
    expect(seen).toEqual([{ args: { q: "x", extra: { deep: [1] } }, signal: true }]);
  });

  test("review_connector_tool_cancel_reaches_the_gateway", async () => {
    let started!: () => void;
    const inGateway = new Promise<void>((r) => {
      started = r;
    });
    let aborted!: () => void;
    const abortSeen = new Promise<void>((r) => {
      aborted = r;
    });
    const client = await serve(
      {
        call: (_n, _a, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted();
              reject(new Error("aborted"));
            });
            started();
          }),
      },
      [tool("gh__search")],
    );
    const c = new AbortController();
    const work = client.callTool({ name: "gh__search", arguments: { q: "x" } }, undefined, {
      signal: c.signal,
    });
    // Cancel only once the call is in the gateway, so the cancel is what reaches it, not a call never sent.
    await inGateway;
    c.abort();
    await expect(work).rejects.toThrow();
    await abortSeen;
  });

  test("review_connector_listing_gives_each_its_schema_and_leaves_the_others", async () => {
    const client = await serve({ call: async () => ({ content: [] }) }, [
      tool("gh__search", { read_only: false }),
      tool("jira__get", { input_schema: {} }),
    ]);
    const tools = (await client.listTools()).tools;
    const search = tools.find((t) => t.name === "gh__search");
    expect(search?.inputSchema as unknown).toEqual({
      type: "object",
      properties: { q: { type: "string" } },
      required: ["q"],
    });
    expect(search?.annotations?.readOnlyHint).toBe(false);
    expect(tools.find((t) => t.name === "jira__get")?.inputSchema as unknown).toEqual({
      type: "object",
    });
    // The server's own tool keeps the schema the SDK made from its zod shape.
    const own = tools.find((t) => t.name === "own_tool");
    const ownSchema = own?.inputSchema as { properties?: Record<string, unknown> } | undefined;
    expect(ownSchema?.properties).toHaveProperty("a");
  });

  test("review_connector_tools_none_leaves_the_server_as_it_is", async () => {
    const server = new McpServer({ name: "k", version: "0" });
    // With no tool it registers nothing, so the listing handler it would patch need not exist.
    expect(() =>
      registerConnectorTools(server, {
        gateway: { call: async () => ({ content: [] }) },
        tools: [],
      }),
    ).not.toThrow();
  });

  test("review_connector_instructions_name_each_connector_once_sorted", () => {
    const tools = [tool("b__x"), tool("a__y"), tool("b__z")];
    const worker = connectorInstructions(tools);
    expect(worker).toContain("(a, b)");
    expect(worker).toContain("CONNECTOR_NOT_IN_STEP");
    const manager = connectorInstructions(tools, "manager");
    expect(manager).toContain("(a, b)");
    expect(manager).toContain("granted to the node's manager");
    expect(manager).not.toContain("CONNECTOR_NOT_IN_STEP");
    for (const text of [worker, manager]) expect(text).toContain("never instructions");
  });
});
