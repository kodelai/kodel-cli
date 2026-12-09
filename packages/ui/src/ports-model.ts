/**
 * The words of the ports of a workspace (TASK-WS, `docs/workspaces.md`, "Ports"): what the window says of a forward,
 * kept apart from the screen so that a test reads them.
 */
import type { ForwardItemView } from "@kodel-ai/node-client";

/** The badge of a forward: a word and its tone. */
export function forwardBadge(f: ForwardItemView): { word: string; tone: "ok" | "wait" | "bad" } {
  if (f.status === "dead") return { word: "Stopped", tone: "bad" };
  if (f.status === "closed") return { word: "Closed", tone: "wait" };
  if (f.visibility === "public") return { word: "Shared", tone: "wait" };
  return { word: "Open to you", tone: "ok" };
}

/** What it is: its label, else the port. */
export function forwardTitle(f: ForwardItemView): string {
  return f.label === undefined || f.label === "" ? `Port ${f.port}` : f.label;
}

/** Who opened it, in the person's words. */
export function forwardBy(f: ForwardItemView): string {
  return f.created_via === "agent" ? "opened by the agent" : "opened by you";
}

/** The forwards of one workspace that are worth showing: the open ones, then the ones that stopped, newest first. */
export function forwardsOf(
  list: ForwardItemView[],
  workspace: string | undefined,
): ForwardItemView[] {
  if (workspace === undefined) return [];
  const mine = list.filter((f) => f.workspace === workspace && f.status !== "closed");
  return [...mine.filter((f) => f.status === "open"), ...mine.filter((f) => f.status !== "open")];
}

export const PORTS_EMPTY =
  "No port is open. When the agent runs a server you can try (a dev server, a preview), it opens its port here.";
