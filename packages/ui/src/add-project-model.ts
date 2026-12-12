/** What the screen of adding a project says, apart from the screen (`add-project.tsx`). */
import type { GitHubRepo, ProjectCheck } from "@kodel-ai/node-client";

/** What the node will do to the folder, in words; empty when it adds it as it is. */
export function preparationOf(check: ProjectCheck): string[] {
  const steps: string[] = [];
  if (check.init?.git) steps.push("make it a git repository (git init)");
  if (check.init?.kodel) steps.push("write a basic .kodel/config.yaml");
  return steps;
}

/** The repositories whose name or description has every word of `query`, in the order GitHub gave them. */
export function filterRepos(repos: GitHubRepo[], query: string): GitHubRepo[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  if (words.length === 0) return repos;
  return repos.filter((r) => {
    const text = `${r.full_name} ${r.description ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
