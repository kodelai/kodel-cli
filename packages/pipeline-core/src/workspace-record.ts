/**
 * The node's record of a workspace (TASK-WS): one prepared folder a run or a session works in, as Kodel Server's
 * `WorkspaceView` names it. The node writes it when it makes the folder, outside anything an agent can write, and
 * every later question about the folder (which git folders a sandbox opens, who still works there) is answered from
 * the record, never from the files in the folder: an agent writes those.
 *
 * Pure: the shape, its codec and the rules of an id. Where records are kept is an adapter's (`@kodel-ai/local`).
 */
import { z } from "zod";
import { KodelError } from "./errors";
import { SESSION_WID_PATTERN } from "./manager-view";
import { REPOSITORY_NAME, UUID_PATTERN } from "./project";
import { RUN_ID_PATTERN } from "./run-id";
import {
  TEMPLATE_SLUG,
  type TemplateSandboxLayer,
  templateLayerSchema,
} from "./workspace-template";

export const WORKSPACE_RECORD_VERSION = 1;

export const WORKSPACE_STATUSES = ["preparing", "ready", "failed", "deleting", "deleted"] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

/** Who works in a workspace: a run or a session started without one. */
export type WorkspaceUser = { kind: "run"; runId: string } | { kind: "session"; wid: string };

/** One repository of a workspace, as git laid it out when the node made the folder. */
export interface WorkspaceRecordRepo {
  /** Where the repository is inside the workspace: `.` for a workspace of one repository. */
  clone_path: string;
  /** The branch the node made for the work, as a full ref (`refs/heads/kodel/<id>`). */
  branch: string;
  /** The commit the work began at; none for a repository without commits. */
  base_commit?: string;
  /** The worktree's own folder in the main checkout's `.git` (`<common>/worktrees/<name>`), resolved. */
  gitdir: string;
  /** The main checkout's `.git`, resolved. */
  common_dir: string;
}

export interface WorkspaceRecord {
  v: typeof WORKSPACE_RECORD_VERSION;
  id: string;
  /** The project's checkout, resolved: the records of a node are listed per project by it. */
  project: string;
  status: WorkspaceStatus;
  error_message?: string;
  /** The folder, resolved. */
  path: string;
  /**
   * `worktree`: a git worktree of the project's checkout (a project of one repository). `clone`: one clone of its own
   * per repository of the project, made from the node's mirror (a project of several).
   */
  isolation: "worktree" | "clone";
  owner: WorkspaceUser;
  task?: string;
  /** The template it was prepared with. */
  template?: string;
  /**
   * The node's layer of that template as it was when the folder was made: its sandbox is the node's narrowed by this
   * one, so a later edit of the template does not change a workspace that exists.
   */
  sandbox_layer?: TemplateSandboxLayer;
  repos: WorkspaceRecordRepo[];
  /** Everyone who works or worked in it; the owner first. */
  users: WorkspaceUser[];
  created_at: string;
  last_activity_at: string;
}

const user = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run"), runId: z.string().regex(RUN_ID_PATTERN) }).strict(),
  z.object({ kind: z.literal("session"), wid: z.string().regex(SESSION_WID_PATTERN) }).strict(),
]);

const absolute = z
  .string()
  .min(1)
  .max(4_096)
  .refine((p) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p), "must be an absolute path");

const repo = z
  .object({
    // `.` or the name of one folder in the workspace: never a path that leaves it (the clean-up removes it).
    clone_path: z.union([z.literal("."), z.string().regex(REPOSITORY_NAME)]),
    branch: z.string().regex(/^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/),
    base_commit: z
      .string()
      .regex(/^[0-9a-f]{40,64}$/)
      .optional(),
    gitdir: absolute,
    common_dir: absolute,
  })
  .strict();

const record = z
  .object({
    v: z.literal(WORKSPACE_RECORD_VERSION),
    id: z.string().regex(UUID_PATTERN),
    project: absolute,
    status: z.enum(WORKSPACE_STATUSES),
    error_message: z.string().max(4_000).optional(),
    path: absolute,
    isolation: z.enum(["worktree", "clone"]),
    owner: user,
    task: z.string().min(1).max(200).optional(),
    template: z.string().regex(TEMPLATE_SLUG).optional(),
    sandbox_layer: templateLayerSchema.optional(),
    repos: z.array(repo).max(64),
    users: z.array(user).max(1_000),
    created_at: z.string().datetime(),
    last_activity_at: z.string().datetime(),
  })
  .strict();

export const encodeWorkspaceRecord = (value: WorkspaceRecord): string =>
  `${JSON.stringify(record.parse(value), null, 2)}\n`;

/**
 * A record from its text; `undefined` for one that is not a record of this format ("cannot read"). A record of a
 * newer format is refused with `UNSUPPORTED_FORMAT` ("upgrade kodel"): it is there, and it may narrow the sandbox in a
 * way this kodel does not know.
 */
export function decodeWorkspaceRecord(text: string): WorkspaceRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && Number.isInteger(v) && v > WORKSPACE_RECORD_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `a workspace record of format ${v} was written by a newer kodel (this one reads ${WORKSPACE_RECORD_VERSION}); upgrade kodel`,
    );
  }
  const parsed = record.safeParse(raw);
  return parsed.success ? (parsed.data as WorkspaceRecord) : undefined;
}

export const isWorkspaceId = (id: string): boolean => UUID_PATTERN.test(id);

export function assertWorkspaceId(id: string): string {
  if (!isWorkspaceId(id)) {
    throw new KodelError("INVALID_ARGUMENTS", `"${id.slice(0, 80)}" is not a workspace id`);
  }
  return id;
}

export const sameWorkspaceUser = (a: WorkspaceUser, b: WorkspaceUser): boolean =>
  a.kind === "run"
    ? b.kind === "run" && a.runId === b.runId
    : b.kind === "session" && a.wid === b.wid;

export const workspaceUserLabel = (u: WorkspaceUser): string =>
  u.kind === "run" ? `run:${u.runId}` : `session:${u.wid}`;
