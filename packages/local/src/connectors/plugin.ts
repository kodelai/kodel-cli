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
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type CatalogEntry,
  type ConnectorCallResult,
  type ConnectorTool,
  connectorConfigText,
  KodelError,
  type ProcessSandbox,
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
import { realPath } from "../real-path";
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

/**
 * Keep the copy of the code the person approved: the one that runs. It is made of the bytes `inspected` hashed (a file
 * changed since is refused, `PLUGIN_UNTRUSTED`), so `verified/<hash>` always holds the tree of that hash.
 */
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
  /** The hash the person's approval pins (`ConnectorApproval.config`): the code that runs must be of it. */
  approved: string;
  /** The values of the variables the manifest declares, by name, from the secrets. */
  secrets(names: readonly string[]): Promise<Record<string, string>>;
  env?: Record<string, string | undefined>;
  onLog?: (line: string) => void;
}

/** A connection to a plugin connector: its process, started with the verified copy, serving its tools only. */
export async function connectToolsPlugin(input: PluginConnectInput): Promise<McpConnection> {
  const t = input.entry.transport;
  if (t.kind !== "plugin") throw new Error("not a plugin connector");
  const unavailable = (why: string) =>
    new KodelError("CONNECTOR_UNAVAILABLE", `connector "${input.id}": ${why}`);
  // One reading of the folder is checked against the approval and is what is copied and run: code swapped after the
  // check never runs.
  let inspected: InspectedPlugin;
  try {
    inspected = await inspectToolsPlugin(input.id, t, input.base);
  } catch (error) {
    throw unavailable(error instanceof Error ? error.message : String(error));
  }
  if (pluginConfigHash(input.entry, inspected) !== input.approved) {
    throw unavailable(
      `its plugin changed since the person approved it: kodel connector approve ${input.id}`,
    );
  }
  const checked = validateOptions(inspected.manifest.options, t.options);
  if (!checked.ok) {
    throw unavailable(`its options do not fit its plugin: ${checked.issues.join("; ")}`);
  }
  let root: string;
  try {
    root = await keepVerifiedCopy(input.base, inspected);
  } catch (error) {
    throw unavailable(error instanceof Error ? error.message : String(error));
  }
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
        return {
          content: Array.isArray(result?.content) ? result.content : [],
          ...(result?.isError === true ? { isError: true } : {}),
        };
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
  /** The plugin's folder as it is: nothing is approved. It is read once, and that reading is copied and run. */
  folder: string;
  tool: string;
  args: Record<string, unknown>;
  options?: Record<string, unknown>;
  /** The values of the variables the manifest declares, as the one who tries it gives them; never the node's secrets. */
  env?: Record<string, string>;
  /** The variables the host script and Node are found by (`KODEL_PLUGIN_HOST`, `KODEL_NODE`). */
  hostEnv?: Record<string, string | undefined>;
  /** Its scratch folder (`host.storageDir`); one in the try's own folder when absent (always, in a sandbox). */
  storageDir?: string;
  /**
   * The sandbox the try runs in, its area the try's own folder (the copy of the plugin, its host script, its scratch
   * folder): an agent's plugin never runs with the node's rights (`plugin_try_tool`). Absent: Node's `--permission`
   * alone, for the person's own `kodel plugin test`.
   */
  sandbox?: ProcessSandbox;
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
 * One call of a tool of a plugin folder, untrusted (TASK-YX58, `kodel plugin test --tool`, `plugin_try_tool` of the
 * session that develops a plugin). The folder is read once; a private copy of exactly those bytes runs (a link made in
 * the folder afterwards is never followed), in the given sandbox and under Node's `--permission`, reading that copy and
 * writing a scratch folder, with only the variables given. The arguments are checked against the tool's declared
 * input first. Nothing is recorded or approved, and the try's folder is removed after it.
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
  const env: Record<string, string> = {};
  for (const name of manifest.env) {
    const v = input.env?.[name];
    if (v !== undefined) env[name] = v;
  }
  const area = await realPath(await mkdtemp(join(tmpdir(), `kodel-try-${manifest.id}-`)));
  const sandbox = input.sandbox;
  try {
    const root = join(area, "plugin");
    await copyTree(inspected.root, inspected.tree, root);
    const storageDir =
      sandbox === undefined && input.storageDir !== undefined
        ? input.storageDir
        : join(area, "storage");
    await mkdir(storageDir, { recursive: true, mode: 0o700 });
    let hostScript = defaultPluginHost(input.hostEnv ?? process.env);
    if (sandbox !== undefined) {
      // kodel's own folder may be closed to the sandbox (a checkout in the home folder): the host goes with the copy,
      // named as the module it is, since no package.json beside it says so.
      const copied = join(
        area,
        "host",
        basename(hostScript).replace(/\.js$/, ".mjs").replace(/\.ts$/, ".mts"),
      );
      await mkdir(join(area, "host"), { recursive: true });
      await writeFile(copied, await readFile(hostScript));
      hostScript = copied;
    }
    const proc = new PluginProcess({
      plugin: manifest.id,
      hostScript,
      root,
      entry: join(root, ...manifest.entry.split("/")),
      storageDir,
      env,
      options: options.options,
      surfaces: ["tools"],
      serve: ["tools"],
      tools: (manifest.tools ?? []).map((t) => t.name),
      onLog: (line) => log.push(line),
      ...(sandbox === undefined
        ? {}
        : {
            wrap: (spawn: { argv: string[]; cwd: string; env: Record<string, string> }) =>
              sandbox.wrap({ ...spawn, area }),
          }),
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
        result: {
          content: Array.isArray(result?.content) ? result.content : [],
          ...(result?.isError === true ? { isError: true } : {}),
        },
      });
    } catch (error) {
      return done({ ok: false, problem: error instanceof Error ? error.message : String(error) });
    } finally {
      await proc.stop();
    }
  } finally {
    await rm(area, { recursive: true, force: true });
    await sandbox?.release(area).catch(() => undefined);
  }
}
