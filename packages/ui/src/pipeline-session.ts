/**
 * One pipeline as the page has it open: what the node read, and the person's draft of it, shared by the screen in the
 * centre and the windows of its steps on the right. A draft is the text: the form and the YAML both change it, and
 * the node's engine checks every version (`POST .../pipelines/check`). A draft is kept in the page's storage, so a
 * reload or a node that drops does not lose it.
 */
import type {
  NodeClient,
  PipelineCheckView,
  PipelineEdit,
  PipelineSpecView,
  PipelineView,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { readDraft, writeDraft } from "./draft-store";

export interface PipelineDraft {
  /** The text being edited. */
  text: string;
  /** The hash of the text it was made from; absent for a new pipeline. */
  base?: string;
  /** The text it was made from, for the diff; absent for a new pipeline. */
  baseText?: string;
}

export interface PipelineSession {
  project: string;
  name: string;
  /** What the node read; absent while it is asked, or for a new pipeline. */
  view?: PipelineView;
  error?: string;
  draft?: PipelineDraft;
  /** The engine's reading of the draft; absent until it answers. */
  check?: PipelineCheckView;
  /** The last steps the engine could read: the diagram stays while the text is broken. */
  spec?: PipelineSpecView;
  checking: boolean;
  /** The step chosen in the diagram. */
  selected?: string;
}

const sessions = new Map<string, PipelineSession>();
const listeners = new Map<string, Set<() => void>>();
const keyOf = (project: string, name: string) => `${project}\u0000${name}`;
const storageKey = (project: string, name: string) => `pipeline.${project}.${name}`;

function emit(key: string) {
  for (const listener of listeners.get(key) ?? []) listener();
}

export function sessionOf(project: string, name: string): PipelineSession {
  const key = keyOf(project, name);
  let found = sessions.get(key);
  if (found === undefined) {
    const draft = readDraft<PipelineDraft>(storageKey(project, name));
    found = { project, name, checking: false, ...(draft === undefined ? {} : { draft }) };
    sessions.set(key, found);
  }
  return found;
}

export function updateSession(
  project: string,
  name: string,
  change: (s: PipelineSession) => Partial<PipelineSession>,
): PipelineSession {
  const key = keyOf(project, name);
  const before = sessionOf(project, name);
  const next: PipelineSession = { ...before, ...change(before) };
  sessions.set(key, next);
  if (next.draft !== before.draft) writeDraft(storageKey(project, name), next.draft);
  emit(key);
  return next;
}

/** The session of a pipeline, drawn again whenever it changes. */
export function usePipelineSession(project: string, name: string): PipelineSession {
  const key = keyOf(project, name);
  const [, tick] = useState(0);
  useEffect(() => {
    const listener = () => tick((n) => n + 1);
    const set = listeners.get(key) ?? new Set();
    set.add(listener);
    listeners.set(key, set);
    return () => {
      set.delete(listener);
    };
  }, [key]);
  return sessionOf(project, name);
}

/** Read the pipeline from the node again. */
export async function loadPipeline(api: NodeClient, project: string, name: string): Promise<void> {
  try {
    const view = await api.pipeline(name, project);
    updateSession(project, name, (s) => ({
      view,
      error: undefined,
      spec: s.draft === undefined ? view.spec : (s.spec ?? view.spec),
    }));
  } catch (e) {
    updateSession(project, name, () => ({ error: e instanceof Error ? e.message : String(e) }));
  }
}

/** Why a change made in the form is not taken: the text holds a value that looks like a secret. */
export const REDACTED_EDIT =
  "The text holds something that looks like a secret, so the form cannot change it: edit the YAML instead";

/** The latest check asked, by pipeline: an answer of another pipeline's check is never older than this one's. */
const sequences = new Map<string, number>();
let sequence = 0;

/**
 * The draft becomes `text`, with `edits` applied by the node; the engine's reading of it follows. A slower answer to an
 * older text is dropped.
 */
export async function changeDraft(
  api: NodeClient,
  project: string,
  name: string,
  text: string,
  edits: PipelineEdit[] = [],
): Promise<PipelineCheckView | undefined> {
  const key = keyOf(project, name);
  const now = ++sequence;
  sequences.set(key, now);
  const latest = () => sequences.get(key) === now;
  const s = updateSession(project, name, (old) => ({
    draft: { ...(old.draft ?? draftOf(old.view)), text },
    checking: true,
  }));
  const base = s.draft?.base === undefined ? undefined : s.name;
  try {
    const check = await api.checkPipeline(text, base, edits, project);
    if (!latest()) return check;
    if (check.yaml?.includes("[REDACTED:") === true) {
      // A text the node redacted is not the person's text: taken as the draft, the marker would be saved in place of
      // the value. The form's edit is refused instead of lost, and the draft stays as the person wrote it.
      updateSession(project, name, () => ({
        checking: false,
        check: { ok: false, issues: [{ message: REDACTED_EDIT, path: [] }] },
      }));
      return check;
    }
    updateSession(project, name, (old) => ({
      check,
      checking: false,
      ...(check.spec === undefined ? {} : { spec: check.spec }),
      ...(check.yaml === undefined || old.draft === undefined
        ? {}
        : { draft: { ...old.draft, text: check.yaml } }),
    }));
    return check;
  } catch (e) {
    if (latest()) {
      updateSession(project, name, () => ({
        checking: false,
        check: {
          ok: false,
          issues: [{ message: e instanceof Error ? e.message : String(e), path: [] }],
        },
      }));
    }
    return undefined;
  }
}

/** A draft of what the node read: the person starts from the text as it is. */
export function draftOf(view: PipelineView | undefined): PipelineDraft {
  return view === undefined
    ? { text: "" }
    : { text: view.yaml, base: view.hash, baseText: view.yaml };
}

/** Start a draft (editing), from what the node read or from a text given (a proposal, a version, a template). */
export function startDraft(project: string, name: string, draft: PipelineDraft): void {
  updateSession(project, name, () => ({ draft, check: undefined }));
}

export function dropDraft(project: string, name: string): void {
  updateSession(project, name, (s) => ({ draft: undefined, check: undefined, spec: s.view?.spec }));
}

export function selectStep(project: string, name: string, slug: string | undefined): void {
  updateSession(project, name, () => ({ selected: slug }));
}

/** Whether the draft says something the node's text does not. */
export function draftChanged(s: PipelineSession): boolean {
  return s.draft !== undefined && s.draft.text !== (s.draft.baseText ?? "");
}
