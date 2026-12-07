/**
 * A project of the node keeps its config and its data in its folder under the state base, and is found from any
 * folder of its checkout through the line copy of the registry (`node-roots.ts`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  addProject,
  CONFIG_FILE,
  gitHeadConfigReader,
  loadConfig,
  locateProject,
  nodeProjectOf,
  openTaskService,
  parseRoots,
  pipelinePlace,
  placeOfRoot,
  projectHome,
  readRoots,
  removeProject,
  rootsText,
} from "../src";

let tmp: string;
let base: string;
let env: Record<string, string | undefined>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });

async function checkout(name: string, config?: string): Promise<string> {
  const root = join(tmp, name);
  await mkdir(join(root, "src", "deep"), { recursive: true });
  git(root, "init", "--quiet");
  if (config !== undefined) {
    await mkdir(join(root, ".kodel"), { recursive: true });
    await writeFile(join(root, ".kodel", CONFIG_FILE), config);
  }
  return root;
}

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-node-roots-")));
  base = join(tmp, "state");
  env = { ...process.env, KODEL_STATE_DIR: base };
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("node_config the line copy of the registry", () => {
  test("node_config_roots_text_round_trip_and_refuses_a_tab", () => {
    const roots = [
      { id: "shop", path: "/work/shop" },
      { id: "my-app", path: "/work/with space/app" },
    ];
    expect(parseRoots(rootsText(roots))).toEqual(roots);
    expect(parseRoots("not the format\nshop\t/work/shop\n")).toEqual([]);
    expect(() => rootsText([{ id: "x", path: "/a\tb" }])).toThrow();
  });

  test("node_config_add_and_remove_write_the_roots", async () => {
    const shop = await checkout("shop");
    const api = await checkout("api");
    await addProject(base, { root: shop, env });
    await addProject(base, { root: api, env });
    expect(await readRoots(base)).toEqual([
      { id: "shop", path: shop },
      { id: "api", path: api },
    ]);
    await removeProject(base, "shop");
    expect(await readRoots(base)).toEqual([{ id: "api", path: api }]);
  });

  test("node_config_the_deepest_checkout_holds_a_folder", async () => {
    const outer = await checkout("outer");
    const inner = join(outer, "src");
    await addProject(base, { root: outer, env });
    await addProject(base, { root: inner, id: "inner", env });
    expect((await nodeProjectOf(base, join(inner, "deep")))?.id).toBe("inner");
    expect((await nodeProjectOf(base, outer))?.id).toBe("outer");
    expect(await nodeProjectOf(base, tmp)).toBeUndefined();
  });
});

describe("node_config a project of the node is found from its checkout", () => {
  test("node_config_locate_from_a_subfolder_gives_the_node_folder", async () => {
    const shop = await checkout("shop");
    await addProject(base, { root: shop, env });
    const found = await locateProject(join(shop, "src", "deep"), { env });
    expect(found).toEqual({
      root: shop,
      dataDir: join(base, "projects", "shop"),
      via: "node",
      node: { id: "shop", base },
    });
    // `--root` names the checkout: the project of the node all the same.
    expect((await locateProject(tmp, { env, explicit: shop }))?.dataDir).toBe(
      join(base, "projects", "shop"),
    );
  });

  test("node_config_a_linked_worktree_is_its_main_checkout", async () => {
    const shop = await checkout("shop");
    await writeFile(join(shop, "a.txt"), "a");
    git(shop, "add", "a.txt");
    git(shop, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "a");
    await addProject(base, { root: shop, env });
    const linked = join(tmp, "linked");
    git(shop, "worktree", "add", "--quiet", linked);
    const found = await locateProject(linked, { env });
    expect(found?.via).toBe("node");
    expect(found?.root).toBe(shop);
    expect(found?.worktreeOf).toBe(shop);
  });

  test("node_config_the_data_of_the_project_is_in_its_folder", async () => {
    const shop = await checkout("shop");
    await addProject(base, { root: shop, env });
    const folder = join(base, "projects", "shop");
    expect((await placeOfRoot(shop, env)).runsRoot).toBe(join(folder, "runs"));
    expect((await projectHome(join(shop, "src"), env)).folder).toBe(folder);
  });
  test("node_config_the_folder_names_its_project_without_the_environment", async () => {
    const shop = await checkout("shop");
    await mkdir(join(shop, ".kodel", "pipelines"), { recursive: true });
    const added = await addProject(base, { root: shop, env });
    // A reader given the folder and an environment of another state base still finds the project.
    const elsewhere = { ...process.env, KODEL_STATE_DIR: join(tmp, "other") };
    const place = await pipelinePlace(shop, { env: elsewhere, dataDir: added.folder });
    expect(place.folder).toBe(added.folder);
    expect(place.projectDir).toBe(join(shop, ".kodel", "pipelines"));
    const tasks = await openTaskService({ storeRoot: added.folder, env: elsewhere });
    expect(tasks.home.folder).toBe(added.folder);
    expect(tasks.home.root).toBe(shop);
  });
});

describe("node_config the config is the node's", () => {
  test("node_config_add_takes_in_the_checkouts_config_without_the_place_keys", async () => {
    const shop = await checkout(
      "shop",
      "version: 1\nstorage: home\nproject_id: shop-k3f9a2x1\n# kept\ndecisions:\n  agent:\n    gate: true\n",
    );
    const added = await addProject(base, { root: shop, env });
    expect(added.config).toBe("imported");
    const text = await readFile(join(added.folder, CONFIG_FILE), "utf8");
    expect(text).toBe("version: 1\n# kept\ndecisions:\n  agent:\n    gate: true\n");
    // The checkout's file is not read any more.
    await writeFile(join(shop, ".kodel", CONFIG_FILE), "version: 1\n");
    const found = await locateProject(shop, { env });
    expect((await loadConfig(found?.dataDir as string)).decisions.agent.gate).toBe(true);
  });

  test("node_config_a_checkout_without_one_gets_a_basic_config", async () => {
    const shop = await checkout("shop");
    const added = await addProject(base, { root: shop, env });
    expect(added.config).toBe("basic");
    expect(await readFile(join(added.folder, CONFIG_FILE), "utf8")).toBe("version: 1\n");
  });

  test("node_config_a_taken_id_writes_nothing_into_the_other_folder", async () => {
    const shop = await checkout("shop");
    const other = await checkout(join("x", "shop"), "version: 1\nagents:\n  subagents: auto\n");
    await addProject(base, { root: shop, env });
    const before = await readFile(join(base, "projects", "shop", CONFIG_FILE), "utf8");
    await expect(addProject(base, { root: other, env })).rejects.toBeInstanceOf(KodelError);
    expect(await readFile(join(base, "projects", "shop", CONFIG_FILE), "utf8")).toBe(before);
  });

  test("node_config_the_node_file_is_held_as_the_persons", async () => {
    const shop = await checkout("shop");
    const added = await addProject(base, { root: shop, env });
    const read = gitHeadConfigReader();
    expect(await read(shop, join(added.folder, CONFIG_FILE))).toEqual({
      kind: "held",
      text: "version: 1\n",
    });
    expect(await read(shop, join(added.folder, "missing.yaml"))).toEqual({
      kind: "held",
      text: "",
    });
  });
});
