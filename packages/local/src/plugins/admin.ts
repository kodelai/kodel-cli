/**
 * The person's actions on the plugins of a project (TASK-PC62, docs/plans/plugin_design.md,
 * "Installing from the window"): add a tracker plugin as a task source, update it to another commit,
 * remove it, set its secrets, trust it. The CLI (`kodel plugin …`) and the node's API (`/v1/plugins…`)
 * both call these; neither the agent's tools nor a worker's server do.
 *
 * Nothing here runs plugin code: adding fetches files and reads the manifest; trust records hashes.
 */
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { TaskSourcePolicy, TaskSourceSettings } from "@kodel-ai/pipeline-core/node";
import {
  formatFrom,
  type ObjectSchema,
  type PluginFrom,
  parseFrom,
  pluginKind,
  type TrustHashes,
  type TrustRecord,
  type TrustSummary,
  type TrustVia,
} from "@kodel-ai/pipeline-core/plugins";
import { projectHome, readProjectSettings, writeProjectSettings } from "../project-settings";
import { resolveBase } from "../storage-paths";
import { fetchGitSource } from "./git-source";
import { PluginSecrets } from "./secrets";
import { type PluginEntry, PluginStore } from "./store";
import { inspectPlugin } from "./tree";

/** Where a git source waits while its manifest is read for its id. */
const INCOMING = "incoming";

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

export interface PluginPlace {
  base: string;
  store: PluginStore;
  secrets: PluginSecrets;
  /** The project's folder relative to the base: the key of its trust records. */
  project: string;
  root: string;
  home: Awaited<ReturnType<typeof projectHome>>;
}

