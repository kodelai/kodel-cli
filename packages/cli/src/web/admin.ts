/**
 * What the node's page may ask of the node about the projects of this machine (TASK-WAMV's neighbour, the
 * desktop's onboarding): the person's `kodel project add|rm|serve` and `kodel agent doctor` as calls. The
 * handler checks who asks (a paired device or the socket, `docs/web.md`) and audits; this port does the work and says
 * why it refused, with the status and code the answer carries.
 */
import type {
  EngineView,
  ProjectCheck,
  ProjectSettingsPatch,
  ProjectSettingsView,
  ProjectView,
} from "@kodel-ai/node-client";

export type AdminFailure = { ok: false; status: number; code: string; message: string };
export type AdminResult<T> = ({ ok: true } & T) | AdminFailure;

export interface NodeAdmin {
  engines(): Promise<AdminResult<{ engines: EngineView[] }>>;
  check(path: string): Promise<AdminResult<{ check: ProjectCheck }>>;
  add(input: {
    path: string;
    serve?: boolean;
    id?: string;
  }): Promise<AdminResult<{ project: ProjectView; init: { git: boolean; kodel: boolean } }>>;
  /** `git clone` of a repository into a new folder `name` in `path`; it registers nothing. */
  clone(input: {
    url: string;
    path: string;
    name?: string;
    /** Given to git for this clone only (over https), never kept, never in the address or a file. */
    token?: string;
    /** The variable the project's agents get the token in: the checkout's helper reads it (TASK-PSBC). */
    token_env?: string;
  }): Promise<AdminResult<{ path: string }>>;
  remove(id: string): Promise<AdminResult<Record<never, never>>>;
  serve(id: string, on: boolean): Promise<AdminResult<{ project: ProjectView }>>;
  /** The person's settings of the project, kept under the node's state base. */
  settings(id: string): Promise<AdminResult<ProjectSettingsView>>;
  /** Change them: the result is checked as the tracker would read it before it is written. */
  setSettings(id: string, patch: ProjectSettingsPatch): Promise<AdminResult<ProjectSettingsView>>;
  /** Whether the registry has the project: the one lookup `DELETE`, `serve` and `settings` need (`unknown_project` otherwise). */
  has(id: string): Promise<AdminResult<{ known: boolean }>>;
}
