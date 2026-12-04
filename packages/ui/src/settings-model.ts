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
}

/** The prefix of the `local` adapter's keys: what its own check takes (`local-adapter.ts`). */
const PREFIX = /^[A-Z][A-Z0-9]{1,9}$/;

export function draftOf(settings: ProjectSettings): SettingsDraft {
  const local = settings.tasks.adapters.local ?? {};
  return {
    store: settings.tasks.store,
    adapter: settings.tasks.adapter,
    prefix: typeof local.prefix === "string" ? local.prefix : "",
  };
}

/** Why the draft cannot be saved, or undefined. */
export function draftProblem(draft: SettingsDraft): string | undefined {
  if (draft.adapter === "local" && draft.prefix !== "" && !PREFIX.test(draft.prefix)) {
    return "The prefix is 2 to 10 capital letters and digits, starting with a letter (like TASK).";
  }
  return undefined;
}

export const sameDraft = (a: SettingsDraft, b: SettingsDraft): boolean =>
  a.store === b.store && a.adapter === b.adapter && a.prefix === b.prefix;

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
  return Object.keys(tasks).length === 0 ? {} : { tasks };
}
