/**
 * What an MCP client of the node's manager may do, in the person's words (the window's "MCP access"): every tool of
 * the node's manager belongs to one group, and a token allows groups, or everything. A group is what the person
 * switches; the tools are what a group turns on. A tool of a new kodel lands in a group by its own descriptor, so a
 * token that allows that group (or everything) gets it without a word, and one that does not never sees it.
 *
 * The manager's own tools carry their group in their descriptor (`ManagerToolDescriptor.right`, required); the tools
 * that are built elsewhere (history, pipelines, decisions, tasks, the node's own) are named here. A tool that has no
 * group is not served over HTTP at all: a test walks every tool the node's server registers and fails on one.
 */

/** The groups, in the order the window shows them. */
export const MCP_RIGHTS = [
  "see",
  "code",
  "tasks",
  "propose",
  "gates",
  "start",
  "stop",
  "commands",
  "cancel",
  "exec",
  "force",
] as const;

export type McpRight = (typeof MCP_RIGHTS)[number];

/** The group of a connector's tools: one per connector granted to the node's manager. */
export const connectorRight = (connector: string): string => `connector:${connector}`;

export interface McpRightInfo {
  id: McpRight;
  label: string;
  description: string;
  /** Every token has it; the window shows it on and locked. */
  always?: true;
  /** Under "More" in the window: rarely given. */
  more?: true;
  /** What the person must read before turning it on. */
  warning?: string;
}

export const MCP_RIGHT_INFO: readonly McpRightInfo[] = [
  {
    id: "see",
    label: "See runs and tasks",
    description:
      "What waits for you, runs and their history, agents and sessions with their logs, tasks, pipelines.",
    always: true,
  },
  {
    id: "code",
    label: "Read the code",
    description: "Files and git history of the working copies.",
  },
  {
    id: "tasks",
    label: "Create and change tasks",
    description: "Create, change and publish tasks.",
  },
  {
    id: "propose",
    label: "Propose pipelines and plugins",
    description: "They wait for you to accept them.",
  },
  {
    id: "gates",
    label: "Decide gates",
    description: "Approve or send back a step, accept a change of a run's pipeline.",
  },
  {
    id: "start",
    label: "Start work",
    description: "Start a task's run, open a session, write to it.",
  },
  { id: "stop", label: "Stop work", description: "Stop a run's agent or a session." },
  {
    id: "commands",
    label: "Run the project's commands",
    description: "The commands named in the project's settings.",
  },
  {
    id: "cancel",
    label: "Cancel runs",
    description: "A canceled run does not come back.",
    more: true,
  },
  {
    id: "exec",
    label: "Run any command",
    description: "Any command line in a working copy.",
    more: true,
    warning: "Whoever has this token can run code on this node.",
  },
  {
    id: "force",
    label: "Start past the limits",
    description: "Start when the queue is full or the task's links are not done.",
    more: true,
  },
];

/**
 * The group of each tool of the node's manager that is not one of the manager's own descriptors. `force` is no tool:
 * it is the `force` argument of the tools that start work.
 */
export const MCP_TOOL_RIGHTS: Readonly<Record<string, McpRight>> = {
  manager_projects: "see",
  history_runs: "see",
  history_run_details: "see",
  history_agent_log: "see",
  history_stats: "see",
  pipeline_list: "see",
  pipeline_resolve: "see",
  pipeline_docs: "see",
  pipeline_attachment_read: "see",
  pipeline_attachment_list: "see",
  task_schema: "see",
  task_list: "see",
  task_get: "see",
  task_create: "tasks",
  task_update: "tasks",
  task_publish: "tasks",
  pipeline_propose_change: "propose",
  manager_propose_plugin: "propose",
  pipeline_decide_gate: "gates",
  pipeline_accept_change: "gates",
  pipeline_answer_question: "gates",
  manager_cancel_run: "cancel",
};

/** The tools of the node's manager that are never served over HTTP: a card needs the window's feed to be shown in. */
export const LOCAL_ONLY_TOOLS: readonly string[] = [
  "show_gate",
  "show_run",
  "show_task",
  "show_tasks",
  "show_inbox",
  "show_plugin_proposal",
  "debug_sleep",
];

/** What a token may do: everything (and what a new kodel adds), or the groups the person chose. */
export type TokenRights = "all" | readonly string[];

/** Whether a token's rights allow a group; `see` always. */
export function rightAllowed(rights: TokenRights, right: string): boolean {
  if (right === "see") return true;
  return rights === "all" || rights.includes(right);
}

/** Whether a string names a group a token may hold: one of the groups, or a connector's. */
export function isRightName(value: string): boolean {
  return (
    (MCP_RIGHTS as readonly string[]).includes(value) ||
    /^connector:[a-z0-9][a-z0-9._-]{0,63}$/.test(value)
  );
}
