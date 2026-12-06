/**
 * The person's task settings of a test project, written where every reader finds them (`projectHome` under the
 * state base the test runs with). Tests that read the task files in `<root>/.kodel/tasks` keep them in the project.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutKey, projectHome, resolveBase, writeProjectSettings } from "@kodel-ai/local";
import {
  PROJECT_SETTINGS_VERSION,
  parseProjectSettings,
  projectSettingsText,
} from "@kodel-ai/pipeline-core/node";

export async function writeTaskSettings(
  root: string,
  tasks: {
    store?: "home" | "project";
    sources?: { kind: string; name?: string; prefix?: string; options?: Record<string, unknown> }[];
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

/**
 * The same, without waiting, for a setup that is synchronous: for a checkout that keeps its history in the project
 * (no `storage: home`) and is not a linked worktree, whose settings are under `checkouts/<key of its real path>`.
 */
export function writeKdlTasksSync(
  root: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const folder = join(resolveBase(env), "checkouts", checkoutKey(realpathSync(root)));
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "settings.yaml"),
    projectSettingsText(
      parseProjectSettings({
        version: PROJECT_SETTINGS_VERSION,
        tasks: { store: "project", sources: [{ kind: "local", prefix: "KDL" }] },
      }),
    ),
  );
}
