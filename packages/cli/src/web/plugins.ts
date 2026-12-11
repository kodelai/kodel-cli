/**
 * The plugins of a project as the window manages them (TASK-PC62, docs/plans/plugin_design.md,
 * "Installing from the window"): the node's side of `/v1/projects/{id}/plugins…`. Adding, updating,
 * options and secrets change only data on the node; trust is the one step that lets code run. A paired
 * device has the rights of a call from this machine (TASK-PSBC), so it may do all of them; the trust
 * record and the audit name the device.
 */

import {
  addPluginSource,
  NodeSecrets,
  type PluginDoctorReport,
  type PluginPlace,
  type PluginStatus,
  parseFromSafe,
  pluginDoctor,
  pluginPlace,
  pluginStatuses,
  readGitHubCredential,
  readRegistry,
  removePluginSource,
  type SecretView,
  type SourcePolicyView,
  secretNameProblem,
  secretValuesOf,
  setPluginOptions,
  setSuppliedVariables,
  setTaskSourcePolicies,
  setWithheldVariables,
  sourcePolicyViews,
  suppliedValuesOf,
  trustPluginSource,
  untrustPluginSource,
  VoiceSecrets,
  withheldRulesOf,
} from "@kodel-ai/local";
import { KodelError, setKnownSecrets } from "@kodel-ai/pipeline-core";
import type { TaskSourcePolicy } from "@kodel-ai/pipeline-core/node";
import type { TrustHashes, TrustVia } from "@kodel-ai/pipeline-core/plugins";
import type { AdminResult } from "./admin";

export interface PluginsView {
  plugins: PluginStatus[];
  /** Every task source of the project with its policies, the local one included. */
  sources: SourcePolicyView[];
}

/** A person's change of a source's policies; only the keys given change. */
export interface PolicyBody {
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  autostart?: unknown;
}

export interface AddPluginBody {
  git?: { url: string; ref?: string; path?: string };
  folder?: string;
  prefix?: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
}

/** A secret of a project as the window shows it (TASK-PSBC): never its value. */
export interface ProjectSecretView {
  name: string;
  set: boolean;
  /** It stands for the node's sign-in of that name, read when it is used, in place of a value. */
  link?: "github";
  set_by?: string;
  set_at?: number;
  expires_at?: number;
  /** Given to the project's agents and to the command steps of its runs. */
  agents: boolean;
  /** Who uses it, by its name: `plugin:<id>` for a plugin that reads it, `agents`. */
  used_by: string[];
}

export interface SecretInput {
  name: string;
  value?: string;
  /** In place of `value`: a link to the node's GitHub sign-in, read when it is used (`docs/daemon.md`, "Connect GitHub"). */
  from?: "github";
  expires_at?: number | null;
  agents?: boolean;
}

