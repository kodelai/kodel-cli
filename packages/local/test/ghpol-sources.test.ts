/**
 * The policies of task sources kept by the node (T-48 as revised on 2026-12-07, `docs/plugins.md`, "Policies") as the
 * task service and the daemon read them, labels in the local tracker, and the doctor the window's banner reads.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskService, type ToolResult } from "@kodel-ai/pipeline-core";
import { MemoryTaskAdapter } from "../../testkit/src";
import {
  addPluginSource,
  CONFIG_FILE,
  LocalTaskAdapter,
  openTaskService,
  pluginDoctor,
  pluginPlace,
  projectHome,
  serveTasksOf,
  setSourcePolicies,
  trustPluginSource,
  writeGitHubCredential,
} from "../src";
import { trackerSource, writePlugin } from "./helpers/plugins";
import { writeTaskSettings } from "./helpers/task-settings";

let root: string;
let state: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kodel-ghpol-"));
  state = await mkdtemp(join(tmpdir(), "kodel-ghpol-state-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

const okOf = (answer: ToolResult): Record<string, unknown> => {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.message}`);
  return answer;
};

const local = () =>
  new LocalTaskAdapter({ storeRoot: root, prefix: "KDL", clock: Date.now, random: Math.random });

describe("ghpol labels in the local tracker", () => {
  test("ghpol_local_tracker_keeps_and_filters_labels", async () => {
    const service = new TaskService([{ name: "local", adapter: local(), prefix: "KDL" }]);
    expect(service.capabilities.labels).toBe(true);
    const a = okOf(await service.create({ title: "a", labels: ["kodel", "ui"] })).task as {
      key: string;
      labels?: string[];
    };
    expect(a.labels).toEqual(["kodel", "ui"]);
    okOf(await service.create({ title: "b" }));
    const listed = okOf(await service.list({ label: "KODEL" })).tasks as { key: string }[];
    expect(listed.map((t) => t.key)).toEqual([a.key]);
    // By its key: both tasks may be made in one millisecond, and then the list's order between them is not fixed.
    const all = okOf(await service.list({})).tasks as { key: string; labels?: string[] }[];
    expect(all.find((t) => t.key === a.key)?.labels).toEqual(["kodel", "ui"]);
    // An agent's change of the labels waits for the person like an edit: it could make the task start on its own.
    const changed = okOf(await service.update({ key: a.key, labels: [], by_agent: true })).task as {
      labels?: string[];
      agent_edited_at?: string;
    };
    expect(changed.labels).toBeUndefined();
    expect(changed.agent_edited_at).toBeDefined();
  });

  test("ghpol_labels_refused_where_the_tracker_keeps_none", async () => {
    const service = new TaskService([
      { name: "local", adapter: local(), prefix: "KDL" },
      { name: "tracker", adapter: new MemoryTaskAdapter(), prefix: "MEM" },
    ]);
    expect((await service.create({ title: "t", source: "tracker", labels: ["x"] })).ok).toBe(false);
    // A filter by label leaves out the sources that keep none.
    okOf(await service.create({ title: "t", source: "tracker" }));
    expect(okOf(await service.list({ label: "x" })).tasks).toEqual([]);
  });
});

describe("ghpol the node's policies in the task service and the daemon", () => {
  test("ghpol_open_task_service_takes_the_node_policies_over_the_settings", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state };
    const store = join(root, ".kodel");
    await mkdir(store, { recursive: true });
    await writeFile(join(store, CONFIG_FILE), "");
    await writeTaskSettings(root, { sources: [{ kind: "local", prefix: "KDL" }] }, env);
    const first = await openTaskService({ storeRoot: store, env });
    // The settings' values are the first value; the local tracker starts every task by default.
    expect(first.service.sourceInfo()[0]).toMatchObject({
      create: "agent",
      transition: "agent",
      autostart: "all",
    });
    const home = await projectHome(root, env);
    const project = home.folder.slice(state.length + 1);
    await setSourcePolicies(
      state,
      project,
      "local",
      { create: "person", autostart: { labels: ["kodel"], match: "any" } },
      "terminal",
      new Date(),
    );
    const opened = await openTaskService({ storeRoot: store, env });
    expect(opened.service.sourceInfo()[0]).toMatchObject({
      create: "person",
      transition: "agent",
      autostart: { labels: ["kodel"], match: "any" },
    });
    expect((await opened.service.create({ title: "t", created_by: "agent" })).ok).toBe(false);
    expect(serveTasksOf(opened.service).autostart?.()).toEqual({
      local: { labels: ["kodel"], match: "any" },
    });
  });
});

describe("ghpol doctor", () => {
  test("ghpol_doctor_names_untrusted_secrets_and_sign_in", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state };
    await mkdir(join(root, ".kodel"), { recursive: true });
    const dir = writePlugin(
      join(state, "plugins", "local", "gh"),
      "gh",
      trackerSource("return { tasks: [], truncated: false, problems: [] };"),
      { env: ["GH_EXTRA"], credentials: ["github"] },
    );
    const place = await pluginPlace(root, env);
    await addPluginSource(place, { folder: dir, prefix: "GH" });
    const first = await pluginDoctor(place, { env, verify: async () => [] });
    expect(first.ok).toBe(false);
    expect(first.plugins[0]?.problems.map((p) => p.kind)).toEqual([
      "untrusted",
      "secrets",
      "sign_in",
    ]);
    expect(first.plugins[0]?.problems[0]?.command).toBe("kodel plugin trust gh");
    await trustPluginSource(place, "gh", { kind: "terminal" }, new Date());
    await place.secrets.set("GH_EXTRA", { value: "v-extra", by: "local", at: 1 });
    await writeGitHubCredential(state, {
      token: "gho_fixture",
      login: "someone",
      scope: "repo",
      set_by: "local",
      set_at: 1,
    });
    const verified = await pluginDoctor(place, {
      env,
      verify: async () => [{ message: "the space is not found" }],
    });
    expect(verified.plugins[0]).toMatchObject({
      ok: false,
      verified: false,
      problems: [{ kind: "verify", message: "the space is not found" }],
    });
    const fine = await pluginDoctor(place, { env, verify: async () => [] });
    expect(fine).toEqual({
      ok: true,
      plugins: [
        { id: "gh", source: "gh", state: "trusted", ok: true, verified: true, problems: [] },
      ],
    });
  });

  test("ghcode_doctor_verify_sees_the_project_remotes", async () => {
    const env = { ...process.env, KODEL_STATE_DIR: state };
    await mkdir(join(root, ".kodel"), { recursive: true });
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", [
      "-C",
      root,
      "remote",
      "add",
      "origin",
      "https://github.com/acme/shop.git",
    ]);
    const dir = writePlugin(
      join(state, "plugins", "local", "rp"),
      "rp",
      `export default {
  setup(host) {
    host.tasks.provide({
      resolveKey: async (i) => i,
      schema: async () => ({ statuses: [], priorities: [], types: [], fields: [] }),
      create: async () => undefined, get: async () => undefined, update: async () => undefined,
      list: async () => ({ tasks: [], truncated: false, problems: [] }),
      verify: async () => [{ message: "repos: " + host.project.repos.map((r) => r.url).join(",") }],
    });
  },
};
`,
    );
    const place = await pluginPlace(root, env);
    await addPluginSource(place, { folder: dir, prefix: "RP" });
    await trustPluginSource(place, "rp", { kind: "terminal" }, new Date());
    const report = await pluginDoctor(place, { env });
    expect(report.plugins[0]?.problems).toEqual([
      { kind: "verify", message: "repos: https://github.com/acme/shop.git" },
    ]);
  });
});
