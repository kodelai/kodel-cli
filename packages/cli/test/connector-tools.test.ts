/** TASK-YX58: kodel's server lists the connectors' tools with their own schemas and calls them through the gateway. */
import { describe, expect, test } from "bun:test";
import { KodelError } from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { workerMcpConfig } from "../src/claude-worker";
import { claudeManagerArgv, claudeManagerArgvProblem } from "../src/manager-claude";
import { createServer, noProjectHost } from "../src/mcp-server";

const SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { number: { type: "integer", description: "The issue's number." } },
  required: ["number"],
};

async function connected(calls: { name: string; args: unknown }[]) {
  const server = createServer(
    noProjectHost(new KodelError("NO_PROJECT", "none")),
    "0.0.0",
    undefined,
    undefined,
    {
      role: "worker",
      connectors: {
        tools: [
          {
            name: "github__get_issue",
            connector: "github",
            tool: "get_issue",
            description: "[connector github] Get an issue.",
            input_schema: SCHEMA,
            read_only: true,
          },
        ],
        gateway: {
          call: async (name, args) => {
            calls.push({ name, args });
            if (args.number === 0) {
              throw new KodelError(
                "CONNECTOR_NOT_IN_STEP",
                'tool "get_issue" of connector "github" is not available to step "plan"',
              );
            }
            return { content: [{ type: "text", text: `issue ${String(args.number)}` }] };
          },
        },
      },
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return { client, instructions: client.getInstructions() ?? "" };
}

describe("yx58 the connectors on kodel's server", () => {
  test("yx58_listed_with_their_own_schema_and_called_through_the_gateway", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const { client, instructions } = await connected(calls);
    const listed = (await client.listTools()).tools.find((t) => t.name === "github__get_issue");
    expect(listed?.inputSchema as unknown).toEqual(SCHEMA);
    expect(listed?.annotations?.readOnlyHint).toBe(true);
    expect(instructions).toContain("<connector>__<tool> (github)");
    const answer = await client.callTool({ name: "github__get_issue", arguments: { number: 7 } });
    expect(answer.content).toEqual([{ type: "text", text: "issue 7" }]);
    expect(calls).toEqual([{ name: "github__get_issue", args: { number: 7 } }]);
    // A refusal is the tool's error, with kodel's code, never a crash of the server.
    const refused = await client.callTool({ name: "github__get_issue", arguments: { number: 0 } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("CONNECTOR_NOT_IN_STEP");
    // The pipeline tools are listed as before.
    expect((await client.listTools()).tools.some((t) => t.name === "pipeline_next_step")).toBe(
      true,
    );
  });

  test("yx58_the_worker_server_of_a_run_is_told_its_run", () => {
    const config = JSON.parse(
      workerMcpConfig({ exec: "node", args: ["kodel.js"], root: "/p", run: "r_0mxyz1234_abcd" }),
    );
    const args: string[] = config.mcpServers.kodel.args;
    expect(args.slice(args.indexOf("--run"), args.indexOf("--run") + 2)).toEqual([
      "--run",
      "r_0mxyz1234_abcd",
    ]);
    expect(
      JSON.parse(workerMcpConfig({ exec: "node", args: [], root: "/p" })).mcpServers.kodel.args,
    ).not.toContain("--run");
  });

  test("yx58_the_managers_allow_list_names_its_connectors_and_nothing_else", () => {
    const served = ["manager_inbox", "echo__echo"];
    const argv = claudeManagerArgv({ mcpConfig: "{}", served });
    const allowed = argv[argv.indexOf("--allowedTools") + 1] ?? "";
    expect(allowed.split(",")).toContain("mcp__kodel__echo__echo");
    expect(claudeManagerArgvProblem(argv, { program: "claude", served })).toBeUndefined();
    // A name the server would not serve is refused before the start.
    expect(
      claudeManagerArgvProblem(argv, { program: "claude", served: ["manager_inbox"] }),
    ).toContain("mcp__kodel__echo__echo");
  });
});
