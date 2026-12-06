/** TASK-PC62: a tracker plugin as a source of tasks.sources, beside the local tracker. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PROJECT_SETTINGS_VERSION, parseProjectSettings } from "@kodel-ai/pipeline-core/node";
import { openTaskService, PluginStore, projectHome, readProjectSettings } from "../src";
import { writeMemoryTracker } from "./helpers/plugins";
import { writeTaskSettings } from "./helpers/task-settings";

let state: string;
let root: string;
let env: Record<string, string | undefined>;
let pluginDir: string;

beforeAll(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-psrc-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-psrc-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  env = { ...process.env, KODEL_STATE_DIR: state };
  pluginDir = await writeMemoryTracker(join(state, "plugins", "local", "mem-tracker"));
});
afterAll(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const sources = () => [
  { kind: "local", prefix: "KDL" },
  {
    kind: "plugin:mem-tracker",
    prefix: "MEM",
    from: pluginDir,
    create: "agent" as const,
    transition: "agent" as const,
  },
];

describe("a plugin source beside the local tracker", () => {
  test("psbc_settings_take_from_for_plugins_only_and_no_pass_env", () => {
    const parse = (s: unknown) => () =>
      parseProjectSettings({ version: PROJECT_SETTINGS_VERSION, tasks: { sources: s } });
    expect(parse([{ kind: "local", from: "/x" }])).toThrow(/for a plugin's source/);
    expect(parse([{ kind: "plugin:x", prefix: "X", from: "/x" }])().tasks.sources[1]).toMatchObject(
      {
        from: "/x",
      },
    );
    // What the agents get is the project's secrets now (TASK-PSBC), not a list on a source.
    expect(
      parse([{ kind: "plugin:x", prefix: "X", from: "/x", pass_env: ["GITHUB_TOKEN"] }]),
    ).toThrow();
  });

  test("pc62_untrusted_source_leaves_other_sources_working", async () => {
    await writeTaskSettings(root, { store: "home", sources: sources() }, env);
    const opened = await openTaskService({ storeRoot: join(root, ".kodel"), env });
    const made = (await opened.service.create({ title: "local one" })) as Answer;
    expect(made.task?.key).toMatch(/^KDL-/);
    const answer = (await opened.service.get({ key: "MEM-1" })) as Answer;
    expect(answer.code).toBe("PLUGIN_UNTRUSTED");
  });

  test("pc62_plugin_source_beside_local_tracker", async () => {
    await writeTaskSettings(root, { store: "home", sources: sources() }, env);
    const home = await projectHome(root, env);
    const settings = await readProjectSettings(home);
    const entry = settings.tasks.sources.find((s) => s.kind === "plugin:mem-tracker");
    if (!entry) throw new Error("no source");
    const project = relative(state, home.folder);
    await new PluginStore(state).trust(
      project,
      "mem-tracker",
      { ...entry, from: entry.from ?? "" },
      { kind: "terminal" },
      new Date(),
    );
    const opened = await openTaskService({ storeRoot: join(root, ".kodel"), env });
    const remote = (await opened.service.create({
      title: "in the tracker",
      source: "mem-tracker",
    })) as Answer;
    expect(remote.task?.key).toMatch(/^MEM-/);
    const got = (await opened.service.get({ key: remote.task?.key ?? "" })) as Answer;
    expect(got.task?.title).toBe("in the tracker");
    const local = (await opened.service.create({ title: "local two" })) as Answer;
    expect(local.task?.key).toMatch(/^KDL-/);
  });
});

interface Answer {
  ok: boolean;
  code?: string;
  task?: { key: string; title: string };
}
