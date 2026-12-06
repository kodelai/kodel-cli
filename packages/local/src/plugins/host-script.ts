/**
 * Where `kodel-plugin-host` is (TASK-PC62): beside the built `kodel.js`, or the source file in this
 * repository during development. `KODEL_PLUGIN_HOST` names another one (tests).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function defaultPluginHost(env: Record<string, string | undefined> = process.env): string {
  const given = env.KODEL_PLUGIN_HOST;
  if (given) return given;
  const here = dirname(fileURLToPath(import.meta.url));
  const built = join(here, "kodel-plugin-host.js");
  if (existsSync(built)) return built;
  return fileURLToPath(new URL("../../../cli/src/plugin-host.ts", import.meta.url));
}
