/**
 * The plugins of a node on disk (TASK-PC62, docs/plans/plugin_design.md, "Trust"), all under the state
 * base and beside, never inside, the history base `<base>/projects/`:
 *
 *   <base>/plugins/local/<id>/            folders the person put there
 *   <base>/plugins/git/<id>/<commit>/     git sources, fetched by the node
 *   <base>/plugins/storage/<id>/          each plugin's own writable folder
 *   <base>/trust/<project>/<id>.json      a person's trust, per project and plugin
 *   <base>/verified/<tree hash>/          the copy that runs, written at trust
 *   <base>/secrets/projects/<project>.json the project's secrets (../project-secrets.ts)
 *
 * A plugin bundled with kodel (`from: builtin:<name>`, `bundled.ts`) runs from kodel's own folder and its code is
 * trusted with kodel: it has no verified copy, and no trust record while its source gives no options. Its options are
 * the settings file's, and one decides where the node's sign-in goes (the GitHub plugin's `api_url`): a bundled source
 * with options is trusted by the person like any other, its record pinning that source (not kodel's code). A version
 * of a plugin developed on the node (`from: plugin:<id>@v<N>`, `dev.ts`) runs from its own copy and is trusted on the
 * whole node by the person's acceptance of it: it has no trust record of a project either.
 *
 * Nothing here runs plugin code; `prepare` says what may run and from where.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  canonicalConfig,
  changedParts,
  checkApi,
  formatFrom,
  legacyCanonicalConfig,
  type PluginFrom,
  type PluginManifest,
  type PluginVersionRecord,
  POLICY_KEYS,
  parseFrom,
  parseTrustRecord,
  TRUST_RECORD_VERSION,
  type TrustHashes,
  type TrustRecord,
  type TrustSummary,
  type TrustVia,
  trustSummary,
  validateOptions,
} from "@kodel-ai/pipeline-core/plugins";
import { bundledPluginsDir } from "./bundled";
import { preparedVersion, versionDir } from "./dev";
import { copyTree, hashTree, type InspectedPlugin, inspectPlugin } from "./tree";

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

/** The entry of a plugin in the person's settings: for a tracker, a source of `tasks.sources`. */
export interface PluginEntry {
  /** `plugin:<id>` for a tracker. */
  kind: string;
  from: string;
  options?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PreparedPlugin {
  id: string;
  manifest: PluginManifest;
  options: Record<string, unknown>;
  /** The verified copy: what runs. */
  root: string;
  entry: string;
  storageDir: string;
  /** Absent for a plugin bundled with kodel, which is trusted with kodel. */
  record?: TrustRecord;
  bundled?: true;
  /** A version of a plugin developed on the node: trusted by the person's acceptance of it. */
  accepted?: PluginVersionRecord;
}

export interface PluginCandidate extends InspectedPlugin {
  from: PluginFrom;
  options: Record<string, unknown>;
  hashes: TrustHashes;
  summary: TrustSummary;
  record: TrustRecord | undefined;
  /** What changed since the record, empty when it matches (and for a plugin bundled with kodel). */
  changed: ("code" | "manifest" | "config")[];
  /** Bundled with kodel (`builtin:<name>`): trusted with kodel, never by a record. */
  bundled?: true;
  /** A version of a plugin developed on the node (`plugin:<id>@v<N>`): trusted by its acceptance. */
  accepted?: PluginVersionRecord;
  /**
   * The record was written before the policies left the trust hash and pins the whole entry: the policies of the
   * settings file are then a person's, kept in force until the node keeps its own (`policies.ts`).
   */
  legacy?: true;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class PluginStore {
  /** `bundled` is the folder of the plugins kodel ships (`bundledPluginsDir`). */
  constructor(
    readonly base: string,
    readonly bundled: string = bundledPluginsDir(),
  ) {}

  localDir(id: string): string {
    return join(this.base, "plugins", "local", id);
  }
  gitDir(id: string, commit: string): string {
    return join(this.base, "plugins", "git", id, commit);
  }
  storageDir(id: string): string {
    return join(this.base, "plugins", "storage", id);
  }
  /** `project` is the project's folder relative to the base (`projects/<id>`, `checkouts/<key>`). */
  trustFile(project: string, id: string): string {
    return join(this.base, "trust", ...project.split("/"), `${id}.json`);
  }
  verifiedDir(treeHash: string): string {
    return join(this.base, "verified", treeHash);
  }

  /** Where the code of a source is on this node. */
  sourceDir(id: string, from: PluginFrom): string {
    if (from.kind === "builtin") return join(this.bundled, from.name);
    if (from.kind === "version") return versionDir(this.base, from.id, from.version);
    if (from.kind === "git") {
      const dir = this.gitDir(id, from.commit);
      return from.subdir ? join(dir, ...from.subdir.split("/")) : dir;
    }
    return from.path.startsWith("~/") ? join(homedir(), from.path.slice(2)) : from.path;
  }

  async readTrust(project: string, id: string): Promise<TrustRecord | undefined> {
    try {
      return parseTrustRecord(await readFile(this.trustFile(project, id), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }

  async removeTrust(project: string, id: string): Promise<boolean> {
    const file = this.trustFile(project, id);
    try {
      await rm(file);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  }

  /**
   * Read a plugin as it is now, against the person's entry and the trust record: data only. This is
   * what `trust` shows and what every start checks.
   */
  async inspect(project: string, id: string, entry: PluginEntry): Promise<PluginCandidate> {
    const from = parseFrom(entry.from);
    let accepted: PluginVersionRecord | undefined;
    if (from.kind === "version") {
      if (from.id !== id) {
        throw new KodelError(
          "CONFIG_INVALID",
          `the source of plugin "${id}" names a version of another plugin: ${entry.from}`,
          undefined,
          { plugin: id },
        );
      }
      accepted = (await preparedVersion(this.base, from.id, from.version)).record;
    }
    const dir = this.sourceDir(id, from);
    const inspected = await inspectPlugin(dir, id);
    checkApi(inspected.manifest);
    const checked = validateOptions(inspected.manifest.options, entry.options);
    if (!checked.ok) {
      throw new KodelError(
        "CONFIG_INVALID",
        `the options of plugin "${id}" cannot be used: ${checked.issues.join("; ")}`,
        checked.issues,
        { plugin: id },
      );
    }
    const hashes: TrustHashes = {
      tree: inspected.tree.hash,
      manifest: sha256(inspected.manifestText),
      config: sha256(canonicalConfig(entry)),
    };
    const bundled = from.kind === "builtin";
    const bundledWithOptions = bundled && Object.keys(entry.options ?? {}).length > 0;
    if (accepted !== undefined && accepted.hashes.tree !== hashes.tree) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `the code of ${entry.from} is not what was accepted`,
        undefined,
        { plugin: id },
      );
    }
    const record =
      (bundled && !bundledWithOptions) || accepted ? undefined : await this.readTrust(project, id);
    let changed: ("code" | "manifest" | "config")[] = bundled
      ? // kodel's own code and manifest change with kodel; only the source the person trusted is pinned.
        bundledWithOptions && record?.hashes.config !== hashes.config
        ? ["config"]
        : []
      : accepted
        ? []
        : record
          ? changedParts(record, hashes)
          : ["code", "manifest", "config"];
    const legacy =
      !bundled &&
      record !== undefined &&
      changed.includes("config") &&
      record.hashes.config === sha256(legacyCanonicalConfig(entry));
    if (legacy) changed = changed.filter((part) => part !== "config");
    const source: Record<string, unknown> = {};
    // The policies are not part of what is trusted: the person reads them apart (`PluginStatus.policies`).
    for (const [k, v] of Object.entries(entry)) {
      if (k !== "options" && k !== "from" && !(POLICY_KEYS as readonly string[]).includes(k))
        source[k] = v;
    }
    return {
      ...inspected,
      from,
      options: checked.options,
      hashes,
      summary: trustSummary({
        manifest: inspected.manifest,
        from: bundled ? `bundled with kodel ${inspected.manifest.version}` : formatFrom(from),
        options: checked.options,
        source,
        hashes,
        files: inspected.tree.files.length,
        bytes: inspected.tree.bytes,
      }),
      record,
      changed,
      ...(bundled ? { bundled: true as const } : {}),
      ...(accepted ? { accepted } : {}),
      ...(legacy ? { legacy: true as const } : {}),
    };
  }

  /**
   * Record a person's trust of exactly what `inspect` showed. `shown` are the hashes the person saw:
   * when the plugin changed in between, nothing is recorded. Writes the verified copy first.
   */
  async trust(
    project: string,
    id: string,
    entry: PluginEntry,
    via: TrustVia,
    now: Date,
    shown?: TrustHashes,
  ): Promise<TrustRecord> {
    const c = await this.inspect(project, id, entry);
    if (c.accepted) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${entry.from} is trusted on this node by its acceptance; there is nothing to trust`,
        undefined,
        { plugin: id },
      );
    }
    if (c.bundled && Object.keys(entry.options ?? {}).length === 0) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `plugin "${id}" is bundled with kodel and trusted with it; there is nothing to trust`,
        undefined,
        { plugin: id },
      );
    }
    if (
      shown !== undefined &&
      (shown.tree !== c.hashes.tree ||
        shown.manifest !== c.hashes.manifest ||
        shown.config !== c.hashes.config)
    ) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `plugin "${id}" changed since it was shown; look at it again before trusting it`,
        undefined,
        { plugin: id, changed: changedParts({ hashes: shown } as TrustRecord, c.hashes) },
      );
    }
    // A bundled plugin runs from kodel's own folder: its record pins the source, and there is no copy to keep.
    if (!c.bundled) await copyTree(c.root, c.tree, this.verifiedDir(c.hashes.tree));
    const record: TrustRecord = {
      v: TRUST_RECORD_VERSION,
      project,
      plugin: id,
      trusted_at: now.toISOString(),
      via,
      hashes: c.hashes,
      version: c.manifest.version,
      from: formatFrom(c.from),
    };
    const file = this.trustFile(project, id);
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
    return record;
  }

  /**
   * What may run for this entry: the verified copy of a trusted plugin. Refuses with
   * `PLUGIN_UNTRUSTED` (naming what changed) when there is no matching record. The verified copy is
   * hashed again before each start and written again from the source only when the source still has
   * the trusted hash.
   */
  async prepare(project: string, id: string, entry: PluginEntry): Promise<PreparedPlugin> {
    const c = await this.inspect(project, id, entry);
    if (c.bundled && c.changed.length > 0) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        c.record
          ? `the source of plugin "${id}" bundled with kodel changed since it was trusted (its options); only the person can trust it again`
          : `plugin "${id}" is bundled with kodel, but its source gives options (where it talks, where the node's sign-in goes); only the person can trust them`,
        undefined,
        { plugin: id, changed: c.changed, command: `kodel plugin trust ${id}` },
      );
    }
    if (c.bundled || c.accepted) {
      const storageDir = this.storageDir(id);
      await mkdir(storageDir, { recursive: true, mode: 0o700 });
      return {
        id,
        manifest: c.manifest,
        options: c.options,
        root: c.root,
        entry: join(c.root, ...c.manifest.entry.split("/")),
        storageDir,
        ...(c.bundled ? { bundled: true as const } : {}),
        ...(c.accepted ? { accepted: c.accepted } : {}),
      };
    }
    if (!c.record || c.changed.length > 0) {
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        c.record
          ? `plugin "${id}" changed since it was trusted (${c.changed.join(", ")}); only the person can trust it again`
          : `plugin "${id}" is not trusted; only the person can turn it on`,
        undefined,
        { plugin: id, changed: c.changed, command: `kodel plugin trust ${id}` },
      );
    }
    const root = this.verifiedDir(c.hashes.tree);
    let copy: string | undefined;
    try {
      copy = (await hashTree(root, id)).hash;
    } catch {
      copy = undefined;
    }
    if (copy !== c.hashes.tree) await copyTree(c.root, c.tree, root);
    const storageDir = this.storageDir(id);
    await mkdir(storageDir, { recursive: true, mode: 0o700 });
    return {
      id,
      manifest: c.manifest,
      options: c.options,
      root,
      entry: join(root, ...c.manifest.entry.split("/")),
      storageDir,
      record: c.record,
    };
  }
}

/** The plugin entries of a settings object: its `tasks.sources` of kind `plugin:<id>`. */
export function pluginEntriesOf(settings: unknown): { id: string; entry: PluginEntry }[] {
  const tasks = isRecord(settings) ? settings.tasks : undefined;
  const sources = isRecord(tasks) && Array.isArray(tasks.sources) ? tasks.sources : [];
  const out: { id: string; entry: PluginEntry }[] = [];
  for (const s of sources) {
    if (!isRecord(s) || typeof s.kind !== "string" || !s.kind.startsWith("plugin:")) continue;
    if (typeof s.from !== "string") continue;
    out.push({ id: s.kind.slice("plugin:".length), entry: s as PluginEntry });
  }
  return out;
}
