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
