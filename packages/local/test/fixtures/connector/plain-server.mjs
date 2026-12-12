// A stdio MCP server with no dependency (TASK-YX58), for a connector under the node's sandbox: it can be copied into
// its area and run by any node. `read` and `write` try a path and answer what happened; `env` answers HOME.
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const tools = [
  {
    name: "read",
    description: "Read a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "write",
    description: "Write a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "env",
    description: "The HOME it was started with.",
    inputSchema: { type: "object", properties: {} },
  },
];
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const text = (t) => ({ content: [{ type: "text", text: t }] });
const attempt = (work) => {
  try {
    return `ok:${work()}`;
  } catch (error) {
    return `refused:${error.code ?? "error"}`;
  }
};
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "plain", version: "1" },
      },
    });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    const answer =
      name === "read"
        ? attempt(() => readFileSync(args.path, "utf8"))
        : name === "write"
          ? attempt(() => {
              writeFileSync(args.path, "x");
              return "written";
            })
          : `HOME=${process.env.HOME}`;
    send({ jsonrpc: "2.0", id: msg.id, result: text(answer) });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } });
  }
});
