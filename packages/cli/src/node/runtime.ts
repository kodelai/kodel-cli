/**
 * The set of objects the node keeps for one registered project (TASK-JEGN): the page's API and its
 * MCP servers (`projectWeb` in `cli.ts`, as `kodel web` built them), the inbox the page lists, and the
 * serve cycle (`createServeDaemon`, as `kodel serve` ran it). Built again when the project's config
 * changes; the old one takes no new call and finishes the ones in hand.
 */
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import {
  createCheckoutSyncer,
  createHostDriver,
  createManagerReads,
  createRunGatherer,
  createServeDaemon,
  ensureProjectIdentity,
  type LocalPipelineHost,
  liveUsersAmong,
  openTaskService,
  type ProjectRoot,
  projectHome,
  readAgentLimits,
  readProjectSettings,
  resolveBase,
  type ServeRecordHandle,
  type ServeSlotsPort,
  type ServeTasksPort,
  type StoragePlace,
  serveTasksOf,
  sweepWorkspaces,
  syncCheckout as syncCheckoutOf,
  type WorkspaceOccupant,
} from "@kodel-ai/local";
import {
  type HostQueue,
  type InboxItem,
  isTerminalState,
  type SessionListEntry,
} from "@kodel-ai/pipeline-core";
import type { RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { ServeMemory } from "@kodel-ai/pipeline-core/serve";
import { servePlaces } from "@kodel-ai/pipeline-core/serve";
import { liveHandSessions } from "../host-limits";
import { openMonitorSource } from "../monitor-command";
import type { WorkHandle } from "../tui/decide";
import type { WebApi } from "../web/handler";
import type { NodeWebProject } from "../web/node-web";
import { serveLauncherOf } from "../worker-factory";
import type { WorkerLauncher } from "../worker-launcher";
import { workerSessionWidOf } from "../worker-launcher";
import type { ProjectRuntime } from "./daemon";

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** What the node needs of a project's scope (`scopeOf` in `cli.ts`). */
export interface RuntimeScope {
  project(): Promise<ProjectRoot>;
  host(): Promise<LocalPipelineHost>;
  storagePlace(): Promise<StoragePlace>;
  openWorkerLauncher(): Promise<WorkerLauncher>;
  /** The project's session records (`kodel agent ls`): its sessions started by hand hold places. */
  sessionAdapter?(): Promise<{ list(): Promise<SessionListEntry[]> }>;
}

export interface BuiltWeb {
  api: WebApi;
  work: WorkHandle;
  redact: (text: string) => string;
  mcp?: NodeWebProject["mcp"];
}

export interface OpenRuntimeInput<S extends RuntimeScope> {
  entry: RegistryEntry;
  scope: S;
  /** Builds the page's API and MCP servers of the project (`projectWeb`). */
  web(scope: S): Promise<BuiltWeb>;
  platform: NodeJS.Platform;
  environment: Record<string, string | undefined>;
  /** The node's state base: where the project's settings, and the uuid in them, are kept. */
  base: string;
  launcher: { exec: string; args: string[] };
  version: string;
  log(line: string): void;
  /** The pages' view of the projects: the runtime puts its part in, and takes it out when it closes. */
  webs: Map<string, NodeWebProject>;
  /** The host's queue of the node's executor; absent: the project counts its places alone. */
  queue?: HostQueue;
}

/** Every string of a value through the project's redaction: what leaves the process is redacted. */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)]),
    ) as T;
  }
  return value;
}

/**
 * The shared list names projects side by side: a command of one is spelled with its `--root`, so it is
 * run against that project from any folder (TC-7).
 */
export function withRoot(item: InboxItem, root: string): InboxItem {
  const { command } = item;
  if (command === undefined || !command.startsWith("kodel ") || command.includes("--root ")) {
    return item;
  }
  const quoted = /^[\w./-]+$/.test(root) ? root : `'${root.replaceAll("'", "'\\''")}'`;
  return { ...item, command: `kodel --root ${quoted} ${command.slice("kodel ".length)}` };
}

