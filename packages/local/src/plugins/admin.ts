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
import {
  defaultAutostart,
  KodelError,
  parseSourceAutostart,
  type SourceAutostart,
} from "@kodel-ai/pipeline-core";
import {
  LOCAL_SOURCE,
  type ProjectSettings,
  type TaskSourcePolicy,
  type TaskSourceSettings,
} from "@kodel-ai/pipeline-core/node";
import {
  type EffectivePolicies,
  effectivePolicies,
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
import { updateProjectSettings } from "../project-identity";
import { ProjectSecrets } from "../project-secrets";
import { projectHome, readProjectSettings } from "../project-settings";
import { resolveBase } from "../storage-paths";
import { fetchGitSource } from "./git-source";
import {
  type PolicyChange,
  readSourcePolicies,
  removeSourcePolicies,
  setSourcePolicies,
} from "./policies";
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
  /** The project's secrets (TASK-PSBC): the plugins read their variables from there. */
  secrets: ProjectSecrets;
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
  const project = relative(base, home.folder).split(sep).join("/");
  return {
    base,
    store: new PluginStore(base),
    secrets: new ProjectSecrets(base, project),
    project,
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
  /** What the source does now: who creates and moves its tasks, which of them the node starts on its own. */
  policies?: EffectivePolicies;
  /** Whether its tracker keeps labels (an `autostart` condition by labels needs them); absent when unread. */
  labels?: boolean;
}

const entryOf = (source: TaskSourceSettings): PluginEntry => ({
  ...source,
  from: source.from ?? "",
});

/** Who changes a policy, as the record names them: `terminal`, `local` or `device <id>`. */
export type PolicyActor = "terminal" | "local" | `device ${string}`;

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
  const kept = await readSourcePolicies(place.base, place.project);
  for (const source of await pluginSources(place)) {
    const id = source.kind.slice("plugin:".length);
    const status: PluginStatus = {
      id,
      source: source.name,
      from: source.from ?? "",
      state: "broken",
      options: source.options,
      policies: effectivePolicies(kept.sources[source.kind], source, defaultAutostart(source.kind)),
    };
    try {
      // The manifest alone (data): the form and the secrets are shown even when the options do not fit yet.
      const from = parseFrom(source.from ?? "");
      const manifest = (await inspectPlugin(place.store.sourceDir(id, from), id)).manifest;
      if (manifest.options) status.options_schema = manifest.options;
      status.labels = manifest.tasks?.capabilities.labels === true;
      status.secrets = await place.secrets.status(manifest.env);
    } catch {
      // said below, by the full inspection
    }
    try {
      const c = await place.store.inspect(place.project, id, entryOf(source));
      status.summary = c.summary;
      if (c.record) status.record = c.record;
      status.state =
        (c.bundled && c.changed.length === 0) || c.accepted || (c.record && c.changed.length === 0)
          ? "trusted"
          : !c.record
            ? "untrusted"
            : "changed";
      if (c.record && c.changed.length > 0) status.changed = c.changed;
      status.secrets = await place.secrets.status(c.manifest.env);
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
  /** The key prefix of the tracker's tasks; without it, the source's own, else one made from the plugin id. */
  prefix?: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: SourceAutostart;
  /** Who adds it, for the record of the policies. */
  by?: PolicyActor;
  now?: Date;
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
  const kind = pluginKind(id);
  // Read, checked and written under the settings' lock: a change made meanwhile is not written over.
  await updateProjectSettings(place.home, (settings) =>
    addedSource(place, input, { id, kind, from }, settings),
  );
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status)
    throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" was added but cannot be read back`);
  return status;
}

/** The settings with the plugin's source added or replaced, its policies set at the node. */
async function addedSource(
  place: PluginPlace,
  input: AddPlugin,
  { id, kind, from }: { id: string; kind: string; from: PluginFrom },
  settings: ProjectSettings,
): Promise<ProjectSettings> {
  const others = settings.tasks.sources.filter((s) => s.kind !== kind);
  const previous = settings.tasks.sources.find((s) => s.kind === kind);
  const next: Record<string, unknown> = {
    kind,
    ...(input.name
      ? { name: input.name }
      : previous && previous.name !== id
        ? { name: previous.name }
        : {}),
    prefix:
      input.prefix ??
      previous?.prefix ??
      defaultPrefix(
        id,
        others.map((s) => s.prefix ?? (s.kind === "local" ? "TASK" : "")),
      ),
    options: input.options ?? previous?.options ?? {},
    from: formatFrom(from),
  };
  // Check the plugin before anything is written; options that do not fit yet are written all the same, so the
  // window can draw their form from the manifest, and the plugin cannot be trusted until they fit.
  try {
    await place.store.inspect(place.project, id, next as PluginEntry);
  } catch (e) {
    if (!(e instanceof KodelError && e.code === "CONFIG_INVALID" && e.details?.plugin === id))
      throw e;
  }
  // The policies are the node's, not the settings file's: the ones given, else the ones kept, else what the
  // settings held (an entry written before the policies moved), else nothing allowed.
  const by = input.by ?? "terminal";
  const now = input.now ?? new Date();
  await setSourcePolicies(
    place.base,
    place.project,
    kind,
    {
      create: previous?.create ?? "off",
      transition: previous?.transition ?? "off",
      autostart: defaultAutostart(kind),
    },
    by,
    now,
    { only_if_absent: true },
  );
  const given: PolicyChange = {
    ...(input.create === undefined ? {} : { create: input.create }),
    ...(input.transition === undefined ? {} : { transition: input.transition }),
    ...(input.autostart === undefined ? {} : { autostart: input.autostart }),
  };
  if (Object.keys(given).length > 0) {
    await setSourcePolicies(place.base, place.project, kind, given, by, now);
  }
  return {
    ...settings,
    tasks: { ...settings.tasks, sources: [...others, next as unknown as TaskSourceSettings] },
  };
}

/**
 * The prefix of a plugin's keys when the person gave none: GH for the bundled GitHub plugin, else the letters and
 * digits of its id in capitals, cut to six, with a number added when another source of the project has it.
 */
export function defaultPrefix(id: string, taken: readonly string[]): string {
  const letters = id.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const stem =
    id === "github"
      ? "GH"
      : /^[A-Z]/.test(letters)
        ? letters.slice(0, 6)
        : `P${letters.slice(0, 5)}`;
  const used = new Set(taken);
  if (!used.has(stem)) return stem;
  for (let n = 2; ; n++) if (!used.has(`${stem}${n}`)) return `${stem}${n}`;
}

/** Set the options of a plugin source; refused when they do not fit the manifest's schema. */
export async function setPluginOptions(
  place: PluginPlace,
  id: string,
  options: Record<string, unknown>,
): Promise<PluginStatus> {
  const kind = pluginKind(id);
  await updateProjectSettings(place.home, async (settings) => {
    const source = settings.tasks.sources.find((s) => s.kind === kind);
    if (!source)
      throw new KodelError("PLUGIN_NOT_FOUND", `no source of this project is the plugin "${id}"`);
    const next = { ...source, options };
    await place.store.inspect(place.project, id, entryOf(next));
    return {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: settings.tasks.sources.map((s) => (s.kind === kind ? next : s)),
      },
    };
  });
  const status = (await pluginStatuses(place)).find((s) => s.id === id);
  if (!status) throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" cannot be read back`);
  return status;
}