/** Where the plugins of the project at `root` are kept on this node. */
export async function pluginPlace(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<PluginPlace> {
  const base = resolveBase(env);
  const home = await projectHome(root, env);
  return {
    base,
    store: new PluginStore(base),
    secrets: new PluginSecrets(base),
    project: relative(base, home.folder).split(sep).join("/"),
    root: home.root,
    home,
  };
}

export type PluginState =
  | "trusted"
  /** Trusted once; the code, the manifest or the source entry changed since. */
  | "changed"
  | "untrusted"
  /** It cannot be read: no folder, a bad manifest, options that do not fit. */
  | "broken";

export interface PluginStatus {
  id: string;
  /** The source's name in tasks.sources. */
  source: string;
  from: string;
  state: PluginState;
  changed?: ("code" | "manifest" | "config")[];
  problem?: { code: string; message: string };
  summary?: TrustSummary;
  record?: TrustRecord;
  /** For each variable the manifest declares: whether the node's secret store holds it. */
  secrets?: Record<string, boolean>;
  /** The manifest's schema of the options, for the form of the window; read even when the options do not fit it. */
  options_schema?: ObjectSchema;
  /** The options as the person's settings hold them. */
  options?: Record<string, unknown>;
}

const entryOf = (source: TaskSourceSettings): PluginEntry => ({
  ...source,
  from: source.from ?? "",
});

async function pluginSources(place: PluginPlace): Promise<TaskSourceSettings[]> {
  const settings = await readProjectSettings(place.home);
  return settings.tasks.sources.filter((s) => s.kind.startsWith("plugin:") && s.from !== undefined);
}

async function sourceOf(place: PluginPlace, id: string): Promise<TaskSourceSettings> {
  const found = (await pluginSources(place)).find((s) => s.kind === pluginKind(id));
  if (!found) {
    throw new KodelError(
      "PLUGIN_NOT_FOUND",
      `no source of this project is the plugin "${id}"`,
      undefined,
      {
        plugin: id,
      },
    );
  }
  return found;
}

/** The status of every plugin source of the project: data only. */
export async function pluginStatuses(place: PluginPlace): Promise<PluginStatus[]> {
  const out: PluginStatus[] = [];
  for (const source of await pluginSources(place)) {
    const id = source.kind.slice("plugin:".length);
    const status: PluginStatus = {
      id,
      source: source.name,
      from: source.from ?? "",
      state: "broken",
      options: source.options,
    };
    try {
      // The manifest alone (data): the form and the secrets are shown even when the options do not fit yet.
      const from = parseFrom(source.from ?? "");
      const manifest = (await inspectPlugin(place.store.sourceDir(id, from), id)).manifest;
      if (manifest.options) status.options_schema = manifest.options;
      status.secrets = await place.secrets.status(id, manifest.env);
    } catch {
      // said below, by the full inspection
    }
    try {
      const c = await place.store.inspect(place.project, id, entryOf(source));
      status.summary = c.summary;
      if (c.record) status.record = c.record;
      status.state = !c.record ? "untrusted" : c.changed.length > 0 ? "changed" : "trusted";
      if (c.record && c.changed.length > 0) status.changed = c.changed;
      status.secrets = await place.secrets.status(id, c.manifest.env);
    } catch (e) {
      if (!(e instanceof KodelError)) throw e;
      status.problem = { code: e.code, message: e.message };
    }
    out.push(status);
  }
  return out;
}

export interface AddPlugin {
  /** A git url, with `ref` (a branch, a tag or a commit); or an absolute folder on this node. */
  git?: { url: string; ref: string; subdir?: string };
  folder?: string;
  /** The key prefix of the tracker's tasks. */
  prefix: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  pass_env?: string[];
}

/**
 * Add a tracker plugin as a task source of the project, or replace the source of that plugin (an
 * update to another commit, new options). Fetches a git source, reads the manifest, writes the source
 * entry into the person's settings. Never trusts: the answer is what a person reads before trusting.
 */
export async function addPluginSource(place: PluginPlace, input: AddPlugin): Promise<PluginStatus> {
  if ((input.git === undefined) === (input.folder === undefined)) {
    throw new KodelError("INVALID_ARGUMENTS", "give a git url and ref, or a folder on this node");
  }
  let from: PluginFrom;
  let id: string;
  if (input.git) {
    // The id is the manifest's: fetch under a provisional name, read it, then move it to its own place.
    const commit = await fetchGitSource(place.store, INCOMING, input.git.url, input.git.ref);
    const sub = input.git.subdir ? { subdir: input.git.subdir } : {};
    const probe: PluginFrom = { kind: "git", url: input.git.url, commit, ...sub };
    id = (await inspectPlugin(place.store.sourceDir(INCOMING, probe))).manifest.id;
    const dest = place.store.gitDir(id, commit);
    if (!(await exists(dest))) {
      await mkdir(dirname(dest), { recursive: true });
      await rename(place.store.gitDir(INCOMING, commit), dest);
    } else {
      await rm(place.store.gitDir(INCOMING, commit), { recursive: true, force: true });
    }
    from = probe;
  } else {
    from = parseFrom(input.folder as string);
    id = (await inspectPlugin(place.store.sourceDir("", from))).manifest.id;
  }
  const settings = await readProjectSettings(place.home);
  const kind = pluginKind(id);
  const others = settings.tasks.sources.filter((s) => s.kind !== kind);
  const previous = settings.tasks.sources.find((s) => s.kind === kind);
  const next: Record<string, unknown> = {
    kind,
    ...(input.name
      ? { name: input.name }
      : previous && previous.name !== id
        ? { name: previous.name }
        : {}),
    prefix: input.prefix,
    options: input.options ?? previous?.options ?? {},
    create: input.create ?? previous?.create ?? "off",
    transition: input.transition ?? previous?.transition ?? "off",
    from: formatFrom(from),
    ...(input.pass_env?.length ? { pass_env: input.pass_env } : {}),
  };
  // Check the plugin before anything is written; options that do not fit yet are written all the same, so the
  // window can draw their form from the manifest, and the plugin cannot be trusted until they fit.
  try {
    await place.store.inspect(place.project, id, next as PluginEntry);
  } catch (e) {
    if (!(e instanceof KodelError && e.code === "CONFIG_INVALID" && e.details?.plugin === id))
      throw e;
  }
  await writeProjectSettings(place.home, {
    ...settings,
    tasks: { ...settings.tasks, sources: [...others, next as unknown as TaskSourceSettings] },
  });
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status)
    throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" was added but cannot be read back`);
  return status;
}

/** Set the options of a plugin source; refused when they do not fit the manifest's schema. */
export async function setPluginOptions(
  place: PluginPlace,
  id: string,
  options: Record<string, unknown>,
): Promise<PluginStatus> {
  const settings = await readProjectSettings(place.home);
  const kind = pluginKind(id);
  const source = settings.tasks.sources.find((s) => s.kind === kind);
  if (!source)
    throw new KodelError("PLUGIN_NOT_FOUND", `no source of this project is the plugin "${id}"`);
  const next = { ...source, options };
  await place.store.inspect(place.project, id, entryOf(next));
  await writeProjectSettings(place.home, {
    ...settings,
    tasks: {
      ...settings.tasks,
      sources: settings.tasks.sources.map((s) => (s.kind === kind ? next : s)),
    },
  });
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status) throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" cannot be read back`);
  return status;
}

