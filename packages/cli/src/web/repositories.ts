/**
 * The repositories of a project as the window reads and changes them (TASK-WS, `docs/workspaces.md`): its catalog in
 * its settings on the node. Adding and taking out are the person's, like the rest of the project's settings.
 */
import {
  addProjectRepository,
  ensureProjectIdentity,
  removeProjectRepository,
  updateProjectRepository,
} from "@kodel-ai/local";
import type { RepositoryView } from "@kodel-ai/node-client";
import type { ProjectIdentity } from "@kodel-ai/pipeline-core";

export interface WebRepositories {
  list(): Promise<RepositoryView[]>;
  add(repo: {
    name: string;
    clone_url: string;
    default_branch: string;
    lazy?: boolean;
    add?: "ask" | "agent";
  }): Promise<RepositoryView[]>;
  update(
    name: string,
    change: { lazy?: boolean; add?: "ask" | "agent" },
  ): Promise<RepositoryView[]>;
  remove(name: string): Promise<RepositoryView[]>;
}

const viewsOf = (identity: ProjectIdentity): RepositoryView[] =>
  identity.repositories.map((r) => ({
    name: r.name,
    ...(r.clone_url === undefined ? {} : { clone_url: r.clone_url }),
    default_branch: r.default_branch,
    primary: r.primary,
    lazy: r.lazy === true,
    add: r.add ?? "ask",
  }));

export function webRepositories(
  root: string,
  env: Record<string, string | undefined>,
): WebRepositories {
  return {
    list: async () => viewsOf(await ensureProjectIdentity(root, env)),
    add: async (repo) => viewsOf(await addProjectRepository(root, repo, env)),
    update: async (name, change) => viewsOf(await updateProjectRepository(root, name, change, env)),
    remove: async (name) => viewsOf(await removeProjectRepository(root, name, env)),
  };
}
