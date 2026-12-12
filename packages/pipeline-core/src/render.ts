/**
 * Filling `{{task}}`, `{{task.slug}}`, `{{task.key}}`, `{{run.slug}}`, `{{run.start_date}}` and
 * `{{run.base_branch}}` into the strings of a pipeline.
 */
import { runSlug, slugify, startDate } from "./slug";

export interface RenderContext {
  task: string;
  /** The key of the run's task; without one (or with one that is not safe) `{{task.key}}` stays as written. */
  taskKey?: string | undefined;
  /** What the run itself gives; absent where no run exists (a dry run), and then these stay as written. */
  run?: { slug: string; startDate: string; baseBranch?: string };
}

/** The part of a run's state the placeholders are made from. */
export interface RenderSource {
  task: string;
  slug?: string | undefined;
  taskKey?: string | undefined;
  startedAt: number;
  baseBranch?: string | undefined;
}

/**
 * A tracker's key may be any printable text, and `{{task.key}}` goes into commands too: only a key of
 * letters, digits, `.`, `_` and `-` is filled, so a key can never be read by the shell as code.
 */
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A branch name goes into commands as well: only one the shell reads as a plain word is filled. */
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/** One place that says what a run gives the placeholders, so a new one is a change here. */
export function renderContextOf(state: RenderSource): RenderContext {
  return {
    task: state.task,
    ...(state.taskKey === undefined ? {} : { taskKey: state.taskKey }),
    // A run from before it had a title gets the name the task text would have given it.
    run: {
      slug: state.slug ?? runSlug(undefined, state.task),
      startDate: startDate(state.startedAt),
      ...(state.baseBranch === undefined ? {} : { baseBranch: state.baseBranch }),
    },
  };
}

/** `\{{` stays a literal `{{`; anything that is not a known placeholder is left as written. */
export function renderTemplate(template: string, context: RenderContext): string {
  const slug = slugify(context.task);
  const ESCAPED = "\u0000";
  return template
    .replace(/\\\{\{/g, ESCAPED)
    .replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (whole: string, name: string) => {
      if (name === "task") return context.task;
      if (name === "task.slug") return slug;
      if (name === "task.key") {
        const key = context.taskKey;
        return key !== undefined && SAFE_KEY.test(key) ? key : whole;
      }
      if (name === "run.slug") return context.run?.slug ?? whole;
      if (name === "run.start_date") return context.run?.startDate ?? whole;
      if (name === "run.base_branch") {
        const branch = context.run?.baseBranch;
        return branch !== undefined && SAFE_BRANCH.test(branch) && !branch.includes("..")
          ? branch
          : whole;
      }
      return whole;
    })
    .replaceAll(ESCAPED, "{{");
}

/** Render every string inside a JSON-like value. */
export function renderDeep<T>(value: T, context: RenderContext): T {
  if (typeof value === "string") return renderTemplate(value, context) as T;
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, context)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, renderDeep(v, context)]),
    ) as T;
  }
  return value;
}
