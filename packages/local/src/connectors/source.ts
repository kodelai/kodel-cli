/**
 * The `local` source of connectors (TASK-YX58): the node's catalog, the person's approvals, the projects' grants and
 * the secrets of the project and of the node. It implements `ConnectorSource`: what a scope may see and call, and a
 * channel for the calls. A connector is served only when it is in the catalog, approved as it stands, granted to the
 * scope, and its secrets are set; then only the tools the person approved whose definition the server still gives
 * the same way (a changed tool is not served until the person approves it again).
 */
import {
  type CallOptions,
  type CatalogEntry,
  type ConnectorApproval,
  type ConnectorChannel,
  type ConnectorFacts,
  type ConnectorGrant,
  type ConnectorInfo,
  type ConnectorScope,
  type ConnectorSource,
  type ConnectorTool,
  DEFAULT_CONNECTOR_TIMEOUT_S,
  diffTools,
  engineToolNameProblem,
  filterTools,
  KodelError,
  type ProcessSandbox,
} from "@kodel-ai/pipeline-core";
import type { ProjectSecrets } from "../project-secrets";
import { connectMcp, type McpConnection, scrubSecrets } from "./client";
import { connectToolsPlugin, inspectToolsPlugin, pluginTools } from "./plugin";
import type { ConnectorStore } from "./store";

export interface LocalConnectorSourceInput {
  store: ConnectorStore;
  /** The person's grants to a scope (a project's settings; the manager's block of the registry). */
  grants(scope: ConnectorScope): Promise<Readonly<Record<string, ConnectorGrant>>>;
  /** Where the scope's secrets are looked up, in order (the project's, then the node's). */
  secrets(scope: ConnectorScope): readonly ProjectSecrets[];
  /** For a stdio connector's `PATH`, `HOME`, `LANG` and `TMPDIR`. */
  env?: Record<string, string | undefined>;
  /** Opens a connection; the MCP SDK's client by default (tests give a fake). */
  connect?: typeof connectMcp;
  /** The node's sandbox a stdio connector starts in (TASK-M4CA); absent: none. */
  sandbox?: () => ProcessSandbox;
}

/** The tools of an approval the entry's own masks let through and an engine can name. */
export function servedTools(
  id: string,
  entry: CatalogEntry,
  approval: ConnectorApproval,
): ConnectorTool[] {
  const allowed = new Set(
    filterTools(
      approval.tools.map((t) => t.name),
      entry.tools?.allow,
    ),
  );
  return approval.tools.filter(
    (t) => allowed.has(t.name) && engineToolNameProblem(id, t.name) === undefined,
  );
}

export class LocalConnectorSource implements ConnectorSource {
  readonly kind = "local";

  constructor(private readonly input: LocalConnectorSourceInput) {}

