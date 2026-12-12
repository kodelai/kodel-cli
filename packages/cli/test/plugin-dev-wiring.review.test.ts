/**
 * The server of a plugin's development session as `kodel mcp --role plugin-dev --plugin <id>` starts it (`cli.ts`,
 * `servePluginDev`): its `plugin_try_tool` goes through the node's sandbox (`pluginTrySandbox`), so with the sandbox
 * off the try is refused before the agent's code runs. The server runs in a child process with a temporary state base.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevPlugin } from "@kodel-ai/local";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const main = join(import.meta.dir, "../src/main.ts");

let home: string;
let state: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "kodel-plugin-dev-wiring-")));
  state = join(home, "state");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function connect(env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [main, "mcp", "--role", "plugin-dev", "--plugin", "weather"],
    cwd: home,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      KODEL_STATE_DIR: state,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      ...env,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "plugin-dev-wiring", version: "0" });
  await client.connect(transport);
  return client;
}

describe("review the plugin-dev server started by the CLI", () => {
  test("review_plugin_dev_server_tries_a_tool_only_in_the_nodes_sandbox", async () => {
    await createDevPlugin(state, "weather");
    const client = await connect({ KODEL_SANDBOX: "none" });
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "plugin_check",
        "plugin_try_tool",
        "plugin_versions",
      ]);
      const result = await client.callTool({
        name: "plugin_try_tool",
        arguments: { tool: "forecast", args: {} },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as { text?: string }[]).map((c) => c.text ?? "").join("");
      const answer = JSON.parse(text) as { ok: boolean; code: string; message: string };
      expect(answer).toMatchObject({ ok: false, code: "PLUGIN_FAILED" });
      expect(answer.message).toContain("the node's sandbox is off");
    } finally {
      await client.close();
    }
  }, 30_000);
});
