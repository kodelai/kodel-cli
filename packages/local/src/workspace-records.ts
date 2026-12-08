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

/** The record of an id; `undefined` when there is none or it cannot be read. */
export function readWorkspaceRecord(stateBase: string, id: string): WorkspaceRecord | undefined {
  try {
    return decodeWorkspaceRecord(readFileSync(fileOf(stateBase, id), "utf8"));
  } catch {
    return undefined;
  }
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
    const found = readWorkspaceRecord(stateBase, name.slice(0, -".json".length));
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
 * The live record of the workspace a folder lies in (the folder itself, or a subfolder of it: a project in a
 * subfolder of its repository works there). The deepest one wins.
 */
export function workspaceOfFolder(stateBase: string, folder: string): WorkspaceRecord | undefined {
  const target = real(folder);
  let best: WorkspaceRecord | undefined;
  for (const found of listWorkspaceRecords(stateBase)) {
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
  mkdirSync(workspacesDir(stateBase), { recursive: true, mode: 0o700 });
  return withDirLock(`${fileOf(stateBase, id)}.lock`, () => {
    const current = readWorkspaceRecord(stateBase, id);
    if (current === undefined) return undefined;
    const next = { ...change(current), id: current.id, last_activity_at: now().toISOString() };
    write(stateBase, next);
    return next;
  });
}

/** Adds someone who works in a workspace (a run started in a session's folder, a session in a run's). */
export const joinWorkspace = (
  stateBase: string,
  id: string,
  user: WorkspaceUser,
  now?: () => Date,
): Promise<WorkspaceRecord | undefined> =>
  updateWorkspaceRecord(
    stateBase,
    id,
    (current) =>
      current.users.some((u) => sameWorkspaceUser(u, user))
        ? current
        : { ...current, users: [...current.users, user] },
    now,
  );
