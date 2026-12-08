/** TASK-PC62: adding, trusting and removing a tracker plugin as the person does it from the window or the CLI. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addPluginSource,
  defaultPrefix,
  type PluginPlace,
  pluginPlace,
  pluginStatuses,
  policiesFile,
  readProjectSettings,
  readSourcePolicies,
  removePluginSource,
  secretValuesOf,
  setPluginOptions,
  setTaskSourcePolicies,
  sourcePolicyViews,
  suppliedValuesOf,
  trustPluginSource,
  withheldRulesOf,
  writeProjectSettings,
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
    });
    // ghpol: the policies are the node's, nothing allowed until the person says so.
    expect(status.policies).toEqual({
      create: "off",
      transition: "off",
      autostart: "off",
      from: "node",
    });
  });

  test("psbc_a_plugin_reads_its_variables_from_the_project_secrets", async () => {
    await place.secrets.set("ACME_TOKEN", { value: "tok", by: "local", at: 1 });
    expect((await pluginStatuses(place))[0]?.secrets).toEqual({ ACME_TOKEN: true });
  });

  // T-48 as revised on 2026-12-07: a change of a policy is the person's on the node and keeps the trust.
  test("ghpol_policy_change_keeps_trust_from_add_and_from_the_node", async () => {
    const shown = (await pluginStatuses(place))[0]?.summary?.hashes;
    await trustPluginSource(place, "acme", { kind: "device", device: "d1" }, new Date(), shown);
    expect((await pluginStatuses(place))[0]?.state).toBe("trusted");
    await addPluginSource(place, {
      git: { url: repo, ref: "main", subdir: "plugins/tracker" },
      prefix: "ACM",
      create: "person",
    });
    const after = (await pluginStatuses(place))[0];
    expect(after?.state).toBe("trusted");
    expect(after?.policies?.create).toBe("person");
    const view = await setTaskSourcePolicies(
      place,
      "acme",
      { transition: "agent", autostart: "all" },
      "local",
      new Date(),
    );
    expect(view.policies).toMatchObject({
      create: "person",
      transition: "agent",
      autostart: "all",
    });
    expect((await pluginStatuses(place))[0]?.state).toBe("trusted");
    // Its tracker keeps no labels: a condition by labels is refused.
    await expect(
      setTaskSourcePolicies(
        place,
        "acme",
        { autostart: { labels: ["kodel"], match: "any" } },
        "local",
        new Date(),
      ),
    ).rejects.toThrow(/keeps no labels/);
  });

  test("ghpol_policy_not_writable_from_project_settings_file", async () => {
    // An agent that writes the person's settings file (its sandbox opens that folder) changes no policy.
    const settings = await readProjectSettings(place.home);
    await writeProjectSettings(place.home, {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: settings.tasks.sources.map((s) =>
          s.kind === "plugin:acme" ? { ...s, create: "agent", transition: "off" } : s,
        ),
      },
    });
    const after = (await pluginStatuses(place))[0];
    expect(after?.state).toBe("trusted");
    expect(after?.policies).toMatchObject({ create: "person", transition: "agent", from: "node" });
    const views = await sourcePolicyViews(place);
    expect(views.find((v) => v.name === "acme")?.policies.create).toBe("person");
    // The record is beside the trust records, outside the history base an agent's sandbox opens.
    const file = policiesFile(place.base, place.project);
    expect(file.startsWith(join(place.base, "trust"))).toBe(true);
    expect(file.startsWith(join(place.base, "projects"))).toBe(false);
  });

  test("ghpol_options_change_resets_trust", async () => {
    const before = (await pluginStatuses(place))[0];
    await setPluginOptions(place, "acme", { space: "OPS" });
    const after = (await pluginStatuses(place))[0];
    expect(after?.state).toBe("changed");
    expect(after?.changed).toEqual(["config"]);
    await setPluginOptions(place, "acme", before?.options ?? {});
    expect((await pluginStatuses(place))[0]?.state).toBe("trusted");
  });

  test("pc62_withheld_rules_name_the_plugin_variables", async () => {
    expect(await withheldRulesOf([place])).toEqual([{ name: "ACME_TOKEN", passUnder: [] }]);
  });

  test("psbc_agents_get_only_the_secrets_marked_for_them_under_their_project", async () => {
    // Set, but not for the agents: withheld, and nothing is given.
    expect(await suppliedValuesOf([place])).toEqual([]);
    await place.secrets.set("ACME_TOKEN", { agents: true, by: "local", at: 2 });
    expect(await suppliedValuesOf([place])).toEqual([
      { name: "ACME_TOKEN", root: place.root, value: "tok" },
    ]);
    expect(await withheldRulesOf([place])).toEqual([
      { name: "ACME_TOKEN", passUnder: [place.root] },
    ]);
    expect(await secretValuesOf([place])).toEqual(["tok"]);
  });

  test("psbc_remove_drops_source_and_trust_and_keeps_the_project_secrets", async () => {
    await removePluginSource(place, "acme");
    expect(await pluginStatuses(place)).toEqual([]);
    expect(await place.store.readTrust(place.project, "acme")).toBeUndefined();
    expect((await readSourcePolicies(place.base, place.project)).sources).toEqual({});
    expect(await place.secrets.status(["ACME_TOKEN"])).toEqual({ ACME_TOKEN: true });
  });

  test("ghcode_bundled_github_added_as_a_source_is_trusted_with_kodel", async () => {
    const status = await addPluginSource(place, { folder: "builtin:github", prefix: "GH" });
    expect(status.id).toBe("github");
    expect(status.from).toBe("builtin:github");
    expect(status.state).not.toBe("untrusted");
    const settings = await readProjectSettings(place.home);
    expect(settings.tasks.sources.find((s) => s.kind === "plugin:github")).toMatchObject({
      prefix: "GH",
      from: "builtin:github",
    });
    await removePluginSource(place, "github");
  });

  test("ui_rules_a_source_added_without_a_prefix_gets_one_from_the_node", async () => {
    const status = await addPluginSource(place, { folder: "builtin:github" });
    expect(status.id).toBe("github");
    const settings = await readProjectSettings(place.home);
    expect(settings.tasks.sources.find((s) => s.kind === "plugin:github")?.prefix).toBe("GH");
    await removePluginSource(place, "github");
  });

  test("ui_rules_default_prefix_is_made_from_the_id_and_never_taken", () => {
    expect(defaultPrefix("github", [])).toBe("GH");
    expect(defaultPrefix("acme-tracker", [])).toBe("ACMETR");
    expect(defaultPrefix("acme", ["ACME", "ACME2"])).toBe("ACME3");
    expect(defaultPrefix("2do", [])).toBe("P2DO");
  });
});
