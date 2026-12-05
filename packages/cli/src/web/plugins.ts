/**
 * The plugins of a project as the window manages them (TASK-PC62, docs/plans/plugin_design.md,
 * "Installing from the window"): the node's side of `/v1/projects/{id}/plugins…`. Adding, updating,
 * options and secrets change only data on the node, so a paired device may do them; trust is the one
 * step that lets code run, open to a call from this machine, or to any paired device when the person set
 * `plugins.trust_from_devices` on the node.
 */

import {
  addPluginSource,
  type PluginPlace,
  type PluginStatus,
  parseFromSafe,
  pluginPlace,
  pluginStatuses,
  readRegistry,
  removePluginSource,
  setPluginOptions,
  setPluginSecret,
  setWithheldVariables,
  trustPluginSource,
  untrustPluginSource,
  withheldRulesOf,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { TaskSourcePolicy } from "@kodel-ai/pipeline-core/node";
import type { TrustHashes, TrustVia } from "@kodel-ai/pipeline-core/plugins";
import type { AdminResult } from "./admin";

export interface PluginsView {
  plugins: PluginStatus[];
  /** Whether a paired device may trust a plugin on this node (`kodel plugin trust-from-devices`). */
  trust_from_devices: boolean;
}

export interface AddPluginBody {
  git?: { url: string; ref?: string; path?: string };
  folder?: string;
  prefix: string;
  name?: string;
  options?: Record<string, unknown>;
  create?: TaskSourcePolicy;
  transition?: TaskSourcePolicy;
  pass_env?: string[];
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
  secret(
    project: string,
    plugin: string,
    name: string,
    value: string | null,
  ): Promise<AdminResult<{ secrets: Record<string, boolean> }>>;
  /** `local`: the call comes from this machine. */
  trust(
    project: string,
    plugin: string,
    hashes: TrustHashes,
    caller: { local: boolean; device: string },
  ): Promise<AdminResult<{ plugin: PluginStatus }>>;
  untrust(project: string, plugin: string): Promise<AdminResult<Record<never, never>>>;
}

const STATUS: Partial<Record<string, number>> = {
  PLUGIN_NOT_FOUND: 404,
  PLUGIN_INVALID: 422,
  PLUGIN_UNTRUSTED: 409,
  PLUGIN_TRUST_NOT_ALLOWED: 403,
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
 * The variables of the trusted plugins of every project of the node, withheld from every agent it
 * starts (decision 3). Called when the node starts and after every change of a plugin.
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
        const registry = await readRegistry(o.base);
        return {
          ok: true,
          plugins: await pluginStatuses(p),
          trust_from_devices: registry.plugins?.trust_from_devices === true,
        };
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
          prefix: body.prefix,
          ...(body.name ? { name: body.name } : {}),
          ...(body.options ? { options: body.options } : {}),
          ...(body.create ? { create: body.create } : {}),
          ...(body.transition ? { transition: body.transition } : {}),
          ...(body.pass_env ? { pass_env: body.pass_env } : {}),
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
    secret: (project, id, name, value) =>
      guarded(project, async (p) => ({
        ok: true,
        secrets: await setPluginSecret(p, id, name, value ?? undefined),
      })),
    trust: (project, id, hashes, caller) =>
      guarded(project, async (p) => {
        const registry = await readRegistry(o.base);
        if (!caller.local && registry.plugins?.trust_from_devices !== true) {
          throw new KodelError(
            "PLUGIN_TRUST_NOT_ALLOWED",
            `this node lets a plugin be trusted only from its own machine; run there: kodel plugin trust ${id} (or let devices trust: kodel plugin trust-from-devices on)`,
            undefined,
            { plugin: id, command: `kodel plugin trust ${id}` },
          );
        }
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
  };
}
