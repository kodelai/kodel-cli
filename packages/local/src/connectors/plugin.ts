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
import {
  PLUGIN_VERSION_REF,
  type PluginManifest,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { preparedVersion } from "../plugins/dev";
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

/**
 * Read the plugin of a connector as data: its manifest (which must declare `tools`), its tree. No code runs. A version
 * of a plugin developed on the node (`plugin:<id>@v<N>`) is read from its copy, checked against its acceptance.
 */
export async function inspectToolsPlugin(
  id: string,
  t: PluginTransport,
  base: string,
): Promise<InspectedPlugin> {
  const version = PLUGIN_VERSION_REF.exec(t.from);
  const inspected =
    version === null
      ? await inspectPlugin(pluginFolderOf(t), id)
      : await inspectPlugin(
          (await preparedVersion(base, version[1] as string, Number(version[2]))).dir,
          version[1] as string,
        );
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
  const inspected = await inspectToolsPlugin(input.id, t, input.base);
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

export interface TryToolInput {
  /** The plugin's folder as it is: nothing is approved or copied. */
  folder: string;
  tool: string;
  args: Record<string, unknown>;
  options?: Record<string, unknown>;
  /** The values of the variables the manifest declares, as the one who tries it gives them; never the node's secrets. */
  env?: Record<string, string>;
  /** The variables the host script and Node are found by (`KODEL_PLUGIN_HOST`, `KODEL_NODE`). */
  hostEnv?: Record<string, string | undefined>;
  /** Its scratch folder (`host.storageDir`); a fresh one in the system's temporary folder when absent. */
  storageDir?: string;
  signal?: AbortSignal;
}

export interface TryToolResult {
  ok: boolean;
  result?: ConnectorCallResult;
  /** Why it did not answer: its arguments do not fit, it did not start, it failed. */
  problem?: string;
  /** What it wrote to its log while it ran. */
  log: string[];
  ms: number;
}

/**
 * One call of a tool of a plugin folder, untrusted (TASK-YX58, `kodel plugin test --tool`, `plugin_try_tool` of the session that develops a plugin): the
 * process reads the folder as it is and writes a scratch folder, under Node's `--permission`, with only the variables
 * given. The arguments are checked against the tool's declared input first. Nothing is recorded or approved.
 */
export async function tryPluginTool(input: TryToolInput): Promise<TryToolResult> {
  const started = Date.now();
  const log: string[] = [];
  const done = (r: Omit<TryToolResult, "log" | "ms">): TryToolResult => ({
    ...r,
    log,
    ms: Date.now() - started,
  });
  const inspected = await inspectPlugin(input.folder);
  const manifest = inspected.manifest;
  const decl = manifest.tools?.find((t) => t.name === input.tool);
  if (decl === undefined) {
    return done({
      ok: false,
      problem: `plugin "${manifest.id}" declares no tool "${input.tool}" (${(manifest.tools ?? []).map((t) => t.name).join(", ") || "no tools"})`,
    });
  }
  const args = validateOptions(decl.input, input.args);
  if (!args.ok)
    return done({
      ok: false,
      problem: `the arguments do not fit its input: ${args.issues.join("; ")}`,
    });
  const options = validateOptions(manifest.options, input.options ?? {});
  if (!options.ok)
    return done({ ok: false, problem: `the options do not fit: ${options.issues.join("; ")}` });
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const storageDir =
    input.storageDir ?? (await mkdtemp(join(tmpdir(), `kodel-try-${manifest.id}-`)));
  const env: Record<string, string> = {};
  for (const name of manifest.env) {
    const v = input.env?.[name];
    if (v !== undefined) env[name] = v;
  }
  const proc = new PluginProcess({
    plugin: manifest.id,
    hostScript: defaultPluginHost(input.hostEnv ?? process.env),
    root: inspected.root,
    entry: join(inspected.root, ...manifest.entry.split("/")),
    storageDir,
    env,
    options: options.options,
    surfaces: ["tools"],
    serve: ["tools"],
    tools: (manifest.tools ?? []).map((t) => t.name),
    onLog: (line) => log.push(line),
  });
  try {
    await proc.start();
  } catch (error) {
    return done({
      ok: false,
      problem: `it did not start: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  try {
    const result = (await proc.request(
      "tools.call",
      { name: input.tool, args: args.options },
      (decl.timeout_s ?? 60) * 1000,
      input.signal,
    )) as ConnectorCallResult;
    return done({
      ok: true,
      result: { content: Array.isArray(result?.content) ? result.content : [] },
    });
  } catch (error) {
    return done({ ok: false, problem: error instanceof Error ? error.message : String(error) });
  } finally {
    await proc.stop();
  }
}
