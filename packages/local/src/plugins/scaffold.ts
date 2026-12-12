/**
 * A plugin of tools to start from (TASK-YX58, phase 8): the files `kodel plugin new --tools` and a plugin developed on
 * the node start from. One tool, `hello`, a manifest that declares it, the code that handles it, and a README that says
 * what the plugin may read and how it is turned on. Writing it runs nothing and trusts nothing.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { PLUGIN_ID } from "@kodel-ai/pipeline-core/plugins";

export const TOOLS_PLUGIN_ENTRY = "plugin.mjs";

/** The manifest of a new plugin of tools. */
export const toolsPluginManifest = (id: string, description?: string) => ({
  id,
  version: "0.1.0",
  api: 1,
  entry: TOOLS_PLUGIN_ENTRY,
  ...(description === undefined ? {} : { description }),
  env: [] as string[],
  network: [] as string[],
  tools: [
    {
      name: "hello",
      description: "Say hello to someone.",
      read_only: true,
      input: {
        type: "object",
        properties: { name: { type: "string", description: "Who to greet." } },
        required: ["name"],
      },
    },
  ],
});

export const TOOLS_PLUGIN_CODE = `// The tools of this plugin (docs/connectors.md, "Your own tools: a plugin"): one handler for each tool the manifest
// declares. A handler gets the agent's arguments and returns JSON (or MCP's { content: [...] }); what it throws is
// the tool's error. Read a variable the manifest declares in env with host.env(NAME); never print to stdout.
export default {
  setup(host) {
    host.tools.handle("hello", async ({ name }) => ({ greeting: \`Hello, \${name}!\` }));
  },
};
`;

const readme = (id: string) => `# ${id}

Tools an agent may call, served as a connector of the node (docs/connectors.md).

- \`kodel-plugin.json\` declares each tool, its input, the variables it reads (\`env\`) and the hosts it talks to
  (\`network\`).
- \`${TOOLS_PLUGIN_ENTRY}\` handles them. Imports stay inside this folder; no \`node_modules\`.

Try a tool without turning anything on:

    kodel plugin test . --tool hello --args '{"name":"Ann"}'

Turn it on (the person's commands):

    kodel connector add ${id} --plugin <this folder>
    kodel connector approve ${id}
    kodel connector grant ${id}

A change of any file waits for a new approval.
`;

/** The files of a new plugin of tools, by name. */
export function toolsPluginFiles(id: string, description?: string): Record<string, string> {
  if (!PLUGIN_ID.test(id)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `"${id}" is not a plugin id (lowercase letters, digits and -, 2 to 31 long, starting with a letter)`,
    );
  }
  return {
    "kodel-plugin.json": `${JSON.stringify(toolsPluginManifest(id, description), null, 2)}\n`,
    [TOOLS_PLUGIN_ENTRY]: TOOLS_PLUGIN_CODE,
    "README.md": readme(id),
  };
}

/** Write a new plugin of tools into `dir`, which must not exist or be empty. Returns the files written. */
export async function writeToolsPlugin(
  dir: string,
  id: string,
  description?: string,
): Promise<string[]> {
  const files = toolsPluginFiles(id, description);
  let existing: string[] = [];
  try {
    existing = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing.length > 0) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${dir} is not empty: a new plugin goes into a folder of its own`,
    );
  }
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return Object.keys(files);
}
