/**
 * The limits a start by hand is held to (`docs/serve.md`, "The limits"): the project's at the host (its settings
 * under the state base) and the executor's `max_agents` over every project. Inside the node the load comes from its
 * queue; outside it (the TUI) from the node's record, written at each of its looks. A start by hand takes a place and
 * never waits: when no place is free it says `full`, and `force` (the person's "start it anyway") goes past it.
 */
import {
  canonicalRoot,
  nodePlace,
  readAgentLimits,
  readNodeRecord,
  readRegistry,
  resolveBase,
} from "@kodel-ai/local";
import type { HostQueue, SessionListEntry } from "@kodel-ai/pipeline-core";
import { emptyRegistry, maxAgentsOf, type ProjectAgentLimits } from "@kodel-ai/pipeline-core/node";

/** What a start by hand counts against. */
export interface ManualLimits {
  /** The project's limits at the host. */
  project: ProjectAgentLimits;
  /** The project's sessions started by hand that live: they hold places of the cap and of the executor. */
  sessions: number;
  /** The executor: its limit, and the agents at work of every other project. */
  executor: { max_agents: number; others: number };
}

/** The node's queue, when the start is made inside the node. */
export interface NodeLoad {
  project: string;
  queue: HostQueue;
}

/** A session started by hand (`kx-…`, a `worker` record) that is alive holds a place. */
export const liveHandSessions = (entries: readonly SessionListEntry[]): number =>
  entries.filter(
    (entry) =>
      entry.worker !== undefined &&
      entry.problem === undefined &&
      (entry.status.state === "starting" || entry.status.state === "running"),
  ).length;

/**
 * The agents at work of the other projects of the node, as its record says (each project's at its last cycle); 0 when
 * no node runs for this state base or its record cannot be read: then only this project is counted.
 */
async function othersFromRecord(root: string, base: string): Promise<number> {
  const read = await readNodeRecord(nodePlace({ base })).catch(() => undefined);
  if (read?.kind !== "record" || !read.alive) return 0;
  const own = await canonicalRoot(root).catch(() => root);
  return read.record.projects
    .filter((project) => project.path !== own)
    .reduce((sum, project) => sum + (project.working ?? 0), 0);
}

/** The limits of a start by hand in the project at `root`; throws when the project's settings cannot be read. */
export async function manualLimits(input: {
  root: string;
  environment: Record<string, string | undefined>;
  /** The project's session records (`kodel agent ls`). */
  sessions: () => Promise<readonly SessionListEntry[]>;
  node?: NodeLoad;
}): Promise<ManualLimits> {
  const read = await readAgentLimits(input.root, input.environment);
  if (read.problem !== undefined) {
    throw new Error(`the project's settings at the host cannot be read: ${read.problem}`);
  }
  const sessions = liveHandSessions(await input.sessions().catch(() => []));
  if (input.node !== undefined) {
    const load = input.node.queue.load();
    return {
      project: read.limits,
      sessions,
      executor: {
        max_agents: load.max_agents,
        others: input.node.queue.othersWorking(input.node.project),
      },
    };
  }
  const base = resolveBase(input.environment);
  const registry = await readRegistry(base).catch(() => emptyRegistry());
  return {
    project: read.limits,
    sessions,
    executor: {
      max_agents: maxAgentsOf(registry),
      others: await othersFromRecord(input.root, base),
    },
  };
}

/**
 * The most agents of the project's runs at work after a start, by both limits, and which of them binds: the project's
 * cap (`agents.max`) or the executor (`max_agents`).
 */
export function runPlaces(limits: ManualLimits): { max: number; bound: "cap" | "max_agents" } {
  const byExecutor = limits.executor.max_agents - limits.executor.others - limits.sessions;
  const byCap =
    limits.project.max === undefined
      ? Number.POSITIVE_INFINITY
      : limits.project.max - limits.sessions;
  return byCap <= byExecutor
    ? { max: byCap, bound: "cap" }
    : { max: byExecutor, bound: "max_agents" };
}
