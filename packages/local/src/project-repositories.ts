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
  type WorkspaceRecord,
} from "@kodel-ai/pipeline-core";
import { ensureProjectIdentity, readProjectIdentity, withSettingsLock } from "./project-identity";
import { projectHome, readProjectSettings, writeProjectSettings } from "./project-settings";
import { realPath } from "./real-path";
import { resolveBase } from "./storage-paths";
import {
  addCloneToWorkspace,
  type CloneRepo,
  checkoutInSandbox,
  REPO_NAME,
} from "./workspace-clones";
import { readWorkspaceRecord } from "./workspace-records";

/** The person's command that adds a repository of the catalog to a workspace of clones. */
export const repoAddCommand = (workspace: string, name: string, branch?: string): string =>
  `kodel workspace add-repo ${workspace} ${name}${branch === undefined ? "" : ` --branch ${branch}`}`;

/** Adds a repository to a project's catalog; refused for a name that is there or a URL the format does not keep. */
export async function addProjectRepository(
  root: string,
  repo: {
    name: string;
    clone_url: string;
    default_branch: string;
    lazy?: boolean;
    add?: "ask" | "agent";
  },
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
      repositories: [
        ...project.repositories,
        {
          name: repo.name,
          clone_url: repo.clone_url,
          default_branch: repo.default_branch,
          primary: false,
          ...(repo.lazy === true ? { lazy: true } : {}),
          ...(repo.add === undefined ? {} : { add: repo.add }),
        },
      ],
    });
    return (await writeProjectSettings(home, { ...settings, project: next })).project ?? next;
  });
}

/**
 * Changes how a repository of the catalog comes into a workspace: cloned when one is made or later (`lazy`), and who adds
 * it later (`add`). The checkout the project was added from is always cloned.
 */
export async function updateProjectRepository(
  root: string,
  name: string,
  change: { lazy?: boolean; add?: "ask" | "agent" },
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
    if (found.primary && change.lazy === true) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `"${name}" is the repository the project was added from; it is always cloned`,
      );
    }
    const next = parseProjectIdentity({
      ...project,
      repositories: project.repositories.map((r) => {
        if (r.name !== name) return r;
        const { lazy: _lazy, add: _add, ...rest } = r;
        const lazy = change.lazy ?? r.lazy;
        const add = change.add ?? r.add;
        return {
          ...rest,
          ...(lazy === true ? { lazy: true } : {}),
          ...(add === undefined || add === "ask" ? {} : { add }),
        };
      }),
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
      return {
        name: r.name,
        url,
        base_branch: r.default_branch,
        ...(r.lazy === true ? { lazy: true } : {}),
      };
    }),
  };
}

const BASE_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;

/**
 * Adds one repository of the project's catalog to a workspace of clones of the project (TASK-WS): a lazy one, or one
 * the catalog gained after the workspace was made. `base_branch` starts it from another branch than the catalog's.
 * A sandbox started before the addition reads the new clone and does not write it; the next one writes it.
 */
export async function addRepositoryToWorkspace(
  root: string,
  workspace: string,
  name: string,
  options: { base_branch?: string; env?: Record<string, string | undefined> } = {},
): Promise<WorkspaceRecord> {
  const env = options.env ?? process.env;
  if (!REPO_NAME.test(name)) {
    throw new KodelError("INVALID_ARGUMENTS", `"${name.slice(0, 80)}" is not a repository name`);
  }
  if (
    options.base_branch !== undefined &&
    (!BASE_BRANCH.test(options.base_branch) || options.base_branch.includes(".."))
  ) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `"${options.base_branch.slice(0, 80)}" is not a branch name`,
    );
  }
  const stateBase = resolveBase(env);
  const record = readWorkspaceRecord(stateBase, workspace);
  if (record === undefined || record.status === "deleted") {
    throw new KodelError("UNKNOWN_WORKSPACE", `there is no workspace ${workspace}`);
  }
  const checkout = await realPath(root);
  if (record.project !== checkout) {
    throw new KodelError("UNKNOWN_WORKSPACE", `workspace ${workspace} is not one of this project`);
  }
  if (record.isolation !== "clone") {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `workspace ${workspace} is a worktree of the project's one repository: it takes no other`,
    );
  }
  const clones = clonesOf(await readProjectIdentity(root, env), checkout);
  const entry = clones?.repos.find((r) => r.name === name);
  if (clones === undefined || entry === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the project has no repository "${name}": a person adds it to the catalog first (kodel project repo add)`,
    );
  }
  try {
    return await addCloneToWorkspace({
      stateBase,
      project: clones.project,
      workspace,
      repo: {
        ...entry,
        ...(options.base_branch === undefined ? {} : { base_branch: options.base_branch }),
      },
      checkout: (dir) => checkoutInSandbox(stateBase, record.path, dir, env),
    });
  } catch (error) {
    if (error instanceof KodelError) throw error;
    throw new KodelError(
      "WORKDIR_CREATE_FAILED",
      `could not add ${name} to workspace ${workspace}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
