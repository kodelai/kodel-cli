/**
 * The workspaces of a project in its settings (TASK-WS, `docs/workspaces.md`): the words and the state of each card.
 * Pure, so a test reads it without a browser.
 */
import type { WorkspaceItemView } from "@kodel-ai/node-client";
import { agoWords, shortRoot } from "./where-model";

export interface WorkspaceBadge {
  text: string;
  tone: "ok" | "wait" | "bad";
}

/** The state of a workspace as a badge: what it is doing, in the person's words. */
export function workspaceBadge(w: WorkspaceItemView): WorkspaceBadge {
  if (w.status === "failed") return { text: "Setup failed", tone: "bad" };
  if (w.status === "preparing") return { text: "Preparing", tone: "wait" };
  if (w.status === "deleting") return { text: "Removing", tone: "wait" };
  return w.in_use_by.length > 0 ? { text: "In use", tone: "ok" } : { text: "Free", tone: "ok" };
}

/** Who a workspace was made for, in words: `run r_0my3`, `session k3f9`. */
export function userWords(label: string): string {
  if (label.startsWith("run:")) return `run ${label.slice(4)}`;
  if (label.startsWith("session:")) return `session ${label.slice(8)}`;
  return label;
}

/** The title of a card: the task when there is one, else who it was made for. */
export const workspaceName = (w: WorkspaceItemView): string =>
  w.task === undefined ? `Workspace of ${userWords(w.owner)}` : `Task ${w.task}`;

/** The facts of a card, as label and value, in the order a person reads them. */
export function workspaceFacts(w: WorkspaceItemView, now: number): [string, string][] {
  const facts: [string, string][] = [];
  if (w.in_use_by.length > 0) facts.push(["Working there", w.in_use_by.map(userWords).join(", ")]);
  facts.push(["Made for", userWords(w.owner)]);
  if (w.branch !== undefined) facts.push(["Branch", w.branch]);
  facts.push(["Template", w.template ?? "none"]);
  facts.push(["Folder", shortRoot(w.path, 60)]);
  const last = Date.parse(w.last_activity_at);
  if (!Number.isNaN(last)) facts.push(["Last used", agoWords(last, now)]);
  return facts;
}

/** Why Remove is not offered as it is, or nothing when it is. */
export function removeBlocked(w: WorkspaceItemView): string | undefined {
  if (w.status === "deleting") return "It is being removed.";
  if (w.in_use_by.length > 0) {
    return `${w.in_use_by.map(userWords).join(", ")} still ${w.in_use_by.length === 1 ? "works" : "work"} there.`;
  }
  return undefined;
}

/** The lead of the section, with how many are in use. */
export function workspacesLead(list: readonly WorkspaceItemView[]): string {
  const busy = list.filter((w) => w.in_use_by.length > 0).length;
  if (list.length === 0) return "";
  return `${list.length} workspace${list.length === 1 ? "" : "s"}, ${busy} in use. A workspace nobody uses for a week is removed on its own; its branch stays.`;
}