export async function openProjectRuntime<S extends RuntimeScope>(
  input: OpenRuntimeInput<S>,
): Promise<ProjectRuntime> {
  const { entry, scope } = input;
  const built = await input.web(scope);
  const host = await scope.host();
  const { root, dataDir } = await scope.project();
  // The settings and the registry name one project: a uuid that differs is a registry written by hand, or
  // settings that were replaced; the project is not opened until a person sets it right.
  const identity = await ensureProjectIdentity(root, {
    ...input.environment,
    KODEL_STATE_DIR: input.base,
  });
  if (identity.uuid !== entry.uuid) {
    throw new Error(
      `the project's settings name it ${identity.uuid}, the registry ${entry.uuid}; remove it and add it again (kodel project rm, kodel project add)`,
    );
  }
  const place = await scope.storagePlace().catch(() => undefined);
  const launcher = input.platform === "win32" ? undefined : await scope.openWorkerLauncher();
  let tasks: ServeTasksPort | undefined;
  try {
    const opened = await openTaskService({
      storeRoot: dataDir,
      root,
      env: { ...input.environment, KODEL_STATE_DIR: input.base },
    });
    tasks = serveTasksOf(opened.service);
  } catch (error) {
    input.log(
      `the tracker cannot be opened (${error instanceof Error ? error.message : String(error)}); no task is started`,
    );
  }
  // The inbox of the page is the manager's (TASK-VAKC): one reckoning, so the page, `manager_inbox`
  // and `kodel monitor` list the same things.
  const reads = createManagerReads({
    host,
    ...(tasks === undefined ? {} : { tasks }),
    ...(place === undefined
      ? {}
      : {
          source: () =>
            openMonitorSource({
              host,
              root,
              dataDir,
              place,
              environment: input.environment,
              launcher: input.launcher,
            }),
        }),
  });
  const project: NodeWebProject = {
    id: entry.id,
    api: built.api,
    redact: built.redact,
    ...(built.mcp === undefined ? {} : { mcp: built.mcp }),
    inbox: async (): Promise<InboxItem[]> => {
      const data = await reads.inbox?.();
      return redactDeep(
        (data?.items ?? []).map((item) => withRoot(item, root)),
        built.redact,
      );
    },
  };
  input.webs.set(entry.id, project);
  const sessions = async (): Promise<number> => {
    if (scope.sessionAdapter === undefined) return 0;
    return liveHandSessions(await (await scope.sessionAdapter()).list().catch(() => []));
  };
  const queue = input.queue;
  /** One reader of the runs for the reports, so an ended run is read once. */
  let reports: ReturnType<typeof createRunGatherer> | undefined;
  // The host's drive of the runs whose agents it gives one step at a time (decision V13).
  const turn = launcher?.turn;
  const driver =
    launcher === undefined || turn === undefined
      ? undefined
      : createHostDriver({
          host,
          executor: {
            statuses: (runIds) => launcher.statuses(runIds),
            turn: (target) => turn(target.runId, target.text),
            finish: (runId) => launcher.finish(runId),
          },
          log: input.log,
        });
  // The project's limits at the host and its share of the executor's places, through the node's queue.
  const slots: ServeSlotsPort | undefined =
    queue === undefined
      ? undefined
      : {
          async limits() {
            const read = await readAgentLimits(root, input.environment);
            if (read.problem !== undefined) {
              throw new Error(`the project's settings at the host cannot be read: ${read.problem}`);
            }
            return read.limits;
          },
          sessions,
          grant: (report) => queue.report(entry.id, report),
        };
  // Keeping the checkout up to date with origin (`sync` of the settings), for a project of one repository.
  const syncCheckout = createCheckoutSyncer({
    read: async () => {
      const { sync } = await readProjectSettings(await projectHome(root, input.environment));
      const [only, ...more] = identity.repositories;
      return {
        ...sync,
        ...(only === undefined || more.length > 0 ? {} : { branch: only.default_branch }),
      };
    },
    log: (line) => input.log(`${entry.id}: ${line}`),
    sync: (branch) => syncCheckoutOf(root, branch),
  });
  return {
    identity,
    syncCheckout,
    serveWith(record: ServeRecordHandle, memory: ServeMemory | undefined) {
      if (launcher === undefined) throw new Error("no agents run on Windows");
      return createServeDaemon({
        root,
        storeRoot: dataDir,
        host,
        launcher: serveLauncherOf(launcher),
        ...(tasks === undefined ? {} : { tasks }),
        ...(slots === undefined ? {} : { slots }),
        record,
        log: input.log,
        version: input.version,
        ...(memory === undefined ? {} : { memory }),
      });
    },
    async report() {
      if (queue === undefined || launcher === undefined) return;
      // What the project has at work without a serve cycle: its runs' agents that work and its live sessions.
      reports ??= createRunGatherer({ host, launcher: serveLauncherOf(launcher), now: Date.now });
      const gathered = await reports.gather();
      const limits = await readAgentLimits(root, input.environment);
      queue.report(entry.id, {
        working: servePlaces(gathered.runs, gathered.unreadable).workers + (await sessions()),
        wanted: 0,
        ...(limits.limits.max === undefined ? {} : { cap: limits.limits.max }),
      });
    },
    async drive() {
      await driver?.drive();
    },
    async sweepWorkspaces() {
      try {
        const occupants = async (): Promise<WorkspaceOccupant[]> => {
          const found: WorkspaceOccupant[] = [];
          for (const summary of await host.runSummaries()) {
            const state = summary.state;
            if (state === undefined) throw new Error(`run ${summary.meta.runId} cannot be read`);
            if (state.workdir === undefined) continue;
            found.push({
              user: { kind: "run", runId: summary.meta.runId },
              path: realOr(state.workdir),
              live: !["completed", "failed", "canceled"].includes(state.status),
            });
          }
          const rows =
            scope.sessionAdapter === undefined ? [] : await (await scope.sessionAdapter()).list();
          for (const row of rows) {
            const wid = row.name === undefined ? undefined : workerSessionWidOf(row.name);
            if (wid === undefined || row.cwd === undefined) continue;
            found.push({
              user: { kind: "session", wid },
              path: realOr(row.cwd),
              live: !isTerminalState(row.status.state),
            });
          }
          return found;
        };
        // A list that cannot be read keeps every workspace: nothing is taken away on a guess.
        const known = await occupants();
        return await sweepWorkspaces(resolveBase(input.environment), await realpath(root), {
          liveUsers: async (record) => liveUsersAmong(record, known),
        });
      } catch (error) {
        input.log(
          `${entry.id}: the idle workspaces were not swept (${error instanceof Error ? error.message : String(error)})`,
        );
        return [];
      }
    },
    async close(drainMs: number) {
      if (input.webs.get(entry.id) === project) input.webs.delete(entry.id);
      // The engine work a decision on the page started is waited for, at most `drainMs`.
      if (!built.work.pending()) return;
      const finished = await Promise.race([
        built.work.wait().then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), drainMs).unref?.()),
      ]);
      if (!finished) await built.work.stop().catch(() => undefined);
    },
  };
}
