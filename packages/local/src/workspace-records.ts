/**
 * The node's records of workspaces (TASK-WS), one file each: `<state base>/workspaces/<id>.json`. The state base is
 * closed to every sandbox, so an agent never writes a record; the node writes one when it makes a folder and changes
 * it under a lock of its own. The records of all the node's projects lie in one folder: a sandbox, which knows only
 * the folder it opens, finds the record of that folder without knowing the project.
 */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  decodeWorkspaceRecord,
  encodeWorkspaceRecord,
  isWorkspaceId,
  KodelError,
  sameWorkspaceUser,
  type TemplateSandboxLayer,
  WORKSPACE_RECORD_VERSION,
  type WorkspaceRecord,
  type WorkspaceRecordRepo,
  type WorkspaceUser,
} from "@kodel-ai/pipeline-core";
import { withDirLock } from "./dir-lock";

export const workspacesDir = (stateBase: string): string => join(stateBase, "workspaces");
const fileOf = (stateBase: string, id: string): string => {
  if (!isWorkspaceId(id)) throw new Error(`workspace record: bad id ${id}`);
  return join(workspacesDir(stateBase), `${id}.json`);
};

function write(stateBase: string, value: WorkspaceRecord): void {
  const dir = workspacesDir(stateBase);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fileOf(stateBase, value.id);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, encodeWorkspaceRecord(value), { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

const missing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

const unreadable = (id: string, why?: string): KodelError =>
  new KodelError(
    "WORKDIR_INVALID",
    `the node's record of workspace ${id} cannot be read${why === undefined ? "" : ` (${why})`}`,
  );

/**
 * The record of an id; `undefined` only when there is none. A record that is there but cannot be read throws
 * (`WORKDIR_INVALID`), and one of a newer format throws `UNSUPPORTED_FORMAT` ("upgrade kodel"): it may narrow the
 * sandbox of its folder, so it is never taken for a record that is not there.
 */
export function readWorkspaceRecord(stateBase: string, id: string): WorkspaceRecord | undefined {
  // No record is kept under a name that is not an id (one an agent wrote in a journal, say).
  if (!isWorkspaceId(id)) return undefined;
  let text: string;
  try {
    text = readFileSync(fileOf(stateBase, id), "utf8");
  } catch (error) {
    if (missing(error)) return undefined;
    throw unreadable(id, (error as NodeJS.ErrnoException | null)?.code);
  }
  const found = decodeWorkspaceRecord(text);
  if (found === undefined) throw unreadable(id);
  return found;
}

/** Every record the node keeps, or those of one project (its checkout, resolved). */
export function listWorkspaceRecords(stateBase: string, project?: string): WorkspaceRecord[] {
  let names: string[];
  try {
    names = readdirSync(workspacesDir(stateBase));
  } catch {
    return [];
  }
  const out: WorkspaceRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let found: WorkspaceRecord | undefined;
    try {
      found = readWorkspaceRecord(stateBase, name.slice(0, -".json".length));
    } catch {
      // A list shows what can be read; a record that cannot is refused where it is used, by its id or its folder.
      continue;
    }
    if (found !== undefined && (project === undefined || found.project === project))
      out.push(found);
  }
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

const LIVE = new Set<WorkspaceRecord["status"]>(["preparing", "ready"]);

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const within = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/**
 * The folder a record names, read from its text alone: what is known of a record this kodel cannot decode (a newer
 * format, or a damaged one).
 */
function pathNamedBy(text: string): string | undefined {
  try {
    const path = (JSON.parse(text) as { path?: unknown } | null)?.path;
    return typeof path === "string" ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The live record of the workspace a folder lies in (the folder itself, or a subfolder of it: a project in a
 * subfolder of its repository works there). The deepest one wins. A record of the folder this kodel cannot read throws
 * (`UNSUPPORTED_FORMAT` for a newer one): the record may narrow the sandbox of the folder, so the folder is not taken
 * for one without a record.
 */
export function workspaceOfFolder(stateBase: string, folder: string): WorkspaceRecord | undefined {
  const target = real(folder);
  let names: string[];
  try {
    names = readdirSync(workspacesDir(stateBase));
  } catch {
    return undefined;
  }
  let best: WorkspaceRecord | undefined;
  for (const name of names) {
    if (!name.endsWith(".json") || !isWorkspaceId(name.slice(0, -".json".length))) continue;
    let text: string;
    try {
      text = readFileSync(join(workspacesDir(stateBase), name), "utf8");
    } catch (error) {
      if (missing(error)) continue;
      // Which folder it holds is not known, so it may be this one: the folder is not taken for one without a record.
      throw unreadable(
        name.slice(0, -".json".length),
        (error as NodeJS.ErrnoException | null)?.code,
      );
    }
    let found: WorkspaceRecord | undefined;
    let refusal: unknown;
    try {
      found = decodeWorkspaceRecord(text);
    } catch (error) {
      refusal = error;
    }
    if (found === undefined) {
      const path = pathNamedBy(text);
      if (path === undefined || !within(path, target)) continue;
      if (refusal instanceof KodelError) throw refusal;
      throw new KodelError(
        "WORKDIR_INVALID",
        `the node's record of workspace ${name.slice(0, -".json".length)}, which holds ${folder}, cannot be read`,
      );
    }
    if (!LIVE.has(found.status) || !within(found.path, target)) continue;
    if (best === undefined || found.path.length > best.path.length) best = found;
  }
  return best;
}

export interface NewWorkspace {
  project: string;
  path: string;
  owner: WorkspaceUser;
  task?: string;
  template?: string;
  sandbox_layer?: TemplateSandboxLayer;
  /** `worktree` by default. */
  isolation?: WorkspaceRecord["isolation"];
  /** `preparing` while `post_setup` runs; `ready` by default. */
  status?: "preparing" | "ready";
  repos: WorkspaceRecordRepo[];
}

export function createWorkspaceRecord(
  stateBase: string,
  input: NewWorkspace,
  now: () => Date = () => new Date(),
): WorkspaceRecord {
  const at = now().toISOString();
  const value: WorkspaceRecord = {
    v: WORKSPACE_RECORD_VERSION,
    id: randomUUID(),
    project: input.project,
    status: input.status ?? "ready",
    path: input.path,
    isolation: input.isolation ?? "worktree",
    owner: input.owner,
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.template === undefined ? {} : { template: input.template }),
    ...(input.sandbox_layer === undefined ? {} : { sandbox_layer: input.sandbox_layer }),
    repos: input.repos,
    users: [input.owner],
    created_at: at,
    last_activity_at: at,
  };
  write(stateBase, value);
  return value;
}

/** Changes a record under its lock; `undefined` when it is not there. */
export async function updateWorkspaceRecord(
  stateBase: string,
  id: string,
  change: (current: WorkspaceRecord) => WorkspaceRecord,
  now: () => Date = () => new Date(),
): Promise<WorkspaceRecord | undefined> {
  return updateWorkspaceRecordIf(stateBase, id, change, now);
}

/**
 * Changes a record under its lock when `change` answers a new one; when it answers `undefined` nothing is written.
 * `undefined` for a record that is not there or was left as it was: what a decision taken on an earlier read (taking a
 * workspace, taking it away) needs, so that it holds only if the record is still as it was read.
 */
export async function updateWorkspaceRecordIf(
  stateBase: string,
  id: string,
  change: (current: WorkspaceRecord) => WorkspaceRecord | undefined,
  now: () => Date = () => new Date(),
): Promise<WorkspaceRecord | undefined> {
  mkdirSync(workspacesDir(stateBase), { recursive: true, mode: 0o700 });
  return withDirLock(`${fileOf(stateBase, id)}.lock`, () => {
    const current = readWorkspaceRecord(stateBase, id);
    if (current === undefined) return undefined;
    const changed = change(current);
    if (changed === undefined) return undefined;
    const next = { ...changed, id: current.id, last_activity_at: now().toISOString() };
    write(stateBase, next);
    return next;
  });
}

const runsOf = (users: readonly WorkspaceUser[]): string[] =>
  users.flatMap((u) => (u.kind === "run" ? [u.runId] : [])).sort();

/**
 * Adds someone who works in a workspace (a run started in a session's folder, a session in a run's), under the record's
 * lock: only a `ready` one is joined, never one being made, failed or taken away. With `asFound`, the record the caller
 * chose it by, it is joined only if no run joined it since. `undefined` when it was not joined.
 */
export const joinWorkspace = (
  stateBase: string,
  id: string,
  user: WorkspaceUser,
  now?: () => Date,
  asFound?: WorkspaceRecord,
): Promise<WorkspaceRecord | undefined> =>
  updateWorkspaceRecordIf(
    stateBase,
    id,
    (current) => {
      if (current.status !== "ready") return undefined;
      if (asFound !== undefined && runsOf(current.users).join() !== runsOf(asFound.users).join()) {
        return undefined;
      }
      return current.users.some((u) => sameWorkspaceUser(u, user))
        ? current
        : { ...current, users: [...current.users, user] };
    },
    now,
  );
