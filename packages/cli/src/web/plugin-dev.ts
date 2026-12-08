/**
 * The plugins developed on the node as the window works with them (TASK-YX58, `docs/plugins.md`, "Developing a plugin
 * on the node"): the node's side of `/v1/node/plugins/dev…`. A paired device has the rights of a call from this machine
 * (TASK-PSBC), so it may do what `kodel plugin dev|diff|accept|versions` do at a terminal; the record of an accepted
 * version names the device. The conversations with the agent that develops a plugin are `PluginDevSessions`.
 */
import {
  acceptDevPlugin,
  createDevPlugin,
  devPluginIds,
  listPluginProposals,
  listVersions,
  type PluginProposal,
  removePluginProposal,
  restoreDevPlugin,
  snapshotDevPlugin,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  PLUGIN_ID,
  type PluginVersionRecord,
  type TrustSummary,
  type TrustVia,
} from "@kodel-ai/pipeline-core/plugins";
import type { ManagerService } from "../manager-service";
import type { PluginDevSessions } from "../plugin-dev-sessions";
import type { AdminResult } from "./admin";

export interface DevPluginRow {
  id: string;
  /** The last accepted version, absent before the first. */
  last?: number;
  /** Files changed since the last version (all of them before the first); null when the folder cannot be accepted. */
  changed: number | null;
  /** Why it cannot be accepted as it is. */
  problem?: string;
}

export interface DevPluginCheck {
  id: string;
  next: number;
  last?: number;
  /** The git tree the person is shown: sent back with the acceptance. */
  tree: string;
  changes: { status: "A" | "M" | "D"; path: string }[];
  summary: TrustSummary;
  tools: string[];
  diff: string;
}

export interface DevVersionView {
  version: number;
  ref: string;
  commit: string;
  accepted_at: string;
  by: string;
  note?: string;
  manifest_version: string;
}

export interface NodePluginDev {
  list(): Promise<AdminResult<{ plugins: DevPluginRow[] }>>;
  create(input: {
    id: string;
    description?: string;
  }): Promise<AdminResult<{ plugin: DevPluginRow }>>;
  check(id: string): Promise<AdminResult<{ check: DevPluginCheck }>>;
  accept(
    id: string,
    input: { shown: string; note?: string },
    via: TrustVia,
  ): Promise<AdminResult<{ version: DevVersionView }>>;
  versions(id: string): Promise<AdminResult<{ versions: DevVersionView[] }>>;
  restore(id: string, version: number): Promise<AdminResult<object>>;
  /** The plugins agents proposed to develop, waiting for the person. */
  proposals(): Promise<AdminResult<{ proposals: PluginProposal[] }>>;
  /** Done with one: developing it started, or the person dismissed it. */
  dismissProposal(id: string): Promise<AdminResult<{ removed: boolean }>>;
  /** The conversations about a plugin; a `ManagerError` (`not_found`) for one not developed here. */
  sessions(id: string): Promise<ManagerService>;
}

const byOf = (via: TrustVia): string => (via.kind === "device" ? `device ${via.device}` : via.kind);

const versionView = (id: string, r: PluginVersionRecord): DevVersionView => ({
  version: r.version,
  ref: `plugin:${id}@v${r.version}`,
  commit: r.commit,
  accepted_at: r.accepted_at,
  by: byOf(r.via),
  ...(r.note === undefined ? {} : { note: r.note }),
  manifest_version: r.manifest_version,
});

const statusOf = (code: string): number =>
  code === "PLUGIN_NOT_FOUND"
    ? 404
    : code === "PLUGIN_UNTRUSTED"
      ? 409
      : code === "INVALID_ARGUMENTS" || code === "PLUGIN_INVALID" || code === "CONFIG_INVALID"
        ? 400
        : 500;

async function guarded<T extends object>(f: () => Promise<T>): Promise<AdminResult<T>> {
  try {
    return { ok: true, ...(await f()) };
  } catch (error) {
    if (error instanceof KodelError) {
      return {
        ok: false,
        status: statusOf(error.code),
        code: error.code === "PLUGIN_UNTRUSTED" ? "changed_since_shown" : error.code.toLowerCase(),
        message: error.message,
      };
    }
    throw error;
  }
}

export function nodePluginDev(deps: { base: string; sessions: PluginDevSessions }): NodePluginDev {
  const { base } = deps;
  const known = async (id: string): Promise<void> => {
    if (!PLUGIN_ID.test(id) || !(await devPluginIds(base)).includes(id)) {
      throw new KodelError("PLUGIN_NOT_FOUND", `plugin "${id}" is not developed on this node`);
    }
  };
  const row = async (id: string): Promise<DevPluginRow> => {
    const last = (await listVersions(base, id)).at(-1);
    try {
      const snap = await snapshotDevPlugin(base, id);
      try {
        return { id, ...(last ? { last: last.version } : {}), changed: snap.changes.length };
      } finally {
        await snap.dispose();
      }
    } catch (error) {
      return {
        id,
        ...(last ? { last: last.version } : {}),
        changed: null,
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  };
  return {
    list: () =>
      guarded(async () => ({
        plugins: await Promise.all((await devPluginIds(base)).map(row)),
      })),
    create: (input) =>
      guarded(async () => {
        await createDevPlugin(base, input.id, {
          ...(input.description === undefined ? {} : { description: input.description }),
        });
        return { plugin: await row(input.id) };
      }),
    check: (id) =>
      guarded(async () => {
        await known(id);
        const snap = await snapshotDevPlugin(base, id);
        try {
          return {
            check: {
              id,
              next: snap.next,
              ...(snap.last === undefined ? {} : { last: snap.last.version }),
              tree: snap.tree,
              changes: snap.changes,
              summary: snap.summary,
              tools: (snap.inspected.manifest.tools ?? []).map((t) => t.name),
              diff: snap.diff,
            },
          };
        } finally {
          await snap.dispose();
        }
      }),
    accept: (id, input, via) =>
      guarded(async () => {
        await known(id);
        const record = await acceptDevPlugin(base, id, {
          via,
          now: new Date(),
          shown: input.shown,
          ...(input.note === undefined ? {} : { note: input.note }),
        });
        return { version: versionView(id, record) };
      }),
    versions: (id) =>
      guarded(async () => {
        await known(id);
        return { versions: (await listVersions(base, id)).map((r) => versionView(id, r)) };
      }),
    restore: (id, version) =>
      guarded(async () => {
        await known(id);
        await restoreDevPlugin(base, id, version);
        return {};
      }),
    proposals: () => guarded(async () => ({ proposals: await listPluginProposals(base) })),
    dismissProposal: (id) =>
      guarded(async () => ({ removed: await removePluginProposal(base, id) })),
    sessions: (id) => deps.sessions.of(id),
  };
}
