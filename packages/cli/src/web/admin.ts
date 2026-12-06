/**
 * What the node's page may ask of the node about the projects of this machine (TASK-WAMV's neighbour, the
 * desktop's onboarding): the person's `kodel project add|rm|pause|resume` and `kodel agent doctor` as calls. The
 * handler checks who asks (a paired device or the socket, `docs/web.md`) and audits; this port does the work and says
 * why it refused, with the status and code the answer carries.
 */
import type {
  EngineView,
  GitHubFlowView,
  GitHubRepo,
  GitHubView,
  NodeSettingsView,
  ProjectCheck,
  ProjectSettingsPatch,
  ProjectSettingsView,
  ProjectView,
} from "@kodel-ai/node-client";

export type AdminFailure = { ok: false; status: number; code: string; message: string };
export type AdminResult<T> = ({ ok: true } & T) | AdminFailure;

/**
 * What `DELETE /v1/projects/{id}?files=1` deletes from the node's disk: the project's folder and the worktrees the
 * node made for its runs and sessions outside it (those inside go with the folder).
 */
export interface FilesPlan {
  id: string;
  /** The project's folder, at its real path. */
  root: string;
  worktrees: string[];
}

export interface NodeAdmin {
  engines(): Promise<AdminResult<{ engines: EngineView[] }>>;
  check(path: string): Promise<AdminResult<{ check: ProjectCheck }>>;
  add(input: {
    path: string;
    id?: string;
  }): Promise<AdminResult<{ project: ProjectView; init: { git: boolean; kodel: boolean } }>>;
  /**
   * `git clone` of a repository into a new folder `name` in `path` (`~` is the node's home folder; a missing `path`
   * is made); it registers nothing. With a token an ssh address is cloned over https.
   */
  clone(input: {
    url: string;
    path: string;
    name?: string;
    /** Given to git for this clone only (over https), never kept, never in the address or a file. */
    token?: string;
    /** The variable the project's agents get the token in; by default the one of the host (`GITHUB_TOKEN`, ...). */
    token_env?: string;
    /** Clone with the node's own GitHub sign-in in place of a token. */
    github?: boolean;
  }): Promise<AdminResult<{ path: string; url: string; secret?: string }>>;
  /** The node's own settings: where clones go, and its GitHub sign-in. */
  nodeSettings(): Promise<AdminResult<{ settings: NodeSettingsView }>>;
  /** `projects_folder: null` goes back to the default. */
  setNodeSettings(patch: {
    projects_folder: string | null;
  }): Promise<AdminResult<{ settings: NodeSettingsView }>>;
  github(): Promise<AdminResult<{ github: GitHubView }>>;
  /** `by`: who asked, `local` or `device <id>`. */
  connectGitHub(by: string): Promise<AdminResult<{ flow: GitHubFlowView }>>;
  disconnectGitHub(): Promise<AdminResult<{ github: GitHubView }>>;
  githubRepos(): Promise<AdminResult<{ repos: GitHubRepo[] }>>;
  remove(id: string): Promise<AdminResult<Record<never, never>>>;
  /**
   * Whether the files of a registered project may be deleted, and which: refused, with what holds, when a guard does
   * not pass (`docs/web.md`, "Remove a project and its files"). Deletes nothing.
   */
  planDelete(id: string): Promise<AdminResult<{ plan: FilesPlan }>>;
  /** Checks the plan again, now that the node let the project go, and deletes; says what was deleted. */
  deleteFiles(plan: FilesPlan): Promise<AdminResult<{ deleted: string[] }>>;
  /** The person's settings of the project, kept under the node's state base. */
  settings(id: string): Promise<AdminResult<ProjectSettingsView>>;
  /** Change them: the result is checked as the tracker would read it before it is written. */
  setSettings(id: string, patch: ProjectSettingsPatch): Promise<AdminResult<ProjectSettingsView>>;
  /** Whether the registry has the project: the one lookup `DELETE` and `settings` need (`unknown_project` otherwise). */
  has(id: string): Promise<AdminResult<{ known: boolean }>>;
}
