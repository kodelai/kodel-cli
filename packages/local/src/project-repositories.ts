/**
 * The repositories of a project (TASK-WS, `docs/workspaces.md`): its catalog, kept in the project's settings on the node
 * (`project.repositories`), and what a workspace of the project is made of. The first is the checkout the project was
 * added from (`primary`); a person adds others. A project with more than one gets a workspace of clones, one per
 * repository, for each run and session; a project of one keeps its worktrees.
 */
import {
  KodelError,
  type ProjectIdentity,
  parseProjectIdentity,
  type Repository,
} from "@kodel-ai/pipeline-core";
import { ensureProjectIdentity, withSettingsLock } from "./project-identity";
import { projectHome, readProjectSettings, writeProjectSettings } from "./project-settings";
import { type CloneRepo, REPO_NAME } from "./workspace-clones";

/** Adds a repository to a project's catalog; refused for a name that is there or a URL the format does not keep. */
export async function addProjectRepository(
  root: string,
  repo: { name: string; clone_url: string; default_branch: string },
  env: Record<string, string | undefined> = process.env,
): Promise<ProjectIdentity> {
  if (!REPO_NAME.test(repo.name)) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `"${repo.name}" is not a repository name: lowercase letters, digits, _ and -, from a letter or a digit`,
    );
  }
  await ensureProjectIdentity(root, env);
  const home = await projectHome(root, env);
  return withSettingsLock(home, async () => {
    const settings = await readProjectSettings(home);
    const project = settings.project;
    if (project === undefined)
      throw new KodelError("CONFIG_INVALID", "the project has no identity");
    if (project.repositories.some((r) => r.name === repo.name)) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `the project has a repository "${repo.name}" already`,
      );
    }
    const next = parseProjectIdentity({
      ...project,
      repositories: [...project.repositories, { ...repo, primary: false }],
    });
    return (await writeProjectSettings(home, { ...settings, project: next })).project ?? next;
  });
}

/** Takes a repository out of the catalog; the one the project was added from stays. Its mirror is left to the sweep. */
export async function removeProjectRepository(
  root: string,
  name: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ProjectIdentity> {
  const home = await projectHome(root, env);
  return withSettingsLock(home, async () => {
    const settings = await readProjectSettings(home);
    const project = settings.project;
    const found = project?.repositories.find((r) => r.name === name);
    if (project === undefined || found === undefined) {
      throw new KodelError("INVALID_ARGUMENTS", `the project has no repository "${name}"`);
    }
    if (found.primary) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `"${name}" is the repository the project was added from; it stays`,
      );
    }
    const next = parseProjectIdentity({
      ...project,
      repositories: project.repositories.filter((r) => r.name !== name),
    });
    return (await writeProjectSettings(home, { ...settings, project: next })).project ?? next;
  });
}

/** What a workspace of the project is made of when it has several repositories; none for a project of one. */
export interface ProjectClones {
  /** The project's folder name for its mirrors: its uuid. */
  project: string;
  repos: CloneRepo[];
}

/**
 * The clones a workspace of the project is made of, from its catalog: every repository, the one the project was added
 * from fetched from its checkout when it names no URL. `undefined` for a project of one repository.
 */
export function clonesOf(
  identity: ProjectIdentity | undefined,
  root: string,
): ProjectClones | undefined {
  if (identity === undefined || identity.repositories.length < 2) return undefined;
  return {
    project: identity.uuid,
    repos: identity.repositories.map((r: Repository) => {
      const url = r.clone_url ?? (r.primary ? `file://${root}` : undefined);
      if (url === undefined) {
        throw new KodelError(
          "CONFIG_INVALID",
          `the repository "${r.name}" of the project names no clone URL`,
        );
      }
      return { name: r.name, url, base_branch: r.default_branch };
    }),
  };
}