/** Remove the plugin's source, its trust record and its secrets. */
export async function removePluginSource(place: PluginPlace, id: string): Promise<void> {
  const settings = await readProjectSettings(place.home);
  const kind = pluginKind(id);
  if (!settings.tasks.sources.some((s) => s.kind === kind)) {
    throw new KodelError("PLUGIN_NOT_FOUND", `no source of this project is the plugin "${id}"`);
  }
  const sources = settings.tasks.sources.filter((s) => s.kind !== kind);
  const removed = settings.tasks.sources.find((s) => s.kind === kind);
  const defaultCreate =
    removed && settings.tasks.default_create === removed.name
      ? "local"
      : settings.tasks.default_create;
  await writeProjectSettings(place.home, {
    ...settings,
    tasks: { ...settings.tasks, sources, default_create: defaultCreate },
  });
  await place.store.removeTrust(place.project, id);
  await place.secrets.remove(id);
}

/** Trust the plugin as it is now (or exactly as it was shown: `shown`). */
export async function trustPluginSource(
  place: PluginPlace,
  id: string,
  via: TrustVia,
  now: Date,
  shown?: TrustHashes,
): Promise<TrustRecord> {
  const source = await sourceOf(place, id);
  return place.store.trust(place.project, id, entryOf(source), via, now, shown);
}

export async function untrustPluginSource(place: PluginPlace, id: string): Promise<boolean> {
  return place.store.removeTrust(place.project, id);
}

/** Set or clear one secret of a plugin source; the name must be one its manifest declares. */
export async function setPluginSecret(
  place: PluginPlace,
  id: string,
  name: string,
  value: string | undefined,
): Promise<Record<string, boolean>> {
  const source = await sourceOf(place, id);
  const c = await place.store.inspect(place.project, id, entryOf(source));
  if (!c.manifest.env.includes(name)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `plugin "${id}" does not read ${name}; it reads ${c.manifest.env.join(", ") || "no variable"}`,
    );
  }
  await place.secrets.set(id, name, value);
  return place.secrets.status(id, c.manifest.env);
}

/**
 * The variables of the trusted plugins of these projects and where each is passed on (`pass_env`):
 * what the node withholds from every agent it starts (`setWithheldVariables`).
 */
export async function withheldRulesOf(
  places: PluginPlace[],
): Promise<{ name: string; passUnder: string[] }[]> {
  const rules: { name: string; passUnder: string[] }[] = [];
  for (const place of places) {
    let statuses: PluginStatus[];
    try {
      statuses = await pluginStatuses(place);
    } catch {
      continue;
    }
    const sources = await pluginSources(place).catch(() => []);
    for (const s of statuses) {
      for (const name of s.summary?.reads ?? []) {
        const pass = sources.find((x) => x.kind === pluginKind(s.id))?.pass_env ?? [];
        rules.push({ name, passUnder: pass.includes(name) ? [place.root] : [] });
      }
    }
  }
  return rules;
}

/**
 * The values the agents of these projects get for the names their plugin sources pass on (`pass_env`,
 * TASK-PSBC): for each trusted plugin, the names it reads that its source passes, from its secret store, else
 * from the node's environment. Only for the agents under the project's root (`setSuppliedVariables`).
 */
export async function suppliedValuesOf(
  places: PluginPlace[],
  env: Record<string, string | undefined>,
): Promise<{ name: string; root: string; value: string }[]> {
  const out: { name: string; root: string; value: string }[] = [];
  for (const place of places) {
    let statuses: PluginStatus[];
    try {
      statuses = await pluginStatuses(place);
    } catch {
      continue;
    }
    const sources = await pluginSources(place).catch(() => []);
    for (const s of statuses) {
      if (s.state !== "trusted") continue;
      const pass = sources.find((x) => x.kind === pluginKind(s.id))?.pass_env ?? [];
      const names = (s.summary?.reads ?? []).filter((n) => pass.includes(n));
      if (names.length === 0) continue;
      const values = await place.secrets
        .valuesFor(s.id, names, env as NodeJS.ProcessEnv)
        .catch(() => ({}) as Record<string, string>);
      for (const [name, value] of Object.entries(values))
        out.push({ name, root: place.root, value });
    }
  }
  return out;
}

/** The source of a `from`, or undefined when it cannot be read. */
export function parseFromSafe(value: string): PluginFrom | undefined {
  try {
    return parseFrom(value);
  } catch {
    return undefined;
  }
}
