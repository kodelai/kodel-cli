/**
 * The manager's workspace tools on this machine (TASK-WSPC): where the working copies of a project are (the main
 * checkout, the worktree each run recorded in its state, the folder each session started by hand recorded in its
 * record), the local adapters that read and run in them, the project's named commands as committed, and the record of
 * every command: a line of the node's audit, and an event in the journal of the run whose worktree it ran in.
 */
import { existsSync, realpathSync } from "node:fs";
import {
  appendAuditLine,
  committedCommands,
  listWorkspaceRecords,
  liveUsersAmong,
  localWorkspaces,
  readWorkspaceRecord,
  removeWorkspace,
  resolveBase,
  type WorkspaceLocation,
  type WorkspaceOccupant,
} from "@kodel-ai/local";
import type { WorkspaceItemView } from "@kodel-ai/node-client";
import {
  type ChangesData,
  type CommitDetail,
  type FileViewData,
  isTerminalState,
  type LogPage,
  type ManagerCommandRecord,
  type ManagerHost,
  parseWorkspaceId,
  type SessionListEntry,
  type TreeData,
  type WorkspacePlace,
  workspaceUserLabel,
} from "@kodel-ai/pipeline-core";
import { pipesAdapter } from "./agent-commands";
import { workerSessionWidOf } from "./worker-launcher";

/** What the ports need of the project's host (`LocalPipelineHost` fits). */
export interface WorkspaceHost {
  runSummaries(): Promise<
    {
      meta: { runId: string; root?: string };
      state: { status: string; workdir?: string; taskKey?: string } | undefined;
    }[]
  >;
  foreignRootOf?(meta: { runId: string; root?: string }): string | undefined;
  open(runId: string): Promise<
    | {
        noteManagerCommand(input: {
          kind: "named" | "exec";
          name?: string;
          command: string;
          exit: number;
          timedOut: boolean;
          durationMs: number;
        }): Promise<{ written: boolean }>;
      }
    | undefined
  >;
  historyRedact(text: string): string;
}

export interface WorkspacePortsInput {
  root: string;
  dataDir: string;
  host: WorkspaceHost;
  environment: Record<string, string | undefined>;
  /** How this program is started: the session adapter needs it to be built, and starts nothing for a list. */
  launcher: { exec: string; args: string[] };
  platform: string;
  now?: () => number;
}

const ENDED = ["completed", "failed", "canceled"];

/**
 * The sessions started by hand (`kx-<wid>`) among the rows of the session records, as users of the folder each recorded.
 * Fail closed: a row whose status is not real (it cannot be read, a newer kodel or another machine wrote it) still
 * works in its folder; one that does not say which session or which folder it is may be any of them, so the whole
 * list is refused and nothing is taken away on a guess.
 */
export function handSessionOccupants(rows: readonly SessionListEntry[]): WorkspaceOccupant[] {
  const found: WorkspaceOccupant[] = [];
  for (const row of rows) {
    const wid = row.name === undefined ? undefined : workerSessionWidOf(row.name);
    if (row.problem !== undefined) {
      if (row.name !== undefined && wid === undefined) continue;
      if (wid === undefined || row.cwd === undefined) {
        throw new Error(`session record ${row.id} cannot be read`);
      }
      found.push({ user: { kind: "session", wid }, path: realOr(row.cwd), live: true });
      continue;
    }
    if (wid === undefined || row.cwd === undefined) continue;
    found.push({
      user: { kind: "session", wid },
      path: realOr(row.cwd),
      live: !isTerminalState(row.status.state),
    });
  }
  return found;
}

/**
 * The runs and sessions of a project that have a folder of their own: the worktree each run recorded in its state, the
 * folder each session started by hand recorded in its record. Read at each call.
 */
