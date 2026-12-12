/**
 * The commands that are a person's (Principle 6): each refuses under `KODEL_ENGINE`, inside a kodel agent
 * session and without a terminal (`requireHuman` in `cli.ts`). One list, so that what the CLI guards, what
 * a worker's deny list refuses and what AGENTS.md tells an agent not to run are checked against each other
 * by the tests. `tui` asks for a person in the same way, but it is a screen, not a decision: a worker is
 * not refused the word, and it cannot be opened without a terminal.
 */
import { AGENT_HUMAN_COMMANDS } from "./agent-commands";
import { CONNECTOR_HUMAN_COMMANDS } from "./connector-commands";
import { PLUGIN_HUMAN_COMMANDS } from "./plugin-commands";

export const HUMAN_ONLY_COMMANDS: readonly string[] = [
  "gate",
  "answer",
  "resume",
  "migrate",
  "ack",
  "seal",
  "run stop",
  "run cancel",
  "run link",
  "pipeline changes apply",
  "pipeline changes discard",
  "pipeline changes restore",
  "pipeline proposals apply",
  "pipeline proposals discard",
  "task approve",
  "task publish",
  "web pair",
  "web revoke",
  "web token add",
  "web token revoke",
  "daemon stop",
  "project add",
  "project rm",
  "project pause",
  "project resume",
  "workspace rm",
  "workspace add-repo",
  "port link",
  "port close",
  "port share",
  "port unshare",
  "project repo add",
  "project repo rm",
  ...PLUGIN_HUMAN_COMMANDS,
  ...CONNECTOR_HUMAN_COMMANDS,
  ...AGENT_HUMAN_COMMANDS,
];

/** What a person's command says when it is run inside an agent's session. */
export const INSIDE_SESSION_REFUSAL =
  "this command is for a person; it will not run inside a kodel agent session";
