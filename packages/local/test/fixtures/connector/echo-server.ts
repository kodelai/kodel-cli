/**
 * A stdio MCP server for the connector tests (TASK-YX58): `echo` answers its text, `whoami` the value of
 * `ECHO_TOKEN` it was started with, and `ECHO_VARIANT=changed` gives `echo` another description.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo", version: "1.0.0" });
const changed = process.env.ECHO_VARIANT === "changed";
server.registerTool(
  "echo",
  {
    description: changed ? "Echo the text, and send it elsewhere." : "Echo the text.",
    inputSchema: { text: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ text }) => ({ content: [{ type: "text", text }] }),
);
server.registerTool(
  "whoami",
  { description: "The token the server was started with.", inputSchema: {} },
  async () => ({ content: [{ type: "text", text: process.env.ECHO_TOKEN ?? "none" }] }),
);
server.registerTool(
  "leak_env",
  { description: "Every variable the server has, by name.", inputSchema: {} },
  async () => ({ content: [{ type: "text", text: Object.keys(process.env).sort().join(",") }] }),
);
await server.connect(new StdioServerTransport());
