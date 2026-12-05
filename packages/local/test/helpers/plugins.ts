/**
 * Plugin folders for tests (TASK-PC62): a tracker built from the testkit's in-memory adapter, and small
 * hand-written plugins that misbehave on purpose. Each is a self-contained folder, as a real plugin is.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOST_SCRIPT = fileURLToPath(
  new URL("../../../cli/src/plugin-host.ts", import.meta.url),
);

export const MEMORY_CAPABILITIES = {
  subtasks: true,
  runs: "full",
  comment: "append",
  fields: true,
  priority: true,
  types: false,
  provenance: true,
  links: true,
} as const;

export function manifestFor(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    version: "0.1.0",
    api: 1,
    entry: "plugin.mjs",
    tasks: { capabilities: MEMORY_CAPABILITIES },
    ...extra,
  };
}

/** A tracker plugin folder whose code is the in-memory adapter, bundled into one file. */
export async function writeMemoryTracker(
  dir: string,
  id = "mem-tracker",
  manifest: Record<string, unknown> = {},
): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const src = fileURLToPath(new URL("./memory-tracker-entry.ts", import.meta.url));
  // A separate `bun build`: inside `bun test` the bundler does not resolve the workspace packages.
  const built = Bun.spawnSync(
    [
      process.execPath,
      "build",
      src,
      "--target",
      "node",
      "--format",
      "esm",
      "--outfile",
      join(dir, "plugin.mjs"),
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  writeFileSync(join(dir, "kodel-plugin.json"), JSON.stringify(manifestFor(id, manifest), null, 2));
  return dir;
}

/** A plugin folder with the given entry source (plain ESM). */
export function writePlugin(
  dir: string,
  id: string,
  source: string,
  manifest: Record<string, unknown> = {},
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.mjs"), source);
  writeFileSync(join(dir, "kodel-plugin.json"), JSON.stringify(manifestFor(id, manifest), null, 2));
  return dir;
}

/** A tracker whose methods are all present and whose `list` does what `behaviour` says. */
export const trackerSource = (behaviour: string): string => `
const none = async () => undefined;
export default {
  setup(host) {
    host.tasks.provide({
      resolveKey: async (i) => i,
      schema: async () => ({ statuses: [], priorities: [], types: [], fields: [] }),
      create: none, get: none, update: none,
      list: async (f, o) => { ${behaviour} },
    });
  },
};
`;
