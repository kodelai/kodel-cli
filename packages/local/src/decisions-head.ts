/**
 * What a project lets an agent decide, as committed (decision D-11 of stage 4). A worker's shell can write
 * `.kodel/config.yaml`, so the manager of the node takes `decisions.agent` from `HEAD` of the checkout, never from the
 * working copy. A project whose config is not in git, or cannot be read, lets the manager do nothing.
 */
import { join } from "node:path";
import {
  COMMAND_NAME_PATTERN,
  type CommittedCommands,
  type ManagerRights,
  NO_MANAGER_RIGHTS,
} from "@kodel-ai/pipeline-core";
import { parse } from "yaml";
import { CONFIG_FILE, commandsSchema } from "./config";
import { gitHeadConfigReader, type HeadConfigReader } from "./engines-head";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface CommittedRights {
  rights: ManagerRights;
  /** Why the rights are none, when they are none for a reason other than the keys being off. */
  note?: string;
}

/** The keys of `decisions.agent` of a config text; `undefined` when the text cannot be read. */
export function agentKeysOfText(text: string): ManagerRights | undefined {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    return undefined;
  }
  if (raw === null || raw === undefined) return { ...NO_MANAGER_RIGHTS };
  if (!isRecord(raw)) return undefined;
  const decisions = raw.decisions;
  const agent = isRecord(decisions) ? decisions.agent : undefined;
  const on = (key: string): boolean => isRecord(agent) && agent[key] === true;
  return {
    gate: on("gate"),
    pipelineChange: on("pipeline_change"),
    cancelRun: on("cancel_run"),
    startTask: on("start_task"),
    stopAgent: on("stop_agent"),
    exec: on("exec"),
    answerQuestion: on("answer_question"),
  };
}

export async function committedAgentRights(input: {
  root: string;
  storeRoot: string;
  read?: HeadConfigReader;
}): Promise<CommittedRights> {
  const read = input.read ?? gitHeadConfigReader();
  let head: Awaited<ReturnType<HeadConfigReader>>;
  try {
    head = await read(input.root, join(input.storeRoot, CONFIG_FILE));
  } catch (error) {
    head = { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
  if (head.kind === "failed") {
    return {
      rights: { ...NO_MANAGER_RIGHTS },
      note: `the committed config cannot be read: ${head.reason}`,
    };
  }
  if (head.kind === "untracked" || head.kind === "not_committed") {
    return {
      rights: { ...NO_MANAGER_RIGHTS },
      note: "the project config is not committed in git: the manager of the node has no rights here",
    };
  }
  const keys = agentKeysOfText(head.text);
  if (keys === undefined) {
    return { rights: { ...NO_MANAGER_RIGHTS }, note: "the committed config cannot be read" };
  }
  return { rights: keys };
}

/**
 * The named commands of a config text (`commands`, TASK-WSPC); `undefined` when the text cannot be read or the block
 * is not valid. A name that is not a command's is dropped with the block: the block is the person's, whole or not at all.
 */
export function commandsOfText(text: string): Record<string, string> | undefined {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    return undefined;
  }
  if (raw === null || raw === undefined) return {};
  if (!isRecord(raw)) return undefined;
  if (raw.commands === undefined) return {};
  const parsed = commandsSchema.safeParse(raw.commands);
  if (!parsed.success) return undefined;
  const out: Record<string, string> = {};
  for (const [name, line] of Object.entries(parsed.data)) {
    if (COMMAND_NAME_PATTERN.test(name)) out[name] = line;
  }
  return out;
}

/**
 * The project's named commands as committed (`HEAD` of the checkout), read at each call like the rights: a command
 * written only in the working copy, where an agent's shell could have put it, is not one.
 */
export async function committedCommands(input: {
  root: string;
  storeRoot: string;
  read?: HeadConfigReader;
}): Promise<CommittedCommands> {
  const read = input.read ?? gitHeadConfigReader();
  let head: Awaited<ReturnType<HeadConfigReader>>;
  try {
    head = await read(input.root, join(input.storeRoot, CONFIG_FILE));
  } catch (error) {
    head = { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
  if (head.kind === "failed") {
    return { commands: {}, note: `the committed config cannot be read: ${head.reason}` };
  }
  if (head.kind === "untracked" || head.kind === "not_committed") {
    return {
      commands: {},
      note: "the project config is not committed in git: a manager runs only the commands of the committed config",
    };
  }
  const commands = commandsOfText(head.text);
  if (commands === undefined) {
    return { commands: {}, note: "the `commands` block of the committed config cannot be read" };
  }
  return { commands };
}
