/**
 * What the settings screen of a project works out without drawing: the draft the person edits, what is changed in
 * it, and the patch the node is sent. The node checks the values again (`POST /v1/projects/{id}/settings`).
 */
import type {
  PipelineStore,
  ProjectSettings,
  ProjectSettingsPatch,
  TaskSourcePolicy,
  TaskSourceSettings,
  TaskStore,
} from "@kodel-ai/node-client";

/** The fields of the screen; one section per group, so a later setting adds a section. */
export interface SettingsDraft {
  store: TaskStore;
  /** The local source's prefix of the keys; empty means its default. */
  prefix: string;
  /** The source new tasks go to when they name none (`tasks.default_create`). */
  defaultCreate: string;
  /** The limits of the project's agents, as typed; `max` empty means no cap of the project. */
  max: string;
  maxRuns: string;
  maxParallel: string;
  /** Where the pipelines are kept (`pipelines.store`). */
  pipelines: PipelineStore;
  /** At a change of the place: the node copies the pipelines of the place left into the new one, when it has none. */
  bringPipelines: boolean;
}

/** The prefix of the `local` adapter's keys: what its own check takes (`local-adapter.ts`). */
const PREFIX = /^[A-Z][A-Z0-9]{1,9}$/;

/** The source that is always there: the tracker kodel keeps itself. */
export const LOCAL_SOURCE = "local";

export function draftOf(settings: ProjectSettings): SettingsDraft {
  const local = settings.tasks.sources.find((source) => source.kind === LOCAL_SOURCE);
  return {
    store: settings.tasks.store,
    prefix: local?.prefix ?? "",
    defaultCreate: settings.tasks.default_create,
    // A node of an older build says nothing of the limits: its defaults.
    max: settings.agents?.max === undefined ? "" : String(settings.agents.max),
    maxRuns: String(settings.agents?.max_runs ?? 1),
    maxParallel: String(settings.agents?.max_parallel ?? 8),
    // A node of an older build keeps them in the project.
    pipelines: settings.pipelines?.store ?? "project",
    bringPipelines: true,
  };
}

const WHO: Record<TaskSourcePolicy, string> = {
  off: "nobody",
  person: "you",
  agent: "you and the agent",
};

/**
 * Who may create tasks in a source and move their status, in a few words. A node of an older build says nothing of
 * it: the defaults (the agent too in the local tracker, only the person elsewhere).
 */
export function policyText(source: Pick<TaskSourceSettings, "kind" | "create" | "transition">) {
  const fallback: TaskSourcePolicy = source.kind === LOCAL_SOURCE ? "agent" : "person";
  const create = WHO[source.create ?? fallback];
  const transition = WHO[source.transition ?? fallback];
  return create === transition
    ? `create and status: ${create}`
    : `create: ${create} · status: ${transition}`;
}

/** A limit of the agents: a whole number from 1 to 64 (the node's own bounds). */
const LIMIT = /^(?:[1-9]|[1-5][0-9]|6[0-4])$/;

/** Why the draft cannot be saved, or undefined. */
export function draftProblem(draft: SettingsDraft): string | undefined {
  if (draft.prefix !== "" && !PREFIX.test(draft.prefix)) {
    return "The prefix is 2 to 10 capital letters and digits, starting with a letter (like TASK).";
  }
  return agentsProblem(draft);
}

/** Why the limits of the agents cannot be saved, or undefined. */
export function agentsProblem(draft: SettingsDraft): string | undefined {
  const ok =
    (draft.max === "" || LIMIT.test(draft.max)) &&
    LIMIT.test(draft.maxRuns) &&
    LIMIT.test(draft.maxParallel);
  return ok
    ? undefined
    : "Each limit is a whole number from 1 to 64; leave the first empty for no cap of the project.";
}

export const sameDraft = (a: SettingsDraft, b: SettingsDraft): boolean =>
  a.store === b.store &&
  a.prefix === b.prefix &&
  a.defaultCreate === b.defaultCreate &&
  a.max === b.max &&
  a.maxRuns === b.maxRuns &&
  a.maxParallel === b.maxParallel &&
  a.pipelines === b.pipelines;

/**
 * The change the node is sent: only what differs from what it said. A new prefix sends the whole list of sources
 * back, the others as they were.
 */
export function patchOf(saved: ProjectSettings, draft: SettingsDraft): ProjectSettingsPatch {
  const was = draftOf(saved);
  const tasks: NonNullable<ProjectSettingsPatch["tasks"]> = {};
  if (draft.store !== was.store) tasks.store = draft.store;
  if (draft.defaultCreate !== was.defaultCreate) tasks.default_create = draft.defaultCreate;
  if (draft.prefix !== was.prefix) {
    tasks.sources = saved.tasks.sources.map((source) => {
      if (source.kind !== LOCAL_SOURCE) return source;
      const { prefix: _old, ...rest } = source;
      return draft.prefix === "" ? rest : { ...rest, prefix: draft.prefix };
    });
  }
  const agents: NonNullable<ProjectSettingsPatch["agents"]> = {};
  if (draft.max !== was.max) agents.max = draft.max === "" ? null : Number(draft.max);
  if (draft.maxRuns !== was.maxRuns) agents.max_runs = Number(draft.maxRuns);
  if (draft.maxParallel !== was.maxParallel) agents.max_parallel = Number(draft.maxParallel);
  return {
    ...(Object.keys(tasks).length === 0 ? {} : { tasks }),
    ...(Object.keys(agents).length === 0 ? {} : { agents }),
    // A place the node found is written once the person chooses one, even the same.
    ...(draft.pipelines !== was.pipelines
      ? { pipelines: { store: draft.pipelines, ...(draft.bringPipelines ? { bring: true } : {}) } }
      : {}),
  };
}

/**
 * The pipelines a change of their place would leave behind, and whether the node can bring them over: only into a place
 * that has none (`bring`), else they stay where they are and are not used from there. Nothing when the place is kept.
 */
export function pipelinesLeft(
  view: { pipelines?: { in_project: string[]; on_machine: string[] } },
  from: PipelineStore | undefined,
  to: PipelineStore,
): { names: string[]; canBring: boolean } | undefined {
  if (view.pipelines === undefined || from === undefined || from === to) return undefined;
  const left = from === "home" ? view.pipelines.on_machine : view.pipelines.in_project;
  const there = to === "home" ? view.pipelines.on_machine : view.pipelines.in_project;
  if (left.length === 0) return undefined;
  return { names: left, canBring: there.length === 0 };
}