/** Remove the plugin's source and its trust record; the project's secrets stay, they may serve others. */
export async function removePluginSource(place: PluginPlace, id: string): Promise<void> {
  const kind = pluginKind(id);
  await updateProjectSettings(place.home, (settings) => {
    if (!settings.tasks.sources.some((s) => s.kind === kind)) {
      throw new KodelError("PLUGIN_NOT_FOUND", `no source of this project is the plugin "${id}"`);
    }
    const sources = settings.tasks.sources.filter((s) => s.kind !== kind);
    const removed = settings.tasks.sources.find((s) => s.kind === kind);
    const defaultCreate =
      removed && settings.tasks.default_create === removed.name
        ? "local"
        : settings.tasks.default_create;
    return { ...settings, tasks: { ...settings.tasks, sources, default_create: defaultCreate } };
  });
  await place.store.removeTrust(place.project, id);
  await removeSourcePolicies(place.base, place.project, kind);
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
  const record = await place.store.trust(place.project, id, entryOf(source), via, now, shown);
  // From here the trust no longer pins the settings' policies: the node keeps them, from the values they had.
  await setSourcePolicies(
    place.base,
    place.project,
    source.kind,
    {
      create: source.create,
      transition: source.transition,
      autostart: defaultAutostart(source.kind),
    },
    via.kind === "device" ? `device ${via.device}` : via.kind,
    now,
    { only_if_absent: true },
  );
  return record;
}

