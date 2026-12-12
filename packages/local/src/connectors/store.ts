/**
 * The node's connectors on disk (TASK-YX58, `docs/connectors.md`), under the state base and never inside the history
 * base `<base>/projects/`:
 *
 *   <base>/connectors/catalog.yaml          the person's catalog: how each connector is reached, secrets by name
 *   <base>/connectors/run/<id>/             the folder a stdio connector starts in, unless its entry names one
 *   <base>/trust/connectors/<id>.json       the person's approval: the transport and the tools they saw
 *   <base>/secrets/node.json                the node's secrets, for connectors of several projects or the manager
 *   <base>/secrets/voice.json               the keys of the node's voice providers (`docs/voice.md`)
 *
 * An agent's sandbox opens none of them. Nothing here starts a connector.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  CONNECTOR_APPROVAL_VERSION,
  CONNECTOR_CATALOG_FILE,
  type ConnectorApproval,
  type ConnectorCatalog,
  type ConnectorTool,
  catalogEntrySchema,
  connectorConfigText,
  connectorIdProblem,
  KodelError,
  parseConnectorApproval,
  parseConnectorCatalog,
  secretRefsOf,
} from "@kodel-ai/pipeline-core";
import type { TrustVia } from "@kodel-ai/pipeline-core/plugins";
import { parse, stringify } from "yaml";
import { withDirLock } from "../dir-lock";
import { ProjectSecrets } from "../project-secrets";
import { inspectToolsPlugin, keepVerifiedCopy, pluginConfigHash } from "./plugin";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The hash an approval pins of an entry: of its transport (`connectorConfigText`). */
export const connectorConfigHash = (entry: CatalogEntry): string =>
  sha256(connectorConfigText(entry));

/** The secrets of the node, for connectors no one project owns: `<base>/secrets/node.json`, as a project's are kept. */
export class NodeSecrets extends ProjectSecrets {
  constructor(base: string) {
    super(base, "node");
  }
  override get file(): string {
    return join(this.base, "secrets", "node.json");
  }
}

/**
 * The keys of the node's voice providers (`docs/voice.md`): `<base>/secrets/voice.json`, kept as the node's secrets are,
 * but apart from them, so no connector can name one and only the voice reads them.
 */
export class VoiceSecrets extends ProjectSecrets {
  constructor(base: string) {
    super(base, "voice");
  }
  override get file(): string {
    return join(this.base, "secrets", "voice.json");
  }
}

/** The folder of a private file, made when missing: never one that is a link or not a folder. */
async function ownFolder(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new KodelError("CONFIG_INVALID", `${dir} is not a folder of its own`);
  }
}

