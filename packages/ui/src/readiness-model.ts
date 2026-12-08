/** What the readiness screen says at its top: ready, or how many things stop the node (`readiness.tsx`). */
import type { NodeReadiness, ReadinessGroup } from "@kodel-ai/node-client";

export function readinessSummary(view: NodeReadiness): { ready: boolean; text: string } {
  const items = view.groups.flatMap((g) => g.items);
  const problems = items.filter((i) => i.state === "problem").length;
  const unknown = items.filter((i) => i.state === "unknown").length;
  if (problems > 0) {
    return {
      ready: false,
      text: `${problems} ${problems === 1 ? "problem" : "problems"} to fix`,
    };
  }
  return {
    ready: true,
    text: unknown > 0 ? `Ready · ${unknown} not known` : "Ready",
  };
}

/**
 * How long the screen waits for the node's check before it gives up. The node gives up on each git call within 15 s
 * and checks the projects side by side, so an answer this late means one of its checks hangs on its machine.
 */
export const READINESS_GIVE_UP_MS = 45_000;

/** What the screen says while the node checks: what it checks, and for how long already. */
export function checkingText(elapsedMs: number): string {
  const s = Math.floor(Math.max(0, elapsedMs) / 1000);
  const base = "Checking the engines, git and the projects on the node…";
  if (s < 3) return base;
  const slow = s >= 15 ? " Git or an engine on the node is slow to answer." : "";
  return `${base} ${s} s.${slow}`;
}

/** Why the screen gave up waiting, and what to do. */
export function gaveUpText(giveUpMs: number = READINESS_GIVE_UP_MS): string {
  return `The node did not finish its check in ${Math.round(giveUpMs / 1000)} s: an engine or git hangs on its machine (a sign-in prompt, a network that does not answer). Check again, or run kodel daemon check there.`;
}

/** A group of the readiness screen: still checked (since `from`), in, or given up on. */
export type GroupSlot =
  | { key: string; title: string; state: "checking"; from: number }
  | { key: string; title: string; state: "done"; group: ReadinessGroup }
  | { key: string; title: string; state: "failed"; message: string };

/** The groups as the screen shows them: every group that is in, in the node's order, then the projects asked for. */
export function slotsOf(
  machine: readonly ReadinessGroup[],
  projects: readonly GroupSlot[],
): GroupSlot[] {
  return [
    ...machine.map(
      (group): GroupSlot => ({ key: group.title, title: group.title, state: "done", group }),
    ),
    ...projects,
  ];
}

/** The verdict at the top while groups still come in: how many are in, then the verdict of all of them. */
export function slotsSummary(
  slots: readonly GroupSlot[],
): { ready: boolean; text: string } | undefined {
  if (slots.length === 0) return undefined;
  const done = slots.flatMap((s) => (s.state === "done" ? [s.group] : []));
  const checking = slots.filter((s) => s.state === "checking").length;
  const failed = slots.filter((s) => s.state === "failed").length;
  const all = readinessSummary({ ready: true, checked_at: 0, groups: done });
  if (checking > 0) {
    return { ready: false, text: `Checking · ${slots.length - checking} of ${slots.length} in` };
  }
  if (failed > 0) {
    return { ready: false, text: `${all.ready ? "" : `${all.text} · `}${failed} not answered` };
  }
  return all;
}

/** What a group the node did not answer in time says, with what to do. */
export function groupGaveUpText(title: string, giveUpMs: number = READINESS_GIVE_UP_MS): string {
  return `${title}: the node did not answer in ${Math.round(giveUpMs / 1000)} s; git or an engine hangs there (a sign-in prompt, a network that does not answer). Check again, or run kodel daemon check on the node.`;
}

/** The wait for a part of the check ended before the node answered. */
export class GaveUp extends Error {
  constructor() {
    super("the node did not answer in time");
  }
}

/** What a group that is still checked says: for how long already. */
export function groupCheckingText(elapsedMs: number): string {
  const s = Math.floor(Math.max(0, elapsedMs) / 1000);
  return s < 3
    ? "Checking…"
    : `Checking… ${s} s${s >= 15 ? ": git or an engine is slow to answer" : ""}`;
}
