/**
 * What the settings screen of a project works out without drawing: the draft the person edits, what is changed in
 * it, and the patch the node is sent. The node checks the values again (`POST /v1/projects/{id}/settings`).
 */
import type { ProjectSettings, ProjectSettingsPatch, TaskStore } from "@kodel-ai/node-client";

/** The fields of the screen; one section per group, so a later setting adds a section. */
export interface SettingsDraft {
  store: TaskStore;
  adapter: string;
  /** The `local` adapter's prefix of the keys; empty means its default. */
  prefix: string;
  /** The limits of the project's agents, as typed; `max` empty means no cap of the project. */
  max: string;
  maxRuns: string;
  maxParallel: string;
}

/** The prefix of the `local` adapter's keys: what its own check takes (`local-adapter.ts`). */
const PREFIX = /^[A-Z][A-Z0-9]{1,9}$/;

export function draftOf(settings: ProjectSettings): SettingsDraft {
  const local = settings.tasks.adapters.local ?? {};
  return {
    store: settings.tasks.store,
    adapter: settings.tasks.adapter,
    prefix: typeof local.prefix === "string" ? local.prefix : "",
    // A node of an older build says nothing of the limits: its defaults.
    max: settings.agents?.max === undefined ? "" : String(settings.agents.max),
    maxRuns: String(settings.agents?.max_runs ?? 1),
    maxParallel: String(settings.agents?.max_parallel ?? 8),
  };
}

/** A limit of the agents: a whole number from 1 to 64 (the node's own bounds). */
const LIMIT = /^(?:[1-9]|[1-5][0-9]|6[0-4])$/;

/** Why the draft cannot be saved, or undefined. */
export function draftProblem(draft: SettingsDraft): string | undefined {
  if (draft.adapter === "local" && draft.prefix !== "" && !PREFIX.test(draft.prefix)) {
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
  a.adapter === b.adapter &&
  a.prefix === b.prefix &&
  a.max === b.max &&
  a.maxRuns === b.maxRuns &&
  a.maxParallel === b.maxParallel;

/** The change the node is sent: only what differs from what it said; the `local` block is replaced as a whole. */
export function patchOf(saved: ProjectSettings, draft: SettingsDraft): ProjectSettingsPatch {
  const was = draftOf(saved);
  const tasks: NonNullable<ProjectSettingsPatch["tasks"]> = {};
  if (draft.store !== was.store) tasks.store = draft.store;
  if (draft.adapter !== was.adapter) tasks.adapter = draft.adapter;
  if (draft.prefix !== was.prefix) {
    const { prefix: _old, ...rest } = saved.tasks.adapters.local ?? {};
    tasks.adapters = { local: draft.prefix === "" ? rest : { ...rest, prefix: draft.prefix } };
  }
  const agents: NonNullable<ProjectSettingsPatch["agents"]> = {};
  if (draft.max !== was.max) agents.max = draft.max === "" ? null : Number(draft.max);
  if (draft.maxRuns !== was.maxRuns) agents.max_runs = Number(draft.maxRuns);
  if (draft.maxParallel !== was.maxParallel) agents.max_parallel = Number(draft.maxParallel);
  return {
    ...(Object.keys(tasks).length === 0 ? {} : { tasks }),
    ...(Object.keys(agents).length === 0 ? {} : { agents }),
  };
}