async function writePrivate(file: string, text: string): Promise<void> {
  await ownFolder(join(file, ".."));
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export class ConnectorStore {
  constructor(readonly base: string) {}

  get catalogFile(): string {
    return join(this.base, "connectors", CONNECTOR_CATALOG_FILE);
  }
  approvalFile(id: string): string {
    return join(this.base, "trust", "connectors", `${id}.json`);
  }
  /**
   * The folder a stdio connector starts in (its area under the sandbox): outside the state base, which a sandboxed
   * process never reaches, one a node (by its state base) and a connector.
   */
  runDir(id: string): string {
    const node = createHash("sha256").update(this.base).digest("hex").slice(0, 12);
    return join(tmpdir(), `kodel-connectors-${node}`, id);
  }

  /** The catalog; empty when there is no file. Throws `CONFIG_INVALID` naming the file. */
  async readCatalog(): Promise<ConnectorCatalog> {
    let text: string;
    try {
      text = await readFile(this.catalogFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return parseConnectorCatalog(undefined);
      throw error;
    }
    try {
      return parseConnectorCatalog(parse(text));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new KodelError("CONFIG_INVALID", `${this.catalogFile}: ${message}`);
    }
  }

  private async writeCatalog(catalog: ConnectorCatalog): Promise<void> {
    const checked = parseConnectorCatalog(JSON.parse(JSON.stringify(catalog)));
    const sorted = Object.fromEntries(
      Object.entries(checked.connectors).sort(([a], [b]) => a.localeCompare(b)),
    );
    await writePrivate(
      this.catalogFile,
      stringify({ version: checked.version, connectors: sorted }),
    );
  }

  /** Add or replace one entry (the person's command or the window). Its approval stays and tells whether it still fits. */
  async put(id: string, entry: CatalogEntry): Promise<void> {
    const problem = connectorIdProblem(id);
    if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
    const parsed = catalogEntrySchema.safeParse(entry);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${[id, ...(first?.path ?? [])].join(".")}: ${first?.message ?? "invalid"}`,
      );
    }
    await this.changeCatalog(async (catalog) => {
      catalog.connectors[id] = parsed.data;
      await this.writeCatalog(catalog);
    });
  }

  /** Remove an entry and its approval; whether there was one. Grants in projects' settings name a missing connector after it. */
  async remove(id: string): Promise<boolean> {
    return this.changeCatalog(async (catalog) => {
      const had = catalog.connectors[id] !== undefined;
      delete catalog.connectors[id];
      if (had) await this.writeCatalog(catalog);
      await rm(this.approvalFile(id), { force: true });
      return had;
    });
  }

  /** The catalog read, changed and written under one lock, so two changes at once both land. */
  private async changeCatalog<T>(f: (catalog: ConnectorCatalog) => Promise<T>): Promise<T> {
    const dir = join(this.catalogFile, "..");
    await ownFolder(dir);
    return withDirLock(join(dir, ".catalog.lock"), async () => f(await this.readCatalog()), {
      staleMs: 30_000,
    });
  }

  async readApproval(id: string): Promise<ConnectorApproval | undefined> {
    let text: string;
    try {
      text = await readFile(this.approvalFile(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return parseConnectorApproval(text);
  }

  /**
   * Record the person's approval of exactly the entry and the tools they were shown. `shownConfig` is the hash of
   * the entry they saw: when the entry changed in between, nothing is recorded.
   */
  async approve(
    id: string,
    shown: { config: string; tools: readonly ConnectorTool[] },
    via: TrustVia,
    now: Date,
  ): Promise<ConnectorApproval> {
    const entry = (await this.readCatalog()).connectors[id];
    if (entry === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `no connector "${id}" in the catalog (kodel connector ls)`,
      );
    }
    // One reading of a plugin's folder is hashed, compared with what was shown and copied: never two.
    const inspected =
      entry.transport.kind === "plugin"
        ? await inspectToolsPlugin(id, entry.transport, this.base)
        : undefined;
    const config =
      inspected === undefined ? connectorConfigHash(entry) : pluginConfigHash(entry, inspected);
    if (config !== shown.config) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `connector "${id}" changed since it was shown; look at it again before approving it`,
      );
    }
    const record: ConnectorApproval = {
      v: CONNECTOR_APPROVAL_VERSION,
      connector: id,
      config,
      transport: entry.transport,
      tools: shown.tools.map((t) => ({
        name: t.name,
        ...(t.description === undefined ? {} : { description: t.description }),
        input_schema: t.input_schema,
        ...(t.read_only === undefined ? {} : { read_only: t.read_only }),
      })),
      approved_at: now.toISOString(),
      via,
    };
    // A plugin's code is copied as the person saw it: that copy is what runs.
    if (inspected !== undefined) await keepVerifiedCopy(this.base, inspected);
    await writePrivate(this.approvalFile(id), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  /**
   * The hash an approval pins of an entry: how it is reached and, for a plugin, its code and its manifest. A plugin
   * that cannot be read is refused (`PLUGIN_NOT_FOUND`, `PLUGIN_INVALID`).
   */
  async configHash(id: string, entry: CatalogEntry): Promise<string> {
    if (entry.transport.kind !== "plugin") return connectorConfigHash(entry);
    return pluginConfigHash(entry, await inspectToolsPlugin(id, entry.transport, this.base));
  }

  /** Whether the approval is of the entry as it stands (for a plugin, its code as it is now); a fault is a no. */
  async fits(
    id: string,
    entry: CatalogEntry,
    approval: ConnectorApproval | undefined,
  ): Promise<boolean> {
    if (approval === undefined) return false;
    try {
      return approval.config === (await this.configHash(id, entry));
    } catch {
      return false;
    }
  }

  /** The secrets an entry reads, by name: its `${secret:…}`, or the variables its plugin's manifest declares. */
  async secretNames(id: string, entry: CatalogEntry): Promise<string[]> {
    if (entry.transport.kind !== "plugin") return secretRefsOf(entry);
    try {
      return [...(await inspectToolsPlugin(id, entry.transport, this.base)).manifest.env].sort();
    } catch {
      return [];
    }
  }

  /** Withdraw the approval: the connector stays in the catalog and serves nothing. */
  async unapprove(id: string): Promise<boolean> {
    try {
      await rm(this.approvalFile(id));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}
