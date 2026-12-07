/** What the readiness screen says at its top: ready, or how many things stop the node (`readiness.tsx`). */
import type { NodeReadiness } from "@kodel-ai/node-client";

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