/** One task source of a project with its policies as they are now: the settings view and `kodel plugin policy`. */
export interface SourcePolicyView {
  name: string;
  kind: string;
  policies: EffectivePolicies;
}

/** The policies of every task source of the project, the local one included. */
export async function sourcePolicyViews(place: PluginPlace): Promise<SourcePolicyView[]> {
  const settings = await readProjectSettings(place.home);
  const kept = await readSourcePolicies(place.base, place.project);
  return settings.tasks.sources.map((source) => ({
    name: source.name,
    kind: source.kind,
    policies: effectivePolicies(kept.sources[source.kind], source, defaultAutostart(source.kind)),
  }));
}

/**
 * A person's change of the policies of the task source named `name` (the local one included): kept by the node, so
 * it never turns a plugin off. An `autostart` condition by labels needs a tracker that keeps labels.
 */
export async function setTaskSourcePolicies(
  place: PluginPlace,
  name: string,
  change: { create?: unknown; transition?: unknown; autostart?: unknown },
  by: PolicyActor,
  now: Date,
): Promise<SourcePolicyView> {
  const settings = await readProjectSettings(place.home);
  const source = settings.tasks.sources.find((s) => s.name === name);
  if (source === undefined) {
    throw new KodelError("INVALID_ARGUMENTS", `no task source of this project is named "${name}"`);
  }
  const policy = (what: string, v: unknown): TaskSourcePolicy | undefined => {
    if (v === undefined) return undefined;
    if (v === "off" || v === "person" || v === "agent") return v;
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${what} is off, person or agent, not "${String(v)}"`,
    );
  };
  const autostart =
    change.autostart === undefined ? undefined : parseSourceAutostart(change.autostart);
  if (typeof autostart === "object" && !(await keepsLabels(place, source))) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the tracker of the source "${name}" keeps no labels, so its autostart cannot depend on them; choose off or all`,
    );
  }
  const create = policy("create", change.create);
  const transition = policy("transition", change.transition);
  await setSourcePolicies(
    place.base,
    place.project,
    source.kind,
    {
      ...(create === undefined ? {} : { create }),
      ...(transition === undefined ? {} : { transition }),
      ...(autostart === undefined ? {} : { autostart }),
    },
    by,
    now,
  );
  const view = (await sourcePolicyViews(place)).find((v) => v.name === name);
  if (view === undefined) throw new KodelError("INVALID_ARGUMENTS", `the source "${name}" is gone`);
  return view;
}

async function keepsLabels(place: PluginPlace, source: TaskSourceSettings): Promise<boolean> {
  if (source.kind === LOCAL_SOURCE) return true;
  if (!source.kind.startsWith("plugin:") || source.from === undefined) return false;
  const id = source.kind.slice("plugin:".length);
  try {
    const from = parseFrom(source.from);
    const manifest = (await inspectPlugin(place.store.sourceDir(id, from), id)).manifest;
    return manifest.tasks?.capabilities.labels === true;
  } catch {
    return false;
  }
}

export async function untrustPluginSource(place: PluginPlace, id: string): Promise<boolean> {
  return place.store.removeTrust(place.project, id);
}

/**
 * The variables of the trusted plugins of these projects and where each is passed on: what the node withholds from
 * every agent it starts (`setWithheldVariables`). A name the project gives its agents (a secret marked `agents`,
 * TASK-PSBC) is passed under the project's root.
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
    const passed = await place.secrets.forAgents().catch(() => ({}) as Record<string, string>);
    for (const s of statuses) {
      for (const name of s.summary?.reads ?? []) {
        rules.push({ name, passUnder: name in passed ? [place.root] : [] });
      }
    }
  }
  return rules;
}

/**
 * What the agents of these projects get (TASK-PSBC): each project's secrets marked `agents`, under its root only
 * (`setSuppliedVariables`).
 */
export async function suppliedValuesOf(
  places: PluginPlace[],
): Promise<{ name: string; root: string; value: string }[]> {
  const out: { name: string; root: string; value: string }[] = [];
  for (const place of places) {
    const passed = await place.secrets.forAgents().catch(() => ({}) as Record<string, string>);
    for (const [name, value] of Object.entries(passed)) out.push({ name, root: place.root, value });
  }
  return out;
}

/** Every secret value these projects keep: what the node redacts, as literals, from all it writes. */
export async function secretValuesOf(places: PluginPlace[]): Promise<string[]> {
  const out: string[] = [];
  for (const place of places) out.push(...(await place.secrets.values().catch(() => [])));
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
