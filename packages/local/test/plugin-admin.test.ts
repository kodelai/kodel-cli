/** TASK-PC62: adding, trusting and removing a tracker plugin as the person does it from the window or the CLI. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPluginSource,
  type PluginPlace,
  pluginPlace,
  pluginStatuses,
  readProjectSettings,
  removePluginSource,
  setPluginSecret,
  suppliedValuesOf,
  trustPluginSource,
  withheldRulesOf,
} from "../src";
import { trackerSource, writePlugin } from "./helpers/plugins";

let state: string;
let root: string;
let repo: string;
let place: PluginPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeAll(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-padm-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-padm-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  repo = await mkdtemp(join(tmpdir(), "kodel-padm-repo-"));
  writePlugin(
    join(repo, "plugins", "tracker"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    {
      env: ["ACME_TOKEN"],
      options: { type: "object", properties: { space: { type: "string" } }, required: ["space"] },
    },
  );
  const g = (...a: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], {
      cwd: repo,
      encoding: "utf8",
    });
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("commit", "-q", "-m", "one");
  place = await pluginPlace(root, env());
});
afterAll(async () => {
  for (const d of [state, root, repo]) await rm(d, { recursive: true, force: true });
});

describe("plugins from the window", () => {
  test("pc62_plugin_added_from_window_not_started_before_trust", async () => {
    const status = await addPluginSource(place, {
      git: { url: repo, ref: "main", subdir: "plugins/tracker" },
      prefix: "ACM",
      options: { space: "ENG" },
    });
    expect(status.id).toBe("acme");
    expect(status.state).toBe("untrusted");
    expect(status.from).toMatch(/^git:.*\/\/plugins\/tracker#[0-9a-f]{40}$/);
    expect(status.secrets).toEqual({ ACME_TOKEN: false });
    const settings = await readProjectSettings(place.home);
    expect(settings.tasks.sources.find((s) => s.kind === "plugin:acme")).toMatchObject({
      prefix: "ACM",
      create: "off",
      transition: "off",
    });
  });

  test("pc62_secret_names_limited_to_the_manifest", async () => {
    expect(await setPluginSecret(place, "acme", "ACME_TOKEN", "tok")).toEqual({ ACME_TOKEN: true });
    await expect(setPluginSecret(place, "acme", "OTHER", "x")).rejects.toThrow(
      /does not read OTHER/,
    );
  });

  test("pc62_trust_then_change_of_policy_needs_trust_again", async () => {
    const shown = (await pluginStatuses(place))[0]?.summary?.hashes;
    await trustPluginSource(place, "acme", { kind: "device", device: "d1" }, new Date(), shown);
    expect((await pluginStatuses(place))[0]?.state).toBe("trusted");
    await addPluginSource(place, {
      git: { url: repo, ref: "main", subdir: "plugins/tracker" },
      prefix: "ACM",
      create: "person",
    });
    const after = (await pluginStatuses(place))[0];
    expect(after?.state).toBe("changed");
    expect(after?.changed).toEqual(["config"]);
  });

  test("pc62_withheld_rules_name_the_plugin_variables", async () => {
    expect(await withheldRulesOf([place])).toEqual([{ name: "ACME_TOKEN", passUnder: [] }]);
  });

  test("psbc_pass_env_takes_its_value_from_the_secret_store_of_a_trusted_plugin", async () => {
    // Not trusted (its policy changed above): nothing is given to an agent.
    expect(await suppliedValuesOf([place], { ACME_TOKEN: "from-env" })).toEqual([]);
    await addPluginSource(place, {
      git: { url: repo, ref: "main", subdir: "plugins/tracker" },
      prefix: "ACM",
      create: "person",
      pass_env: ["ACME_TOKEN"],
    });
    const shown = (await pluginStatuses(place))[0]?.summary?.hashes;
    await trustPluginSource(place, "acme", { kind: "device", device: "d1" }, new Date(), shown);
    // The store first: what the person typed in the window, without touching the node's environment.
    expect(await suppliedValuesOf([place], { ACME_TOKEN: "from-env" })).toEqual([
      { name: "ACME_TOKEN", root: place.root, value: "tok" },
    ]);
    // Cleared there: the node's environment, as before.
    await setPluginSecret(place, "acme", "ACME_TOKEN", undefined);
    expect(await suppliedValuesOf([place], { ACME_TOKEN: "from-env" })).toEqual([
      { name: "ACME_TOKEN", root: place.root, value: "from-env" },
    ]);
    expect(await suppliedValuesOf([place], {})).toEqual([]);
    expect(await withheldRulesOf([place])).toEqual([
      { name: "ACME_TOKEN", passUnder: [place.root] },
    ]);
  });

  test("pc62_remove_drops_source_trust_and_secrets", async () => {
    await removePluginSource(place, "acme");
    expect(await pluginStatuses(place)).toEqual([]);
    expect(await place.store.readTrust(place.project, "acme")).toBeUndefined();
    expect(await place.secrets.status("acme", ["ACME_TOKEN"])).toEqual({ ACME_TOKEN: false });
  });
});