export interface NodePlugins {
  list(project: string): Promise<AdminResult<PluginsView>>;
  add(project: string, body: AddPluginBody): Promise<AdminResult<{ plugin: PluginStatus }>>;
  update(
    project: string,
    plugin: string,
    ref?: string,
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  remove(project: string, plugin: string): Promise<AdminResult<Record<never, never>>>;
  options(
    project: string,
    plugin: string,
    options: Record<string, unknown>,
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  /** The project's secrets, set or needed by a plugin, without their values. */
  secrets(project: string): Promise<AdminResult<{ secrets: ProjectSecretView[] }>>;
  /** `by`: who sets it, `local` or `device <id>`. */
  setSecret(
    project: string,
    input: SecretInput,
    by: string,
  ): Promise<AdminResult<{ secret: ProjectSecretView }>>;
  removeSecret(project: string, name: string): Promise<AdminResult<{ removed: boolean }>>;
  /** `local`: the call comes from this machine. */
  trust(
    project: string,
    plugin: string,
    hashes: TrustHashes,
    caller: { local: boolean; device: string },
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  untrust(project: string, plugin: string): Promise<AdminResult<Record<never, never>>>;
  /** What `kodel plugin doctor` says, for the board's banner: trust, options, secrets, the sign-in, verify. */
  doctor(project: string): Promise<AdminResult<{ doctor: PluginDoctorReport }>>;
  /** A person's change of the policies of a task source; `by`: `local` or `device <id>`. */
  policies(
    project: string,
    source: string,
    body: PolicyBody,
    by: string,
  ): Promise<AdminResult<{ source: SourcePolicyView }>>;
}

const STATUS: Partial<Record<string, number>> = {
  PLUGIN_NOT_FOUND: 404,
  PLUGIN_INVALID: 422,
  PLUGIN_UNTRUSTED: 409,
  CONFIG_INVALID: 422,
  INVALID_ARGUMENTS: 400,
  UNSUPPORTED_FORMAT: 422,
};

const failure = (e: unknown) => {
  if (e instanceof KodelError) {
    return {
      ok: false as const,
      status: STATUS[e.code] ?? 400,
      code: e.code.toLowerCase(),
      message: e.message,
    };
  }
  throw e;
};

export interface NodePluginsOptions {
  base: string;
  env: Record<string, string | undefined>;
  /** The checkout of a project of the registry, or undefined for an id it does not have. */
  rootOf(project: string): Promise<string | undefined>;
  now?: () => Date;
}

/**
 * The variables of the trusted plugins of every project of the node, withheld from every agent it starts (decision
 * 3); the secrets each project gives its agents; and every secret value, which the node redacts from all it writes
 * (TASK-PSBC). Called when the node starts and after every change of a plugin or a secret.
 */
export async function refreshWithheldVariables(
  base: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const registry = await readRegistry(base).catch(() => undefined);
  const places: PluginPlace[] = [];
  for (const p of registry?.projects ?? []) {
    try {
      places.push(await pluginPlace(p.path, env));
    } catch {
      // a project whose settings cannot be read has no plugin to withhold
    }
  }
  setWithheldVariables(await withheldRulesOf(places));
  setSuppliedVariables(await suppliedValuesOf(places));
  // The node's own GitHub token is redacted like every secret of a project.
  const github = await readGitHubCredential(base).catch(() => undefined);
  // And so are the node's own secrets, which its connectors read (docs/connectors.md).
  const node = await new NodeSecrets(base).values().catch(() => []);
  // And the keys of its voice providers (docs/voice.md).
  const voice = await new VoiceSecrets(base).values().catch(() => []);
  setKnownSecrets([
    ...(await secretValuesOf(places)),
    ...node,
    ...voice,
    ...(github === undefined ? [] : [github.token]),
  ]);
}

/** The secrets of a project with who uses each: set ones, and names a plugin reads that are not set. */
async function secretViews(p: PluginPlace): Promise<ProjectSecretView[]> {
  const stored = await p.secrets.list();
  const readers = new Map<string, string[]>();
  for (const s of await pluginStatuses(p)) {
    for (const name of Object.keys(s.secrets ?? {})) {
      readers.set(name, [...(readers.get(name) ?? []), `plugin:${s.id}`]);
    }
  }
  const views: ProjectSecretView[] = stored.map((s: SecretView) => ({
    name: s.name,
    set: true,
    ...(s.link === undefined ? {} : { link: s.link }),
    set_by: s.set_by,
    set_at: s.set_at,
    ...(s.expires_at === undefined ? {} : { expires_at: s.expires_at }),
    agents: s.agents,
    used_by: [...(readers.get(s.name) ?? []), ...(s.agents ? ["agents"] : [])],
  }));
  for (const [name, by] of readers) {
    if (!stored.some((s) => s.name === name)) {
      views.push({ name, set: false, agents: false, used_by: by });
    }
  }
  return views.sort((a, b) => a.name.localeCompare(b.name));
}

export function nodePlugins(o: NodePluginsOptions): NodePlugins {
  const place = async (project: string): Promise<PluginPlace | undefined> => {
    const root = await o.rootOf(project);
    return root === undefined ? undefined : pluginPlace(root, o.env);
  };
  const unknown = {
    ok: false as const,
    status: 404,
    code: "unknown_project",
    message: "No project is registered under this id.",
  };
  const status = async (p: PluginPlace, id: string): Promise<PluginStatus> => {
    const s = (await pluginStatuses(p)).find((x) => x.id === id);
    if (!s)
      throw new KodelError(
        "PLUGIN_NOT_FOUND",
        `no task source of this project is the plugin "${id}"`,
      );
    return s;
  };
  const changed = () => refreshWithheldVariables(o.base, o.env).catch(() => undefined);
  const guarded = async <T>(project: string, work: (p: PluginPlace) => Promise<AdminResult<T>>) => {
    try {
      const p = await place(project);
      if (!p) return unknown;
      return await work(p);
    } catch (e) {
      return failure(e);
    }
  };

  return {
    list: (project) =>
      guarded(project, async (p) => {
        return { ok: true, plugins: await pluginStatuses(p), sources: await sourcePolicyViews(p) };
      }),
    add: (project, body) =>
      guarded(project, async (p) => {
        const plugin = await addPluginSource(p, {
          ...(body.git
            ? {
                git: {
                  url: body.git.url,
                  ref: body.git.ref ?? "HEAD",
                  ...(body.git.path ? { subdir: body.git.path } : {}),
                },
              }
            : {}),
          ...(body.folder !== undefined ? { folder: body.folder } : {}),
          ...(body.prefix ? { prefix: body.prefix } : {}),
          ...(body.name ? { name: body.name } : {}),
          ...(body.options ? { options: body.options } : {}),
          ...(body.create ? { create: body.create } : {}),
          ...(body.transition ? { transition: body.transition } : {}),
        });
        await changed();
        return { ok: true, plugin };
      }),
    update: (project, id, ref) =>
      guarded(project, async (p) => {
        const s = await status(p, id);
        const from = parseFromSafe(s.from);
        if (from?.kind !== "git") {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `plugin "${id}" comes from a folder; it has no commit to move to`,
          );
        }
        const prefix = s.summary?.source.prefix;
        if (typeof prefix !== "string")
          throw new KodelError("CONFIG_INVALID", `the source of "${id}" has no prefix`);
        const plugin = await addPluginSource(p, {
          git: {
            url: from.url,
            ref: ref ?? "HEAD",
            ...(from.subdir ? { subdir: from.subdir } : {}),
          },
          prefix,
        });
        await changed();
        return { ok: true, plugin };
      }),
    remove: (project, id) =>
      guarded(project, async (p) => {
        await removePluginSource(p, id);
        await changed();
        return { ok: true };
      }),
    options: (project, id, options) =>
      guarded(project, async (p) => {
        const plugin = await setPluginOptions(p, id, options);
        await changed();
        return { ok: true, plugin };
      }),
    secrets: (project) =>
      guarded(project, async (p) => ({ ok: true, secrets: await secretViews(p) })),
    setSecret: (project, input, by) =>
      guarded<{ secret: ProjectSecretView }>(project, async (p) => {
        const problem = secretNameProblem(input.name);
        if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
        if (input.from === "github") {
          // A link, not a copy: a copy dies when the person signs in again; the link is read each time it is used.
          const github = await readGitHubCredential(o.base);
          if (github === undefined) {
            return {
              ok: false,
              status: 409,
              code: "github_not_connected",
              message: "the node is not signed in to GitHub: connect GitHub in the node's settings",
            };
          }
        }
        const value = input.value;
        await p.secrets.set(input.name, {
          ...(value === undefined ? {} : { value }),
          ...(input.from === "github" ? { link: "github" as const } : {}),
          ...(input.expires_at === undefined ? {} : { expires_at: input.expires_at }),
          ...(input.agents === undefined ? {} : { agents: input.agents }),
          by,
          at: (o.now?.() ?? new Date()).getTime(),
        });
        // A plugin, the next agent and the node's redaction take it at once.
        await changed();
        const secret = (await secretViews(p)).find((v) => v.name === input.name);
        if (!secret) throw new KodelError("INVALID_ARGUMENTS", `${input.name} was not kept`);
        return { ok: true, secret };
      }),
    removeSecret: (project, name) =>
      guarded(project, async (p) => {
        const removed = await p.secrets.remove(name);
        await changed();
        return { ok: true, removed };
      }),
    trust: (project, id, hashes, caller) =>
      guarded(project, async (p) => {
        const via: TrustVia = caller.local
          ? { kind: "local" }
          : { kind: "device", device: caller.device };
        await trustPluginSource(p, id, via, o.now?.() ?? new Date(), hashes);
        await changed();
        return { ok: true, plugin: await status(p, id) };
      }),
    untrust: (project, id) =>
      guarded(project, async (p) => {
        await untrustPluginSource(p, id);
        await changed();
        return { ok: true };
      }),
    doctor: (project) =>
      guarded(project, async (p) => ({ ok: true, doctor: await pluginDoctor(p, { env: o.env }) })),
    policies: (project, source, body, by) =>
      guarded(project, async (p) => ({
        ok: true,
        source: await setTaskSourcePolicies(
          p,
          source,
          body,
          by === "local" ? "local" : (by as `device ${string}`),
          o.now?.() ?? new Date(),
        ),
      })),
  };
}
