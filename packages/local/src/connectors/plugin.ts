/**
 * A connector made of a plugin's `tools` surface (TASK-YX58, phase 8): the person's own tools, written as a plugin
 * folder (a manifest that declares each tool and its input, and the code that handles them), served to agents like
 * any connector.
 *
 * - Nothing runs to list its tools: they are the manifest's.
 * - The approval pins the folder's code and manifest with how it is reached: a changed file makes it not approved.
 *   At the approval the code is copied to `<base>/verified/<tree hash>/`, and that copy is what runs.
 * - It runs in a plugin process (`kodel-plugin-host`) under Node's `--permission`: it reads its verified copy and
 *   writes its own storage folder, with only the variables its manifest declares, from the secrets by those names.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  type ConnectorCallResult,
  type ConnectorTool,
  connectorConfigText,
  KodelError,
} from "@kodel-ai/pipeline-core";
import { type PluginManifest, validateOptions } from "@kodel-ai/pipeline-core/plugins";
import { defaultPluginHost } from "../plugins/host-script";
import { PluginProcess } from "../plugins/process";
import { PluginStore } from "../plugins/store";
import { copyTree, hashTree, type InspectedPlugin, inspectPlugin } from "../plugins/tree";
import type { McpConnection } from "./client";

type PluginTransport = Extract<CatalogEntry["transport"], { kind: "plugin" }>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The folder a plugin connector names, with `~/` expanded. */
export const pluginFolderOf = (t: PluginTransport, home: string = homedir()): string =>
  t.from.startsWith("~/") ? join(home, t.from.slice(2)) : t.from;

/** Read the plugin of a connector as data: its manifest (which must declare `tools`), its tree. No code runs. */
export async function inspectToolsPlugin(id: string, t: PluginTransport): Promise<InspectedPlugin> {
  const inspected = await inspectPlugin(pluginFolderOf(t), id);
  if (inspected.manifest.tools === undefined) {
    throw new KodelError(
      "PLUGIN_INVALID",
      `plugin "${id}" declares no tools: a connector serves the tools surface of a plugin`,
      undefined,
      { plugin: id },
    );
  }
  return inspected;
}

/** What an approval of a plugin connector pins: how it is reached, its code and its manifest. */
export const pluginConfigHash = (entry: CatalogEntry, inspected: InspectedPlugin): string =>
  sha256(
    `${connectorConfigText(entry)}\n${inspected.tree.hash}\n${sha256(inspected.manifestText)}`,
  );

/** The tools a plugin declares, as a connector lists them. */
export const pluginTools = (manifest: PluginManifest): ConnectorTool[] =>
  (manifest.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input as unknown as Record<string, unknown>,
    ...(t.read_only === undefined ? {} : { read_only: t.read_only }),
  }));

/** Keep the copy of the code the person approved: the one that runs. */
export async function keepVerifiedCopy(base: string, inspected: InspectedPlugin): Promise<string> {
  const dest = new PluginStore(base).verifiedDir(inspected.tree.hash);
  let have: string | undefined;
  try {
    have = (await hashTree(dest, inspected.manifest.id)).hash;
  } catch {
    have = undefined;
  }
  if (have !== inspected.tree.hash) await copyTree(inspected.root, inspected.tree, dest);
  return dest;
}

export interface PluginConnectInput {
  id: string;
  entry: CatalogEntry;
  base: string;
  /** The values of the variables the manifest declares, by name, from the secrets. */
  secrets(names: readonly string[]): Promise<Record<string, string>>;
  env?: Record<string, string | undefined>;
  onLog?: (line: string) => void;
}

/** A connection to a plugin connector: its process, started with the verified copy, serving its tools only. */
export async function connectToolsPlugin(input: PluginConnectInput): Promise<McpConnection> {
  const t = input.entry.transport;
  if (t.kind !== "plugin") throw new Error("not a plugin connector");
  const inspected = await inspectToolsPlugin(input.id, t);
  const checked = validateOptions(inspected.manifest.options, t.options);
  if (!checked.ok) {
    throw new KodelError(
      "CONNECTOR_UNAVAILABLE",
      `connector "${input.id}": its options do not fit its plugin: ${checked.issues.join("; ")}`,
    );
  }
  const root = await keepVerifiedCopy(input.base, inspected);
  const store = new PluginStore(input.base);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(store.storageDir(input.id), { recursive: true, mode: 0o700 });
  const manifest = inspected.manifest;
  const values = await input.secrets(manifest.env);
  const proc = new PluginProcess({
    plugin: input.id,
    hostScript: defaultPluginHost(input.env ?? process.env),
    root,
    entry: join(root, ...manifest.entry.split("/")),
    storageDir: store.storageDir(input.id),
    env: values,
    options: checked.options,
    surfaces: ["tools"],
    serve: ["tools"],
    tools: (manifest.tools ?? []).map((tool) => tool.name),
    ...(input.onLog === undefined ? {} : { onLog: input.onLog }),
  });
  try {
    await proc.start();
  } catch (error) {
    throw new KodelError(
      "CONNECTOR_UNAVAILABLE",
      `connector "${input.id}" did not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const timeouts = new Map(
    (manifest.tools ?? []).map((tool) => [tool.name, (tool.timeout_s ?? 60) * 1000]),
  );
  return {
    id: input.id,
    async listTools() {
      return pluginTools(manifest);
    },
    async callTool(tool, args, o) {
      try {
        const result = (await proc.request(
          "tools.call",
          { name: tool, args },
          Math.min(o.timeoutMs, timeouts.get(tool) ?? o.timeoutMs),
          o.signal,
        )) as ConnectorCallResult;
        return { content: Array.isArray(result?.content) ? result.content : [] };
      } catch (error) {
        // The tool's own failure is its error answer, with its message; the process going away is the connector's.
        if (error instanceof KodelError && error.code === "PLUGIN_FAILED") {
          throw new KodelError(
            "CONNECTOR_UNAVAILABLE",
            `connector "${input.id}": ${error.message}`,
          );
        }
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    },
    async close() {
      await proc.stop();
    },
  };
}
