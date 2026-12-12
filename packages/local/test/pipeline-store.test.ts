import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProjectSettings, projectSettingsText } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import {
  hashSource,
  LocalPipelineHost,
  pipelinePlace,
  projectHome,
  readProjectSettings,
  writeProjectSettings,
} from "../src";

// pe1: the pipeline editor (pipelines kept by the node by default, saved by the person, versions kept).

const pipeline = (name: string, prompt = "write it") =>
  [
    "version: 1",
    `name: ${name}`,
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    `    prompt: ${prompt}`,
    "",
  ].join("\n");

let dir: string;
let state: string;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });
const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env() });

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-pe1-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-pe1-state-")));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

const choose = async (store: "home" | "project") => {
  const home = await projectHome(dir, env());
  const settings = await readProjectSettings(home);
  await writeProjectSettings(home, { ...settings, pipelines: { store } });
};

describe("pe1 where the pipelines are kept", () => {
  test("pe1_a_new_project_keeps_its_pipelines_on_the_machine", async () => {
    const place = await pipelinePlace(dir, { env: env() });
    expect(place).toMatchObject({ store: "home", chosen: false });
    expect(place.dir.startsWith(state)).toBe(true);
  });

  test("pe1_a_project_with_pipelines_in_the_repository_keeps_them_there_until_the_person_chooses", async () => {
    await mkdir(join(dir, ".kodel", "pipelines"));
    await writeFile(join(dir, ".kodel", "pipelines", "dev.yaml"), pipeline("dev"));
    expect(await pipelinePlace(dir, { env: env() })).toMatchObject({
      store: "project",
      chosen: false,
    });
    expect((await host().list()).pipelines.map((p) => p.name)).toEqual(["dev"]);
    await choose("home");
    expect(await pipelinePlace(dir, { env: env() })).toMatchObject({ store: "home", chosen: true });
    // The files stay in the repository, but the project's pipelines are now the machine's: none yet.
    expect((await host().list()).pipelines).toEqual([]);
  });

  test("pe1_the_choice_is_written_in_the_settings_and_read_back", () => {
    const settings = parseProjectSettings({ version: 3, pipelines: { store: "project" } });
    expect(settings.pipelines).toEqual({ store: "project" });
    expect(parse(projectSettingsText(settings)).pipelines).toEqual({ store: "project" });
    // Not chosen: nothing is written, so the place is found again at each read.
    expect(parse(projectSettingsText(parseProjectSettings(undefined))).pipelines).toBeUndefined();
    expect(() => parseProjectSettings({ version: 3, pipelines: { store: "repo" } })).toThrow(
      "pipelines.store",
    );
  });
});

describe("pe1 a person saves a pipeline", () => {
  test("pe1_a_new_pipeline_is_written_on_the_machine_and_its_version_kept", async () => {
    const saved = await host().savePipeline({ yaml: pipeline("hotfix") });
    expect(saved).toMatchObject({ ok: true, name: "hotfix", kind: "new", file: "hotfix.yaml" });
    const place = await host().pipelinePlace();
    expect(await readFile(join(place.dir, "hotfix.yaml"), "utf8")).toBe(pipeline("hotfix"));
    expect(await host().pipelineVersions("hotfix")).toMatchObject([{ n: 1, by: "person" }]);
    expect(await host().resolve("hotfix")).toBeDefined();
  });

  test("pe1_a_change_keeps_the_text_it_replaces_when_no_version_had_it", async () => {
    await choose("project");
    await mkdir(join(dir, ".kodel", "pipelines"));
    await writeFile(join(dir, ".kodel", "pipelines", "dev.yaml"), pipeline("dev"));
    const saved = await host().savePipeline({
      yaml: pipeline("dev", "write it well"),
      baseHash: hashSource(pipeline("dev")),
      summary: "a better prompt",
    });
    expect(saved).toMatchObject({ ok: true, kind: "change" });
    expect(await readFile(join(dir, ".kodel", "pipelines", "dev.yaml"), "utf8")).toBe(
      pipeline("dev", "write it well"),
    );
    expect(await host().pipelineVersions("dev")).toMatchObject([
      { n: 1, by: "before" },
      { n: 2, by: "person", summary: "a better prompt" },
    ]);
  });

  test("pe1_a_save_from_a_text_that_changed_since_is_refused_and_writes_nothing", async () => {
    await host().savePipeline({ yaml: pipeline("dev") });
    const stale = await host().savePipeline({
      yaml: pipeline("dev", "mine"),
      baseHash: hashSource(pipeline("dev", "someone else's")),
    });
    expect(stale).toMatchObject({ ok: false, code: "conflict" });
    const place = await host().pipelinePlace();
    expect(await readFile(join(place.dir, "dev.yaml"), "utf8")).toBe(pipeline("dev"));
  });

  test("pe1_two_saves_from_one_text_at_once_write_one_and_refuse_the_other", async () => {
    await host().savePipeline({ yaml: pipeline("dev") });
    const base = hashSource(pipeline("dev"));
    const answers = await Promise.all([
      host().savePipeline({ yaml: pipeline("dev", "first"), baseHash: base }),
      host().savePipeline({ yaml: pipeline("dev", "second"), baseHash: base }),
    ]);
    expect(answers.filter((a) => a.ok)).toHaveLength(1);
    expect(answers.filter((a) => !a.ok)).toMatchObject([{ ok: false, code: "conflict" }]);
    const place = await host().pipelinePlace();
    const written = await readFile(join(place.dir, "dev.yaml"), "utf8");
    expect([pipeline("dev", "first"), pipeline("dev", "second")]).toContain(written);
    // One save, one version after the first.
    expect((await host().pipelineVersions("dev")).map((v) => v.n)).toEqual([1, 2]);
  });

  test("pe1_a_pipeline_the_engine_does_not_read_is_not_written", async () => {
    const bad = await host().savePipeline({
      yaml: pipeline("dev").replace("kind: agent", "kind: agnet"),
    });
    expect(bad).toMatchObject({ ok: false, code: "invalid" });
    expect(bad.ok ? "" : bad.message).toContain("agnet");
    const hidden = await host().savePipeline({ yaml: pipeline("dev", "write​it") });
    expect(hidden).toMatchObject({ ok: false, code: "invalid" });
    const place = await host().pipelinePlace();
    expect(await readdir(place.dir).catch(() => [])).toEqual([]);
  });

  test("pe1_a_new_pipeline_does_not_replace_one_of_the_same_name", async () => {
    await host().savePipeline({ yaml: pipeline("dev") });
    const again = await host().savePipeline({ yaml: pipeline("dev", "other") });
    expect(again).toMatchObject({ ok: false, code: "exists" });
  });
});
