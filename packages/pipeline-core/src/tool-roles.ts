/**
 * Which tools a server serves (decision 5M9D): by the role it was started with, then by the person's
 * `mcp.roles` block, then by `--read-only`. Pure, and without the MCP SDK: a host hands in what it can
 * serve and registers exactly the names it gets back. The roles are allow-lists, so a tool that is in
 * no role is served by no role; the lists below are the place a new tool is reviewed.
 */

export const SERVER_ROLES = ["worker", "manager"] as const;
export type ServerRole = (typeof SERVER_ROLES)[number];

/** What a record says of the server behind it: a role, or `all` for a server started with none. */
export type ExecutorRole = ServerRole | "all";

export function isExecutorRole(value: unknown): value is ExecutorRole {
  return value === "worker" || value === "manager" || value === "all";
}

/** The tools a run cannot be worked without: the worker always has them. */
export const RUN_CORE: readonly string[] = [
  "pipeline_start",
  "pipeline_next_step",
  "pipeline_take_step",
  "pipeline_complete_step",
];

/**
 * The tools that decide for a person; served only under `decisions.agent`, and never to the worker.
 * `manager_cancel_run` (NE3N) is served only on a manager's server, never on one with no role.
 */
export const DECISION_TOOLS: readonly string[] = [
  "pipeline_decide_gate",
  "pipeline_accept_change",
  "pipeline_answer_question",
  "manager_cancel_run",
];

/**
 * The manager's tools that act for the person (start a task, stop a run's agent, and open, write to and stop a
 * session of the Worker mode): served only under the key of `decisions.agent` named here, never to the worker, and
 * read again at every call. A session is started and written to under `start_task`, stopped under `stop_agent`.
 */
export type AgentActionKey = "start_task" | "stop_agent" | "exec";

export const AGENT_ACTION_KEYS: Readonly<Record<string, AgentActionKey>> = {
  manager_start_task: "start_task",
  manager_stop_agent: "stop_agent",
  manager_session_start: "start_task",
  manager_session_send: "start_task",
  manager_session_stop: "stop_agent",
  // TASK-WSPC: any command line in a working copy. Read as committed, at every call.
  manager_exec: "exec",
};

export const AGENT_ACTION_TOOLS: readonly string[] = Object.keys(AGENT_ACTION_KEYS);

/**
 * Whether a tool may be served given the keys that are on: every tool that is not an acting tool,
 * and an acting tool only under its own key.
 */
export function servedUnderKeys(
  name: string,
  keys: { startTask?: boolean; stopAgent?: boolean; exec?: boolean } | undefined,
): boolean {
  const key = AGENT_ACTION_KEYS[name];
  if (key === undefined) return true;
  return (
    (key === "start_task"
      ? keys?.startTask
      : key === "stop_agent"
        ? keys?.stopAgent
        : keys?.exec) === true
  );
}

/** The tools a worker is never given: they decide or act for the person. */
const NEVER_WORKER: readonly string[] = [...DECISION_TOOLS, ...AGENT_ACTION_TOOLS];

/** The task tools (`mcp/task-tools.ts`); a test keeps the list equal to the registry for every adapter profile. */
export const TASK_TOOL_NAMES: readonly string[] = [
  "task_schema",
  "task_create",
  "task_list",
  "task_get",
  "task_update",
  "task_publish",
];

/**
 * The manager's tools of the working copies (TASK-WSPC): reads of files and git, and the project's named commands.
 * `manager_exec` is an acting tool (`AGENT_ACTION_KEYS`), not one of these.
 */
export const WORKSPACE_TOOL_NAMES: readonly string[] = [
  "manager_workspaces",
  "manager_files",
  "manager_file_read",
  "manager_file_search",
  "manager_git_log",
  "manager_git_diff",
  "manager_git_show",
  "manager_run_command",
];

