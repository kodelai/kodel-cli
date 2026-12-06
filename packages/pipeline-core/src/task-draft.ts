/**
 * The draft of a task made from a run or a session that had none (TS5, "Create task from this"): a title and a
 * text built from what the history has (the goal, the files changed, how it ended). Only a draft: the person edits
 * it and confirms, and the task is made from what they confirm. Pure; the caller redacts what it hands in.
 */
import type { JournalRecord } from "./run";
import { TASK_LIMITS } from "./tasks";

export interface TaskDraft {
  title: string;
  body: string;
}

/** The most changed files a draft lists; the rest are counted. */
export const DRAFT_FILES = 30;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The first line of a text, cut to a title's length at a word where it can be. */
export function draftTitle(text: string, fallback: string): string {
  const first =
    text
      .split("\n")
      .map(oneLine)
      .find((line) => line !== "") ?? "";
  const line = first === "" ? fallback : first;
  const max = Math.min(TASK_LIMITS.title, 120);
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const filesPart = (files: readonly string[]): string[] => {
  if (files.length === 0) return [];
  const shown = [...files].sort().slice(0, DRAFT_FILES);
  const more = files.length - shown.length;
  return [
    "",
    "Changed files:",
    ...shown.map((file) => `- ${file}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ];
};

/** What a run's journal says the agent did, last word first: the summaries of its completed steps. */
export function runSummaries(journal: readonly JournalRecord[]): string[] {
  return journal
    .filter((r) => r.event === "agent_completed" && typeof r.summary === "string")
    .map((r) => oneLine(String(r.summary)))
    .filter((summary) => summary !== "")
    .reverse();
}

export interface RunDraftInput {
  runId: string;
  /** The text the run was started with: its goal. */
  task: string;
  slug?: string;
  pipeline?: string;
  status: string;
  /** Why it ended, for a run that failed or was canceled. */
  reason?: string;
  journal: readonly JournalRecord[];
  /** The files the run changed, when that can be told. */
  files: readonly string[];
}

export function runTaskDraft(input: RunDraftInput): TaskDraft {
  const summaries = runSummaries(input.journal);
  const outcome =
    input.status === "completed"
      ? "completed"
      : input.status === "running" || input.status === "paused"
        ? `still ${input.status}`
        : `${input.status}${input.reason === undefined ? "" : `: ${oneLine(input.reason)}`}`;
  const lines = [
    "Goal:",
    input.task.trim(),
    ...filesPart(input.files),
    "",
    `Outcome: run ${input.runId}${input.pipeline === undefined ? "" : ` (pipeline ${input.pipeline})`} ${outcome}.`,
    ...(summaries[0] === undefined ? [] : [`The agent's last word: ${summaries[0]}`]),
  ];
  return {
    title: draftTitle(input.task, input.slug ?? `Work of run ${input.runId}`),
    body: lines.join("\n").slice(0, TASK_LIMITS.body),
  };
}

export interface SessionDraftInput {
  /** The name of the session (`kx-<wid>`). */
  name: string;
  /** The first line of what the person asked. */
  title: string;
  branch: string;
  /** What the person said in the session, oldest first. */
  messages: readonly string[];
  files: readonly string[];
}

export function sessionTaskDraft(input: SessionDraftInput): TaskDraft {
  const asked = input.messages.map((m) => m.trim()).filter((m) => m !== "");
  const lines = [
    "Goal:",
    asked[0] ?? input.title,
    ...(asked.length > 1
      ? ["", "Then asked:", ...asked.slice(1, 6).map((m) => `- ${oneLine(m)}`)]
      : []),
    ...filesPart(input.files),
    "",
    `Worked by hand in session ${input.name} on branch ${input.branch}.`,
  ];
  return {
    title: draftTitle(input.title, `Work of session ${input.name}`),
    body: lines.join("\n").slice(0, TASK_LIMITS.body),
  };
}
