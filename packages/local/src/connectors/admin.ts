/**
 * The connectors of one project on this node (TASK-YX58): the catalog and the node's secrets, the project's secrets
 * and its grants, and the person's changes of them. Every write here is a person's (`kodel connector add|rm|approve|
 * grant|revoke`, the window); an agent only reads (`ls`, `tools`, `doctor`).
 */
import { relative, sep } from "node:path";
import {
  type ConnectorGrant,
  type ConnectorInfo,
  type ConnectorScope,
  connectorIdProblem,
  KodelError,
} from "@kodel-ai/pipeline-core";
import { readRegistry } from "../node/registry-file";
import { updateProjectSettings } from "../project-identity";
import { ProjectSecrets } from "../project-secrets";
import { projectHome, readProjectSettings } from "../project-settings";
import { commandSandbox } from "../sandbox";
import { resolveBase } from "../storage-paths";
import { LocalConnectorSource } from "./source";
import { ConnectorStore, NodeSecrets } from "./store";

export interface ConnectorPlace {
  base: string;
  store: ConnectorStore;
  home: Awaited<ReturnType<typeof projectHome>>;
  /** The project's folder relative to the base (`projects/<id>`, `checkouts/<key>`). */
  project: string;
  projectSecrets: ProjectSecrets;
  nodeSecrets: NodeSecrets;
  source: LocalConnectorSource;
  scope: ConnectorScope;
}

export async function connectorPlace(
  root: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ConnectorPlace> {
  const base = resolveBase(env);
  const home = await projectHome(root, env);
  const project = relative(base, home.folder).split(sep).join("/");
  const store = new ConnectorStore(base);
  const projectSecrets = new ProjectSecrets(base, project);
  const nodeSecrets = new NodeSecrets(base);
  const source = new LocalConnectorSource({
    store,
    grants: async (scope) =>
      scope.kind === "project" ? ((await readProjectSettings(home)).connectors ?? {}) : {},
    secrets: (scope) => (scope.kind === "project" ? [projectSecrets, nodeSecrets] : [nodeSecrets]),
    env,
    sandbox: commandSandbox({ stateBase: base, env }),
  });
  return {
    base,
    store,
    home,
    project,
    projectSecrets,
    nodeSecrets,
    source,
    scope: { kind: "project", project },
  };
}

/** The catalog as this project sees it: every connector with its facts here. */
export async function connectorStatuses(place: ConnectorPlace): Promise<ConnectorInfo[]> {
  return place.source.list(place.scope, { signal: AbortSignal.timeout(30_000) });
}

/** Grant a connector of the catalog to the project, with masks or every approved tool. Replaces a grant there was. */
export async function grantConnector(
  place: ConnectorPlace,
  id: string,
  grant: ConnectorGrant,
): Promise<void> {
  const problem = connectorIdProblem(id);
  if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
  if ((await place.store.readCatalog()).connectors[id] === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `no connector "${id}" in the node's catalog (kodel connector ls)`,
    );
  }
  await updateProjectSettings(place.home, (settings) => ({
    ...settings,
    connectors: { ...(settings.connectors ?? {}), [id]: grant },
  }));
}

/** Take a grant away; whether there was one. */
export async function revokeConnector(place: ConnectorPlace, id: string): Promise<boolean> {
  let had = false;
  await updateProjectSettings(place.home, (settings) => {
    const grants = { ...(settings.connectors ?? {}) };
    if (grants[id] === undefined) return settings;
    had = true;
    delete grants[id];
    const { connectors: _, ...rest } = settings;
    return Object.keys(grants).length === 0 ? rest : { ...rest, connectors: grants };
  });
  return had;
}

/**
 * The connectors of the node's manager sessions (TASK-YX58): the same catalog, the grants of `manager.connectors` in
 * the registry, the node's secrets only (no project's). A registry that cannot be read grants nothing.
 */
export function managerConnectorSource(
  base: string,
  env: Record<string, string | undefined> = process.env,
): { source: LocalConnectorSource; scope: ConnectorScope; store: ConnectorStore } {
  const store = new ConnectorStore(base);
  const nodeSecrets = new NodeSecrets(base);
  const source = new LocalConnectorSource({
    store,
    grants: async (scope) =>
      scope.kind === "manager"
        ? ((await readRegistry(base).catch(() => undefined))?.manager?.connectors ?? {})
        : {},
    secrets: () => [nodeSecrets],
    env,
    sandbox: commandSandbox({ stateBase: base, env }),
  });
  return { source, scope: { kind: "manager" }, store };
}