  private async secretValues(
    scope: ConnectorScope,
    names: readonly string[],
  ): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const store of this.input.secrets(scope)) {
      const missing = names.filter((n) => out[n] === undefined);
      if (missing.length === 0) break;
      // `{}`: never the node's environment; a connector's secret is kept by the node.
      Object.assign(out, await store.valuesFor(missing, {}));
    }
    return out;
  }

  private async factsOf(
    id: string,
    entry: CatalogEntry,
    scope: ConnectorScope,
    grants: Readonly<Record<string, ConnectorGrant>>,
  ): Promise<ConnectorFacts> {
    const grant = grants[id];
    const granted = grant === undefined ? undefined : (grant.tools ?? "all");
    const approval = await this.input.store.readApproval(id).catch(() => undefined);
    if (!(await this.input.store.fits(id, entry, approval)) || approval === undefined) {
      return {
        id,
        state: "untrusted",
        tools: [],
        grant: granted,
        detail: `the person approves it: kodel connector approve ${id}`,
      };
    }
    const tools = servedTools(id, entry, approval).map((t) => t.name);
    const names = await this.input.store.secretNames(id, entry);
    const values = await this.secretValues(scope, names);
    const missing = names.filter((n) => values[n] === undefined);
    if (missing.length > 0) {
      return {
        id,
        state: "needs_secret",
        tools,
        grant: granted,
        detail: `not set: ${missing.join(", ")} (kodel secret set ${missing[0]})`,
      };
    }
    return { id, state: "ready", tools, grant: granted };
  }

  async list(scope: ConnectorScope, _o: CallOptions): Promise<ConnectorInfo[]> {
    const catalog = await this.input.store.readCatalog();
    const grants = await this.input.grants(scope);
    const out: ConnectorInfo[] = [];
    for (const [id, entry] of Object.entries(catalog.connectors)) {
      out.push({
        id,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        transport: entry.transport.kind,
        source: this.kind,
        facts: await this.factsOf(id, entry, scope, grants),
      });
    }
    return out;
  }

  async facts(
    ids: readonly string[],
    scope: ConnectorScope,
    _o: CallOptions,
  ): Promise<ConnectorFacts[]> {
    const catalog = await this.input.store.readCatalog();
    const grants = await this.input.grants(scope);
    const out: ConnectorFacts[] = [];
    for (const id of ids) {
      const entry = catalog.connectors[id];
      if (entry !== undefined) out.push(await this.factsOf(id, entry, scope, grants));
    }
    return out;
  }

  async tools(id: string, scope: ConnectorScope, _o: CallOptions): Promise<ConnectorTool[]> {
    const entry = (await this.input.store.readCatalog()).connectors[id];
    const approval = await this.input.store.readApproval(id).catch(() => undefined);
    if (
      entry === undefined ||
      approval === undefined ||
      !(await this.input.store.fits(id, entry, approval))
    ) {
      return [];
    }
    const grant = (await this.input.grants(scope))[id];
    if (grant === undefined) return [];
    const names = new Set(
      filterTools(
        servedTools(id, entry, approval).map((t) => t.name),
        grant.tools,
      ),
    );
    return approval.tools.filter((t) => names.has(t.name));
  }

  /**
   * A connection for one scope: refused (`CONNECTOR_UNAVAILABLE`) unless the connector is ready and granted. The
   * tools it serves are those of `tools` whose definition the server gives now as it did at the approval.
   */
  async open(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorChannel> {
    const entry = (await this.input.store.readCatalog()).connectors[id];
    const [facts] = await this.facts([id], scope, o);
    if (entry === undefined || facts === undefined) {
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" is not in the node's catalog`,
      );
    }
    if (facts.grant === undefined || facts.state !== "ready") {
      const why =
        facts.grant === undefined ? "is not granted here" : `is ${facts.state.replace("_", " ")}`;
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" ${why}${facts.detail === undefined ? "" : ` (${facts.detail})`}`,
      );
    }
    const allowed = await this.tools(id, scope, o);
    const values = await this.secretValues(scope, await this.input.store.secretNames(id, entry));
    const connection = await this.connection(id, entry, scope, values);
    let served: Set<string>;
    try {
      const live = await connection.listTools(o.signal);
      const same = new Set(
        diffTools(
          allowed,
          live.filter((t) => allowed.some((a) => a.name === t.name)),
        ).same,
      );
      served = new Set(allowed.filter((t) => same.has(t.name)).map((t) => t.name));
    } catch (error) {
      await connection.close();
      throw error;
    }
    return channelOf(
      id,
      connection,
      served,
      (entry.timeout_s ?? DEFAULT_CONNECTOR_TIMEOUT_S) * 1000,
      values,
    );
  }

  /** A connection to the connector: a plugin's process, or an MCP server reached over HTTP or started over stdio. */
  private async connection(
    id: string,
    entry: CatalogEntry,
    scope: ConnectorScope,
    values: Record<string, string>,
  ): Promise<McpConnection> {
    if (entry.transport.kind === "plugin") {
      const approval = await this.input.store.readApproval(id).catch(() => undefined);
      if (approval === undefined) {
        throw new KodelError("CONNECTOR_UNAVAILABLE", `connector "${id}" is not approved`);
      }
      return connectToolsPlugin({
        id,
        entry,
        base: this.input.store.base,
        approved: approval.config,
        secrets: async (names) => this.secretValues(scope, names),
        ...(this.input.env === undefined ? {} : { env: this.input.env }),
      });
    }
    return (this.input.connect ?? connectMcp)({
      id,
      entry,
      secrets: values,
      runDir: this.input.store.runDir(id),
      ...(this.input.sandbox === undefined ? {} : { sandbox: this.input.sandbox }),
      ...(this.input.env === undefined ? {} : { env: this.input.env }),
    });
  }

  /** For the person's `approve` and `doctor`: connect with the scope's secrets (granted or not) and list the tools as they are. */
  async probe(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorTool[]> {
    const entry = (await this.input.store.readCatalog()).connectors[id];
    if (entry === undefined) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `no connector "${id}" in the catalog (kodel connector ls)`,
      );
    }
    // A plugin's tools are its manifest's: nothing of it runs to list them.
    if (entry.transport.kind === "plugin") {
      return pluginTools(
        (await inspectToolsPlugin(id, entry.transport, this.input.store.base)).manifest,
      );
    }
    const names = await this.input.store.secretNames(id, entry);
    const values = await this.secretValues(scope, names);
    const missing = names.filter((n) => values[n] === undefined);
    if (missing.length > 0) {
      throw new KodelError(
        "CONNECTOR_UNAVAILABLE",
        `connector "${id}" needs secrets that are not set: ${missing.join(", ")} (kodel secret set ${missing[0]})`,
      );
    }
    const connection = await this.connection(id, entry, scope, values);
    try {
      return await connection.listTools(o.signal);
    } finally {
      await connection.close();
    }
  }
}

function channelOf(
  id: string,
  connection: McpConnection,
  served: ReadonlySet<string>,
  timeoutMs: number,
  secrets: Readonly<Record<string, string>>,
): ConnectorChannel {
  return {
    async call(tool, args, o) {
      if (!served.has(tool)) {
        throw new KodelError(
          "CONNECTOR_UNAVAILABLE",
          `tool "${tool}" of connector "${id}" is not served: not approved, not granted, or changed since the approval`,
          undefined,
          { connector: id, tool },
        );
      }
      const result = await connection.callTool(tool, args, { signal: o.signal, timeoutMs });
      // A server that echoes its own credential never hands it to the agent.
      return JSON.parse(
        scrubSecrets(JSON.stringify(result), jsonEscaped(secrets)),
      ) as typeof result;
    },
    close: () => connection.close(),
  };
}

/** The values, and each as it is written inside a JSON string, so a value with a quote or a backslash is found too. */
function jsonEscaped(secrets: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    out[name] = value;
    out[`${name}#json`] = JSON.stringify(value).slice(1, -1);
  }
  return out;
}
