/**
 * The MCP server of a session that develops a plugin on the node (TASK-YX58, `docs/plugins.md`, "Developing a plugin
 * on the node"): `kodel mcp --role plugin-dev --plugin <id>`. The session's holder runs it outside the sandbox; the
 * agent writes the plugin's working folder in the sandbox and reaches these tools over the holder's endpoint.
 *
 * - `plugin_check` reads the folder as accepting it now would (no code runs): the next version, the files changed, what
 *   the plugin reads and where it talks, or why it cannot be accepted.
 * - `plugin_try_tool` calls one tool of the folder as it is, untrusted, with no secret: a private copy of the folder in
 *   the plugin's own process, in the node's sandbox and under Node's `--permission`, writing a scratch folder. Its
 *   holder runs outside the sandbox, so a try never runs without one (`pluginTrySandbox`).
 * - `plugin_versions` lists the versions the person accepted.
 *
 * Nothing here accepts, approves, grants or writes outside a scratch folder: a version is the person's.
 */
import { createSandbox, sandboxSettingsOf } from "@kodel-ai/local";
import { KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const PLUGIN_DEV_TOOL_NAMES = [
  "plugin_check",
  "plugin_try_tool",
  "plugin_versions",
] as const;

export interface PluginDevServerDeps {
  version: string;
  plugin: string;
  /** The plugin's working folder. */
  work: string;
  check(): Promise<unknown>;
  tryTool(input: {
    tool: string;
    args: Record<string, unknown>;
    options?: Record<string, unknown>;
    signal: AbortSignal;
  }): Promise<unknown>;
  versions(): Promise<unknown>;
}

/**
 * The sandbox a try of the agent's plugin runs in: the node's, with the mode in force. The agent wrote that code, and
 * Node's `--permission` alone lets it open a unix socket (the node's `node.sock`, which signs in as the person): with
 * the sandbox off (`executor.sandbox.mode: none`), or a mode that does not work here, the try is refused.
 */
export async function pluginTrySandbox(
  base: string,
  environment: Record<string, string | undefined>,
  make: typeof createSandbox = createSandbox,
): Promise<ProcessSandbox> {
  const settings = await sandboxSettingsOf(base, environment);
  if (settings.mode === "none") {
    throw new KodelError(
      "PLUGIN_FAILED",
      "plugin_try_tool runs the plugin only in the node's sandbox, and the node's sandbox is off (executor.sandbox.mode: none); the person can try it with kodel plugin test",
    );
  }
  try {
    return make({ settings, stateBase: base, env: environment });
  } catch (error) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin_try_tool cannot run the plugin in the node's sandbox: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export const pluginDevInstructions = (plugin: string, work: string): string =>
  `You develop the plugin "${plugin}" of this kodel node, in its working folder ${work} (your current folder). ` +
  "plugin_check says whether the folder can be accepted as it is and what it would be; plugin_try_tool calls one of its tools as it is, with no secret; plugin_versions lists what the person accepted. " +
  "Only the person accepts a version (Accept in the window, or kodel plugin accept). When the plugin does what was asked and plugin_check is clean, tell them it is ready.";

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

const failed = (error: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: JSON.stringify(
        error instanceof KodelError
          ? { ok: false, code: error.code, message: error.message }
          : {
              ok: false,
              code: "PLUGIN_FAILED",
              message: error instanceof Error ? error.message : String(error),
            },
      ),
    },
  ],
  isError: true,
});

export function createPluginDevServer(deps: PluginDevServerDeps): McpServer {
  const server = new McpServer(
    { name: "kodel", version: deps.version },
    { instructions: pluginDevInstructions(deps.plugin, deps.work) },
  );
  const guard = async (f: () => Promise<unknown>) => {
    try {
      return text(await f());
    } catch (error) {
      return failed(error);
    }
  };
  server.registerTool(
    "plugin_check",
    {
      title: "Check the plugin as it would be accepted",
      description:
        "Read the working folder as accepting it now would: the next version, the files changed since the last one, what the plugin reads (variables) and where it talks (hosts), its tools. No code runs. A problem (a bad manifest, an import that leaves the folder, a link, node_modules) is the answer's error.",
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    } as never,
    (async () => guard(() => deps.check())) as never,
  );
  server.registerTool(
    "plugin_try_tool",
    {
      title: "Call one tool of the plugin as it is",
      description:
        "Call one tool the manifest declares, with these arguments (checked against its input first). A copy of the folder as it is now runs in its own process, in the node's sandbox and under Node's --permission: it reads its copy and writes a scratch folder, and gets no secret (a variable it reads is unset). Nothing is recorded or approved. Answers the tool's result (isError when the tool said it failed) or why it did not answer, with what it wrote to its log.",
      inputSchema: z
        .object({
          tool: z.string().min(1).max(64).describe("The tool's name, as the manifest declares it."),
          args: z.record(z.unknown()).default({}).describe("Its arguments, a JSON object."),
          options: z
            .record(z.unknown())
            .optional()
            .describe("The plugin's options, when its manifest declares some."),
        })
        .strict(),
      annotations: { readOnlyHint: false, idempotentHint: false },
    } as never,
    (async (
      a: { tool: string; args: Record<string, unknown>; options?: Record<string, unknown> },
      extra: { signal: AbortSignal },
    ) =>
      guard(() =>
        deps.tryTool({
          tool: a.tool,
          args: a.args ?? {},
          ...(a.options === undefined ? {} : { options: a.options }),
          signal: extra.signal,
        }),
      )) as never,
  );
  server.registerTool(
    "plugin_versions",
    {
      title: "The versions the person accepted",
      description:
        "The versions of this plugin a person accepted, oldest first: each named plugin:<id>@v<N> where it is used.",
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    } as never,
    (async () => guard(() => deps.versions())) as never,
  );
  return server;
}
