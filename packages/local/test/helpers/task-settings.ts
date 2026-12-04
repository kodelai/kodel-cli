/**
 * The person's task settings of a test project, written where every reader finds them (`projectHome` under the
 * state base the test runs with). Tests that read the task files in `<root>/.kodel/tasks` keep them in the project.
 */
import { projectHome, writeProjectSettings } from "../../src";

export async function writeTaskSettings(
  root: string,
  tasks: {
    store?: "home" | "project";
    adapter?: string;
    adapters?: Record<string, Record<string, unknown>>;
  } = {},
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  await writeProjectSettings(await projectHome(root, env), {
    version: 1,
    tasks: {
      store: tasks.store ?? "project",
      adapter: tasks.adapter ?? "local",
      adapters: tasks.adapters ?? {},
    },
  });
}

/** The settings most tests used to write in the config: kept in the project, keys `KDL-…`. */
export const writeKdlTasks = (root: string, env?: Record<string, string | undefined>) =>
  writeTaskSettings(root, { adapters: { local: { prefix: "KDL" } } }, env);