/** The manager's read tools (`mcp/manager-tools.ts`). */
export const MANAGER_TOOL_NAMES: readonly string[] = [
  "manager_inbox",
  "manager_run_report",
  "manager_gate_changes",
  "manager_serve_status",
  "manager_agents",
  "manager_agent_log",
  "manager_watch",
  "manager_sessions",
  "manager_session_log",
  ...WORKSPACE_TOOL_NAMES,
];

/**
 * The attachment tools (`mcp/tools.ts`, T-45), served only by a host that keeps attachments. Writing is
 * part of working a step; the manager reads what the person is shown at a gate and writes nothing.
 */
export const ATTACHMENT_TOOL_NAMES: readonly string[] = [
  "pipeline_attachment_write",
  "pipeline_attachment_read",
  "pipeline_attachment_list",
];

/**
 * The agent's tools of the checks of its run on the code host (`mcp/tools.ts`), served only by a host whose runs
 * reach one; a worker's, as part of working a step.
 */
export const CODE_TOOL_NAMES: readonly string[] = [
  "pipeline_ci_logs",
  "pipeline_ci_rerun",
  // The repositories of the run's workspace (TASK-WS): a host whose runs reach a code host works them in its workspaces.
  "workspace_add_repo",
  "workspace_open_port",
  "workspace_list_ports",
  "workspace_close_port",
];

const HISTORY: readonly string[] = [
  "history_runs",
  "history_run_details",
  "history_agent_log",
  "history_stats",
];

export const ROLE_TOOLS: Readonly<Record<ServerRole, readonly string[]>> = {
  worker: [
    ...RUN_CORE,
    "pipeline_report_result",
    "pipeline_list",
    "pipeline_resolve",
    "pipeline_plan",
    "pipeline_docs",
    "pipeline_feedback",
    "pipeline_ask",
    "pipeline_propose_change",
    "pipeline_propose_plugin",
    ...ATTACHMENT_TOOL_NAMES,
    ...CODE_TOOL_NAMES,
    "task_get",
    "task_list",
    "task_schema",
    "task_create",
    "task_link_run",
  ],
  manager: [
    ...HISTORY,
    ...TASK_TOOL_NAMES,
    "pipeline_list",
    "pipeline_resolve",
    "pipeline_docs",
    "pipeline_propose_change",
    "pipeline_attachment_read",
    "pipeline_attachment_list",
    ...DECISION_TOOLS,
    ...AGENT_ACTION_TOOLS,
    ...MANAGER_TOOL_NAMES,
  ],
};

/** Every tool name a server of this engine can register. */
export const KNOWN_TOOL_NAMES: readonly string[] = [
  ...new Set([...ROLE_TOOLS.worker, ...ROLE_TOOLS.manager]),
];

export interface RoleOverride {
  add?: readonly string[];
  remove?: readonly string[];
}

/** The `mcp.roles` block of the project config. */
export type RoleOverrides = Partial<Record<ServerRole, RoleOverride>>;

/**
 * What is wrong with an `mcp.roles` block, naming the tool, or nothing. A name no role knows is a typo
 * and must not pass in silence; the worker is never given a decision tool and never loses the tools a
 * run is worked with.
 */
export function roleOverridesProblem(
  overrides: RoleOverrides,
  roles: Readonly<Record<ServerRole, readonly string[]>> = ROLE_TOOLS,
): string | undefined {
  const known = new Set([...roles.worker, ...roles.manager]);
  for (const role of SERVER_ROLES) {
    const add = overrides[role]?.add ?? [];
    const remove = overrides[role]?.remove ?? [];
    for (const name of [...add, ...remove]) {
      if (!known.has(name)) return `mcp.roles.${role} names "${name}", which is not a tool`;
    }
    for (const name of add) {
      if (remove.includes(name)) {
        return `mcp.roles.${role} has "${name}" in both add and remove`;
      }
    }
    if (role === "worker") {
      const decides = add.find((name) => NEVER_WORKER.includes(name));
      if (decides !== undefined) {
        return `mcp.roles.worker.add names "${decides}": the worker is never given a tool that decides for the person`;
      }
      const core = remove.find((name) => RUN_CORE.includes(name));
      if (core !== undefined) {
        return `mcp.roles.worker.remove names "${core}": a run cannot be worked without it`;
      }
    }
  }
  return undefined;
}

