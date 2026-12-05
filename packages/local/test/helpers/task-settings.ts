/**
 * The person's task settings of a test project, written where every reader finds them (`projectHome` under the
 * state base the test runs with). Tests that read the task files in `<root>/.kodel/tasks` keep them in the project.
 */
import { PROJECT_SETTINGS_VERSION, parseProjectSettings } from "@kodel-ai/pipeline-core/node";
import { projectHome, writeProjectSettings } from "../../src";

export async function writeTaskSettings(
  root: string,
  tasks: {
    store?: "home" | "project";
    sources?: {
      kind: string;
      name?: string;
      prefix?: string;
      options?: Record<string, unknown>;
      create?: "off" | "person" | "agent";
      transition?: "off" | "person" | "agent";
      from?: string;
      pass_env?: string[];
    }[];
    default_create?: string;
  } = {},
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  await writeProjectSettings(
    await projectHome(root, env),
    parseProjectSettings({
      version: PROJECT_SETTINGS_VERSION,
      tasks: {
        store: tasks.store ?? "project",
        ...(tasks.sources === undefined ? {} : { sources: tasks.sources }),
        ...(tasks.default_create === undefined ? {} : { default_create: tasks.default_create }),
      },
    }),
  );
}

/** The settings most tests used to write in the config: kept in the project, keys `KDL-…`. */
export const writeKdlTasks = (root: string, env?: Record<string, string | undefined>) =>
  writeTaskSettings(root, { sources: [{ kind: "local", prefix: "KDL" }] }, env);
