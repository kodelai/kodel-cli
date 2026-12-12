/**
 * What the web UI's Start, Stop agent and Restart agent buttons act through: the same functions the terminal's `s`
 * and the manager's tools call (`manual-start.ts`, `manual-stop.ts`; `manual-restart.ts` is the page's own), with a
 * person's `by` and `web` as `via`. They need no key of `decisions.agent`: those keys are for an agent, and a person
 * at the page is not one.
 */
import type { Caller } from "@kodel-ai/pipeline-core";
import { type ActingPorts, readManualTask } from "../manager-ports";
import { type ManualRestartHost, restartRunAgent } from "../manual-restart";
import { checkManualStart, type ManualStartDeps, startManual } from "../manual-start";
import { stopRunAgent } from "../manual-stop";
import type { WebApi, WebVia } from "./handler";

export function webActing(input: {
  acting: ActingPorts;
  /** The host as a restart reads it (`LocalPipelineHost`); absent: no restart is offered. */
  restartHost?: ManualRestartHost;
  platform: string;
  now?: () => number;
}): Pick<WebApi, "startTask" | "stopAgent" | "restartAgent"> {
  // Agents and the start lock do not exist on Windows yet: no button is offered.
  if (input.platform === "win32") return {};
  const { acting } = input;
  const caller: Caller = { name: "kodel-web", version: acting.version };
  const { tasks } = acting;
  const restartHost = input.restartHost;

  const depsOf = async (): Promise<ManualStartDeps> => {
    const worktreesDir = await acting.worktreesDir?.();
    return {
      host: acting.host,
      launcher: await acting.launcher(),
      readTask: (key) =>
        tasks === undefined
          ? Promise.resolve({ status: "failed", message: "tasks are off in this project" })
          : readManualTask(tasks, key),
      serve: acting.serve,
      caller,
      dialog: await acting.dialog(),
      root: acting.root,
      ...(worktreesDir === undefined ? {} : { worktreesDir }),
      ...(input.now === undefined ? {} : { now: input.now }),
    };
  };

  return {
    ...(tasks === undefined
      ? {}
      : {
          startTask: {
            check: async (key, via = "web") => checkManualStart(await depsOf(), { key, via }),
            start: async ({ key, pipeline, engine, force, via = "web" }) =>
              startManual(await depsOf(), {
                key,
                ...(pipeline === undefined ? {} : { pipeline }),
                ...(engine === undefined ? {} : { engine }),
                by: "person",
                via,
                force,
              }),
          },
        }),
    stopAgent: async (runId, via = "web") =>
      stopRunAgent(
        { host: acting.host, launcher: await acting.launcher() },
        { runId, by: "person", via },
      ),
    ...(restartHost === undefined
      ? {}
      : {
          restartAgent: async (runId: string, via: WebVia = "web") => {
            const worktreesDir = await acting.worktreesDir?.();
            return restartRunAgent(
              {
                host: restartHost,
                launcher: await acting.launcher(),
                dialog: await acting.dialog(),
                root: acting.root,
                ...(worktreesDir === undefined ? {} : { worktreesDir }),
              },
              { runId, via },
            );
          },
        }),
  };
}