export function workspaceLocations(
  input: Omit<WorkspacePortsInput, "dataDir" | "now">,
): () => Promise<WorkspaceLocation[]> {
  return async (): Promise<WorkspaceLocation[]> => {
    const found: WorkspaceLocation[] = [];
    for (const summary of await input.host.runSummaries()) {
      const state = summary.state;
      if (state?.workdir === undefined) continue;
      if (input.host.foreignRootOf?.(summary.meta) !== undefined) continue;
      // A finished run is listed while its worktree is still there: it is what a review reads.
      if (ENDED.includes(state.status) && !existsSync(state.workdir)) continue;
      found.push({
        ref: { kind: "run", runId: summary.meta.runId },
        path: state.workdir,
        state: state.status,
        ...(state.taskKey === undefined ? {} : { task: state.taskKey }),
      });
    }
    if (input.platform !== "win32") {
      try {
        const rows = await pipesAdapter({
          root: input.root,
          environment: input.environment,
          launcher: input.launcher,
        }).list();
        const seen = new Set<string>();
        for (const row of rows.sort((a, b) => (a.id < b.id ? 1 : -1))) {
          const wid = row.name === undefined ? undefined : workerSessionWidOf(row.name);
          if (wid === undefined || row.worker === undefined || row.cwd === undefined) continue;
          if (row.problem !== undefined || seen.has(wid)) continue;
          seen.add(wid);
          found.push({
            ref: { kind: "session", wid },
            path: row.cwd,
            state: row.status.state,
            ...(row.worker.task === undefined ? {} : { task: row.worker.task }),
          });
        }
      } catch {
        // No session records can be read here: the runs and the main checkout are still served.
      }
    }
    return withRecords(found, resolveBase(input.environment));
  };
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Each copy the node made a record of carries the record's id (TASK-WS): `ws:<id>` names it too. */
function withRecords(found: WorkspaceLocation[], stateBase: string): WorkspaceLocation[] {
  const byPath = new Map<string, string>();
  for (const record of listWorkspaceRecords(stateBase)) {
    if (record.status === "ready" || record.status === "preparing")
      byPath.set(record.path, record.id);
  }
  if (byPath.size === 0) return found;
  return found.map((location) => {
    const id = byPath.get(realOr(location.path));
    return id === undefined ? location : { ...location, workspace: id };
  });
}

const SESSION_OVER = ["exited", "killed", "lost"];

/**
 * The runs and sessions of a project with the folder each works in, and whether it still works there (TASK-WS): a run
 * that has not ended, a session that is not over. What a workspace is asked before it is taken away, so it fails
 * closed: a run or a session record that cannot be read, or session records that cannot be listed, throw, and the
 * removal refuses. `lenient` (a list a person reads, never a removal) leaves out what cannot be read instead.
 */
export function workspaceOccupants(
  input: Omit<WorkspacePortsInput, "dataDir" | "now">,
  options: { lenient?: boolean } = {},
): () => Promise<WorkspaceOccupant[]> {
  if (options.lenient === true) {
    const locations = workspaceLocations(input);
    return async () =>
      (await locations()).flatMap((location): WorkspaceOccupant[] => {
        const ref = location.ref;
        if (ref.kind !== "run" && ref.kind !== "session") return [];
        const user =
          ref.kind === "run"
            ? { kind: "run" as const, runId: ref.runId }
            : { kind: "session" as const, wid: ref.wid };
        const over = ref.kind === "run" ? ENDED : SESSION_OVER;
        return [
          {
            user,
            path: realOr(location.path),
            live: location.state === undefined || !over.includes(location.state),
          },
        ];
      });
  }
  return async () => {
    const found: WorkspaceOccupant[] = [];
    for (const summary of await input.host.runSummaries()) {
      const state = summary.state;
      if (state === undefined) throw new Error(`run ${summary.meta.runId} cannot be read`);
      if (state.workdir === undefined) continue;
      found.push({
        user: { kind: "run", runId: summary.meta.runId },
        path: realOr(state.workdir),
        live: !ENDED.includes(state.status),
      });
    }
    if (input.platform === "win32") return found;
    const rows = await pipesAdapter({
      root: input.root,
      environment: input.environment,
      launcher: input.launcher,
    }).list();
    return [...found, ...handSessionOccupants(rows)];
  };
}

/** A working copy as a person's page reads it (RWSP), by its id: `run:<id>`, `session:<wid>`, `ws:<id>` or `main`. */
export interface WebWorkspaces {
  place(id: string): Promise<WorkspacePlace>;
  tree(id: string, dir: string): Promise<TreeData>;
  view(id: string, input: { path: string; sha?: string }): Promise<FileViewData>;
  changes(id: string): Promise<ChangesData>;
  log(id: string, input: { skip: number; limit: number }): Promise<LogPage>;
  show(id: string, sha: string): Promise<CommitDetail>;
  /** The workspaces of the project from the node's records (TASK-WS); the ones taken away are left out. */
  list?(): Promise<WorkspaceItemView[]>;
  /** Takes one away (a person's action); `unknown`, `in_use` or `failed` say why it was not. */
  remove?(
    id: string,
    options: { force?: boolean; deleteBranch?: boolean },
  ): Promise<{ ok: true } | { ok: false; code: "unknown" | "in_use" | "failed"; message: string }>;
}

/** The working copies of the project for a person's page: where they are, their files and history, to read. */
export function webWorkspaces(input: Omit<WorkspacePortsInput, "dataDir" | "now">): WebWorkspaces {
  const adapters = localWorkspaces({
    root: input.root,
    others: workspaceLocations(input),
    environment: input.environment,
    redact: (text) => input.host.historyRedact(text),
  });
  return {
    place: (id) => adapters.place(parseWorkspaceId(id)),
    tree: (id, dir) => adapters.browse.tree(parseWorkspaceId(id), dir),
    view: (id, view) => adapters.browse.view(parseWorkspaceId(id), view),
    changes: (id) => adapters.history.changes(parseWorkspaceId(id)),
    log: (id, page) => adapters.history.log(parseWorkspaceId(id), page),
    show: (id, sha) => adapters.history.show(parseWorkspaceId(id), sha),
    async list() {
      const base = resolveBase(input.environment);
      const project = realOr(input.root);
      const occupants = await workspaceOccupants(input, { lenient: true })();
      return listWorkspaceRecords(base, project)
        .filter((r) => r.status !== "deleted")
        .map((r): WorkspaceItemView => {
          const repo = r.repos[0];
          return {
            id: r.id,
            status: r.status as WorkspaceItemView["status"],
            path: r.path,
            owner: workspaceUserLabel(r.owner),
            ...(r.task === undefined ? {} : { task: r.task }),
            ...(r.template === undefined ? {} : { template: r.template }),
            ...(repo === undefined ? {} : { branch: repo.branch.replace(/^refs\/heads\//, "") }),
            created_at: r.created_at,
            last_activity_at: r.last_activity_at,
            in_use_by: liveUsersAmong(r, occupants).map(workspaceUserLabel),
            ...(r.error_message === undefined ? {} : { error_message: r.error_message }),
          };
        });
    },
    async remove(id, options) {
      const base = resolveBase(input.environment);
      const record = readWorkspaceRecord(base, id);
      // A workspace of another project is not this project's to take away: it is as unknown here.
      if (record === undefined || record.project !== realOr(input.root)) {
        return {
          ok: false,
          code: "unknown",
          message: `there is no workspace ${id} in this project`,
        };
      }
      const occupants = workspaceOccupants(input);
      // Who works there that cannot be told is not "nobody": the removal refuses, unless the person removes it anyway.
      let unreadable: string | undefined;
      const result = await removeWorkspace(base, id, {
        liveUsers: async (r) => {
          try {
            return liveUsersAmong(r, await occupants());
          } catch (error) {
            if (options.force === true) return [];
            unreadable = error instanceof Error ? error.message : String(error);
            throw error;
          }
        },
        ...(options.force === true ? { force: true } : {}),
        ...(options.deleteBranch === true ? { deleteBranch: true } : {}),
      }).catch((error: unknown) => {
        if (unreadable === undefined) throw error;
        return {
          ok: false as const,
          code: "in_use" as const,
          message: `who works in workspace ${id} cannot be told (${unreadable}): end them first, or remove it anyway`,
        };
      });
      return result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message };
    },
  };
}

export function managerWorkspacePorts(
  input: WorkspacePortsInput,
): Pick<
  ManagerHost,
  "workspaceFiles" | "workspaceGit" | "workspaceExec" | "projectCommands" | "recordCommand"
> {
  const adapters = localWorkspaces({
    root: input.root,
    others: workspaceLocations(input),
    environment: input.environment,
    redact: (text) => input.host.historyRedact(text),
  });

  return {
    workspaceFiles: adapters.files,
    workspaceGit: adapters.git,
    workspaceExec: adapters.exec,
    projectCommands: () => committedCommands({ root: input.root, storeRoot: input.dataDir }),
    async recordCommand(record: ManagerCommandRecord) {
      // Redacted before it is cut: a command line can carry a token, and the audit is outside the history's redaction.
      const what =
        record.kind === "named"
          ? `command ${input.host.historyRedact(record.name ?? "?")}`
          : `exec "${input.host.historyRedact(record.command).slice(0, 200)}"`;
      // The audit line is written first and whatever the journal says: it is the record of every command.
      await appendAuditLine(
        resolveBase(input.environment),
        `manager ran ${what} in ${record.workspace} of ${input.root}: exit ${record.exit}${record.timedOut ? " (timed out)" : ""}`,
        (input.now ?? Date.now)(),
      );
      if (!record.workspace.startsWith("run:")) return { journaled: false };
      const run = await input.host.open(record.workspace.slice(4));
      if (run === undefined) return { journaled: false };
      const written = await run.noteManagerCommand({
        kind: record.kind,
        ...(record.name === undefined ? {} : { name: record.name }),
        command: record.command,
        exit: record.exit,
        timedOut: record.timedOut,
        durationMs: record.durationMs,
      });
      return { journaled: written.written };
    },
  };
}
