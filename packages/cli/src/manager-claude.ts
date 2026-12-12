/**
 * The manager session of the node over claude (TASK-JEGN stage 4): the argv, the MCP config and the check that
 * reads the argv back. A manager has no run, no worktree and no built-in tool: its only tools are those of the
 * node's manager server (`kodel mcp --role manager --node --session-required`), and every tool it can call is
 * named in the allow list (`mcp__kodel__<tool>`). The program that runs it is the same `claude` of the worker.
 */
import { type Effort, MANAGER_NODE_RULES } from "@kodel-ai/pipeline-core";
import type { ProfileWorkerArgv } from "./agent-profiles";
import { sdkWorkerArgv, WORKER_DENIED, workerArgvProblem } from "./claude-worker";

/** The built-in tools of claude, denied as a second layer beside `--tools ""`. */
export const MANAGER_DENIED_BUILTINS = [
  "Bash",
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
  "Agent",
  "Task",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
  "TodoWrite",
] as const;

export interface ManagerMcpInput {
  /** This process: `process.execPath` and `process.argv[1]`, so the manager's server is this very build. */
  exec: string;
  args: readonly string[];
  /** `KODEL_STATE_DIR` of the node, and the non-secret variables the agents it starts need (PATH, proxies). */
  env: Record<string, string>;
}

/** The `--mcp-config` JSON: one server, this binary, the node's manager role, no root and no token. */
export function claudeManagerMcpConfig(input: ManagerMcpInput): string {
  return JSON.stringify({
    mcpServers: {
      kodel: {
        command: input.exec,
        args: [...input.args, "mcp", "--role", "manager", "--node", "--session-required"],
        ...(Object.keys(input.env).length === 0 ? {} : { env: input.env }),
      },
    },
  });
}

/** `mcp__kodel__<tool>` for each tool the node's manager server serves; no plain tool. */
export const managerAllowlist = (served: readonly string[]): string[] =>
  served.map((name) => `mcp__kodel__${name}`);

export const managerDenylist = (): string[] => [...WORKER_DENIED, ...MANAGER_DENIED_BUILTINS];

export interface ManagerArgvInput {
  mcpConfig: string;
  served: readonly string[];
  /** A new conversation with this id, or one to continue. */
  sessionId?: string;
  resume?: string;
  model?: string;
  effort?: Effort;
}

/** The argv of a manager over claude: the sdk worker's argv with no built-in tool at all. */
export function claudeManagerArgv(input: ManagerArgvInput): string[] {
  const base: Omit<ProfileWorkerArgv, "mechanism" | "command"> = {
    prompt: "",
    mcpConfig: input.mcpConfig,
    allowed: managerAllowlist(input.served),
    denied: managerDenylist(),
    permissions: "dontAsk",
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.resume === undefined ? {} : { resume: input.resume }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
  };
  const argv = sdkWorkerArgv(base);
  // `--tools ""` takes every built-in tool away; the deny list stays as the second layer.
  const at = argv.indexOf("--mcp-config");
  return [...argv.slice(0, at), "--tools", "", ...argv.slice(at)];
}

/**
 * Reads a manager argv back before the start: why it must not be started, or nothing. It is the worker's check
 * with one more fixed pair, `--tools ""`, which must be there and be empty; the permission mode is `dontAsk`.
 */
export function claudeManagerArgvProblem(
  argv: readonly string[],
  expected: { program: string; served: readonly string[] },
): string | undefined {
  const at = argv.indexOf("--tools");
  if (at < 0 || argv[at + 1] !== "") return '--tools "" is missing: a manager has no built-in tool';
  const rest = [...argv.slice(0, at), ...argv.slice(at + 2)];
  const problem = workerArgvProblem(rest, { mechanism: "sdk", program: expected.program });
  if (problem !== undefined) return problem;
  const mode = rest.indexOf("--permission-mode");
  if (rest[mode + 1] !== "dontAsk") return "a manager runs with --permission-mode dontAsk";
  const allowed = rest[rest.indexOf("--allowedTools") + 1] ?? "";
  const names = allowed.split(",").filter((name) => name !== "");
  const bad = names.find((name) => !expected.served.some((tool) => name === `mcp__kodel__${tool}`));
  if (bad !== undefined) return `${bad} is not a tool of the node's manager server`;
  return undefined;
}

/** The text every manager session starts with: the rules, then the recap (when there is one), then the person's words. */
export function managerPrompt(input: { text: string; recap?: string }): string {
  return [MANAGER_NODE_RULES, ...(input.recap === undefined ? [] : [input.recap]), input.text].join(
    "\n\n",
  );
}
