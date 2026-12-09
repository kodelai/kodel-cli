/**
 * The repositories of a project in its settings (TASK-WS): the words of the section and a name from an address. Pure.
 */
import type { RepositoryView } from "@kodel-ai/node-client";

/** The name a repository gets from its address: the last part of the path, without `.git`, as the catalog takes it. */
export function repositoryNameOf(url: string): string {
  const last = url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .split(/[/:]/)
    .at(-1)
    ?.replace(/\.git$/, "");
  return (last ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

/** The line under the section's title: what several repositories change. */
export function repositoriesLead(list: readonly RepositoryView[]): string {
  if (list.length <= 1) {
    return "The project is one repository: its runs work in worktrees of it. Add another and each run and session works in clones of all of them.";
  }
  return `The project is ${list.length} repositories: each run and session works in a workspace with a clone of every one of them, in a folder named after it.`;
}

/** How a repository comes into a workspace, in a sentence under its card. */
export function arrivalText(repo: Pick<RepositoryView, "name" | "lazy" | "add">): string {
  const when =
    repo.lazy === true
      ? `A new workspace has no ${repo.name}/ at first.`
      : `Every new workspace gets ${repo.name}/.`;
  const who =
    repo.add === "agent"
      ? "When one lacks it, the run's agent adds it on its own."
      : "When one lacks it, the run's agent asks you, and it shows in the inbox.";
  return `${when} ${who}`;
}