/** A name of the config that did nothing on this server, and why. */
export interface Unapplied {
  name: string;
  why: string;
}

export type ResolvedToolSet =
  | { names: string[]; unapplied: Unapplied[]; refused?: undefined }
  | { refused: string };

const afterOverride = (base: readonly string[], override: RoleOverride | undefined): string[] => {
  const remove = new Set(override?.remove ?? []);
  return [...new Set([...base, ...(override?.add ?? [])])].filter((name) => !remove.has(name));
};

/**
 * The final set, in this order: the role (no role is the union of the roles), the config's overrides,
 * then `--read-only`, which is last so that an `add` cannot bring a write back. `available` is what the
 * host can serve at all (no task tool with tasks off, no decision tool without `decisions.agent`) with
 * each tool's read-only mark; a name outside it is never in the answer.
 */
export function resolveToolSet(input: {
  role?: ServerRole;
  overrides?: RoleOverrides;
  readOnly?: boolean;
  available: readonly { name: string; readOnly: boolean }[];
  roles?: Readonly<Record<ServerRole, readonly string[]>>;
}): ResolvedToolSet {
  const roles = input.roles ?? ROLE_TOOLS;
  const overrides = input.overrides ?? {};
  const problem = roleOverridesProblem(overrides, roles);
  if (problem !== undefined) return { refused: problem };
  if (input.role === "worker" && input.readOnly === true) {
    return {
      refused: "--role worker cannot be --read-only: a run is worked with tools that write",
    };
  }
  const unapplied: Unapplied[] = [];
  const worker = afterOverride(roles.worker, overrides.worker).filter(
    // Whatever the table handed in says, the worker decides nothing for the person.
    (name) => !NEVER_WORKER.includes(name),
  );
  const manager = afterOverride(roles.manager, overrides.manager);
  let wanted: string[];
  if (input.role === "worker") wanted = worker;
  else if (input.role === "manager") wanted = manager;
  else {
    wanted = [...new Set([...worker, ...manager])];
    for (const role of SERVER_ROLES) {
      for (const name of overrides[role]?.remove ?? []) {
        if (wanted.includes(name)) {
          unapplied.push({
            name,
            why: `removed from the ${role} only: a server with no role serves both roles, and the other one still has it`,
          });
        }
      }
    }
  }
  const available = new Map(input.available.map((tool) => [tool.name, tool.readOnly]));
  const added = new Set(
    (input.role === undefined ? SERVER_ROLES : [input.role]).flatMap(
      (role) => overrides[role]?.add ?? [],
    ),
  );
  const names: string[] = [];
  for (const name of wanted) {
    const readOnly = available.get(name);
    if (readOnly === undefined) {
      if (added.has(name)) {
        unapplied.push({
          name,
          why: DECISION_TOOLS.includes(name)
            ? "added by mcp.roles, but this server serves a decision tool only under decisions.agent"
            : AGENT_ACTION_TOOLS.includes(name)
              ? `added by mcp.roles, but this server serves ${name} only under decisions.agent.${AGENT_ACTION_KEYS[name]}`
              : ATTACHMENT_TOOL_NAMES.includes(name)
                ? "added by mcp.roles, but this server keeps no attachments"
                : CODE_TOOL_NAMES.includes(name)
                  ? "added by mcp.roles, but this server reaches no code host"
                  : "added by mcp.roles, but this server cannot serve it (a task tool needs tasks on)",
        });
      }
      continue;
    }
    if (input.readOnly === true && !readOnly) {
      if (added.has(name)) {
        unapplied.push({
          name,
          why: "added by mcp.roles, but it writes and the server is --read-only",
        });
      }
      continue;
    }
    names.push(name);
  }
  return { names, unapplied };
}
