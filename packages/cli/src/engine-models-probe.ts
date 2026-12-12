/**
 * Asks an engine which models it offers without a turn: the program is started the way a manager's is, told only the
 * first request of its protocol (claude: `initialize`), and ended as soon as it answers. No message is sent, so no token
 * is spent; the list feeds the window's choice of a model before any conversation ran (`GET /v1/managers/engines`).
 */
import { spawn } from "node:child_process";
import type { ModelChoice } from "@kodel-ai/pipeline-core";
import { claudeControlRequest } from "./claude-sdk";
import { parseClaudeLine } from "./claude-stream";

/** How long the program may take to answer before it is let go. */
export const MODELS_PROBE_MS = 20_000;
/** The most of its output read: the answer comes first, and a program that talks on is not followed. */
const READ_LIMIT = 1024 * 1024;

export interface ModelsProbeInput {
  argv: readonly string[];
  env: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
}

/** claude's models from its answer to `initialize`; nothing when it did not answer in time or named none. */
export function probeClaudeModels(input: ModelsProbeInput): Promise<ModelChoice[] | undefined> {
  const [program, ...args] = input.argv;
  if (program === undefined) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let done = false;
    const child = spawn(program, args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const finish = (models: ModelChoice[] | undefined): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin?.end();
      child.kill("SIGTERM");
      resolve(models !== undefined && models.length > 0 ? models : undefined);
    };
    const timer = setTimeout(() => finish(undefined), input.timeoutMs ?? MODELS_PROBE_MS);
    child.once("error", () => finish(undefined));
    child.once("close", () => finish(undefined));
    child.stdin?.on("error", () => {});
    const id = "kodel-models";
    let buffered = "";
    let read = 0;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      read += chunk.length;
      if (read > READ_LIMIT) return finish(undefined);
      buffered += chunk;
      let at = buffered.indexOf("\n");
      while (at >= 0) {
        const line = buffered.slice(0, at).trim();
        buffered = buffered.slice(at + 1);
        if (line !== "") {
          const { item } = parseClaudeLine(line);
          if (item.kind === "response" && item.requestId === id) return finish(item.models);
        }
        at = buffered.indexOf("\n");
      }
    });
    child.stdin?.write(`${JSON.stringify(claudeControlRequest(id, "initialize"))}\n`);
  });
}
