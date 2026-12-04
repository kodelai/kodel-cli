/** The limits of a start by hand in a test: the project's cap and open runs, an executor with room to spare. */
import type { ServeStartRule } from "@kodel-ai/pipeline-core/serve";
import type { ManualServe } from "../src/manual-start";

export const limited = (
  workers: number,
  runs: number,
  start: ServeStartRule[] = [],
): ManualServe => ({
  start,
  limits: {
    project: { max: workers, max_runs: runs, max_parallel: 8 },
    sessions: 0,
    executor: { max_agents: 64, others: 0 },
  },
});
