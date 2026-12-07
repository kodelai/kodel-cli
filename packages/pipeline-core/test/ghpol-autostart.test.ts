/**
 * The policies of a task source kept by the node (T-48 as revised on 2026-12-07, `docs/plugins.md`, "Policies"):
 * `autostart` checked by the core where the daemon chooses what to start, labels on tasks, the codec of the node's
 * record, and the trust hash that no longer covers the policies.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  autostartAdmits,
  checkLabels,
  defaultAutostart,
  parseSourceAutostart,
  type SourceAutostart,
  validateFilter,
} from "../src";
import {
  canonicalConfig,
  decodeSourcePolicies,
  effectivePolicies,
  encodeSourcePolicies,
  legacyCanonicalConfig,
  parseManifest,
  SOURCE_POLICIES_VERSION,
} from "../src/plugins";
import { planServe, type ServeInput, type ServeTaskView } from "../src/serve";

const task = (key: string, over: Partial<ServeTaskView> = {}): ServeTaskView => ({
  key,
  title: key,
  status: "todo",
  state: "todo",
  priority: "normal",
  started_runs: 0,
  ...over,
});

const input = (list: ServeTaskView[], over: Partial<ServeInput> = {}): ServeInput => ({
  now: 10_000_000,
  rules: {
    max_workers: 4,
    max_runs: 4,
    stalled_after_s: 1800,
    start: [{ pipeline: "dev", match: { approval: "required" } }],
  },
  runs: [],
  memory: { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] },
  unreadable: [],
  quietFrom: 0,
  tasks: { list, complete: true, priorities: ["high", "normal", "low"] },
  environment: { ok: true },
  ...over,
});

const started = (i: ServeInput): string[] =>
  planServe(i).actions.flatMap((a) => (a.kind === "start" ? [a.taskKey] : []));

describe("ghpol autostart", () => {
  test("ghpol_autostart_label_condition_any_all", () => {
    const any: SourceAutostart = { labels: ["kodel", "Bot"], match: "any" };
    const all: SourceAutostart = { labels: ["kodel", "bot"], match: "all" };
    expect(autostartAdmits(any, { status: "todo", labels: ["bot"] })).toBe(true);
    expect(autostartAdmits(any, { status: "todo", labels: ["other"] })).toBe(false);
    expect(autostartAdmits(any, { status: "todo" })).toBe(false);
    expect(autostartAdmits(all, { status: "todo", labels: ["KODEL"] })).toBe(false);
    expect(autostartAdmits(all, { status: "todo", labels: ["KODEL", "bot", "x"] })).toBe(true);
    const status: SourceAutostart = { labels: ["kodel"], match: "any", status: "Ready" };
    expect(autostartAdmits(status, { status: "Ready", labels: ["kodel"] })).toBe(true);
    expect(autostartAdmits(status, { status: "Backlog", labels: ["kodel"] })).toBe(false);
    expect(autostartAdmits("off", { status: "todo", labels: ["kodel"] })).toBe(false);
    expect(autostartAdmits("all", { status: "todo" })).toBe(true);
    expect(autostartAdmits(undefined, { status: "todo" })).toBe(true);
  });

  test("ghpol_autostart_defaults_and_parse", () => {
    expect(defaultAutostart("local")).toBe("all");
    expect(defaultAutostart("plugin:github")).toBe("off");
    expect(parseSourceAutostart({ labels: ["a"], match: "all", status: "todo" })).toEqual({
      labels: ["a"],
      match: "all",
      status: "todo",
    });
    for (const bad of [
      "some",
      { labels: [], match: "any" },
      { labels: ["a"] },
      { labels: ["a"], match: "any", x: 1 },
    ]) {
      expect(() => parseSourceAutostart(bad)).toThrow(/autostart is/);
    }
  });

  test("ghpol_autostart_off_keeps_tracker_tasks_in_backlog", () => {
    const list = [
      task("KDL-1", { source: "local" }),
      task("GH-1", { source: "github" }),
      task("GH-2", { source: "github", labels: ["kodel"] }),
      task("GH-3", { source: "github", labels: ["kodel"], status: "Backlog" }),
    ];
    // Without the node's map, as before: every task the rules take.
    expect(started(input(list))).toEqual(["KDL-1", "GH-1", "GH-2", "GH-3"]);
    expect(started(input(list, { autostart: { local: "all", github: "off" } }))).toEqual(["KDL-1"]);
    expect(
      started(
        input(list, {
          autostart: { local: "off", github: { labels: ["kodel"], match: "any", status: "todo" } },
        }),
      ),
    ).toEqual(["GH-2"]);
    // A task the autostart leaves out is not in the queue: it stays in the backlog.
    const plan = planServe(input(list, { autostart: { local: "all", github: "off" } }));
    expect(plan.queues.starts.map((q) => q.key)).toEqual(["KDL-1"]);
  });

  test("ghpol_autostart_keeps_the_approval_rule", () => {
    const list = [task("KDL-1", { source: "local", needs_approval: true })];
    expect(started(input(list, { autostart: { local: "all" } }))).toEqual([]);
  });
});

describe("ghpol labels", () => {
  test("ghpol_labels_are_checked", () => {
    expect(checkLabels("labels", ["a", " b "])).toEqual(["a", "b"]);
    expect(() => checkLabels("labels", ["a", "a"])).toThrow(/twice/);
    expect(() => checkLabels("labels", ["x".repeat(51)])).toThrow(/longer/);
    expect(() => validateFilter({ state: ["todo"], limit: 10, label: "a\nb" })).toThrow(/one line/);
  });

  test("ghpol_manifest_declares_labels", () => {
    const m = parseManifest(
      JSON.stringify({
        id: "gh",
        version: "1.0.0",
        api: 1,
        entry: "plugin.mjs",
        tasks: {
          capabilities: {
            subtasks: false,
            runs: "attach",
            comment: "append",
            fields: false,
            priority: false,
            types: false,
            labels: true,
          },
        },
      }),
    );
    expect(m.tasks?.capabilities.labels).toBe(true);
  });
});

describe("ghpol the node's record of the policies", () => {
  test("ghpol_policy_record_round_trips_its_fixture", () => {
    const text = readFileSync(
      join(import.meta.dir, "../../../fixtures/policy-formats/v1/_policies.json"),
      "utf8",
    );
    const record = decodeSourcePolicies(text);
    expect(record.v).toBe(SOURCE_POLICIES_VERSION);
    expect(record.sources["plugin:github"]?.autostart).toEqual({
      labels: ["kodel"],
      match: "any",
      status: "todo",
    });
    // Written back as it was read (the fixture is laid out by the formatter, so compared as data).
    expect(JSON.parse(encodeSourcePolicies(record))).toEqual(JSON.parse(text));
    expect(decodeSourcePolicies(encodeSourcePolicies(record))).toEqual(record);
  });

  test("ghpol_policy_record_refuses_a_newer_version_and_ignores_unknown_fields", () => {
    expect(() => decodeSourcePolicies(JSON.stringify({ v: 2, sources: {} }))).toThrow(
      /upgrade kodel/,
    );
    const read = decodeSourcePolicies(
      JSON.stringify({
        v: 1,
        sources: { local: { autostart: "off", later: 1, changed_at: "t", changed_by: "terminal" } },
      }),
    );
    expect(read.sources.local).toEqual({
      autostart: "off",
      changed_at: "t",
      changed_by: "terminal",
    });
    expect(() =>
      decodeSourcePolicies(JSON.stringify({ v: 1, sources: { local: { create: "all" } } })),
    ).toThrow(/cannot be read/);
  });

  test("ghpol_effective_policies_take_the_node_first", () => {
    const settings = { create: "agent" as const, transition: "person" as const };
    expect(effectivePolicies(undefined, settings, "all")).toEqual({
      ...settings,
      autostart: "all",
      from: "settings",
    });
    expect(
      effectivePolicies({ create: "off", changed_at: "t", changed_by: "local" }, settings, "off"),
    ).toEqual({ create: "off", transition: "person", autostart: "off", from: "node" });
  });

  test("ghpol_trust_hash_leaves_the_policies_out", () => {
    const entry = { kind: "plugin:gh", prefix: "GH", options: { a: 1 }, from: "/x" };
    const pinned = canonicalConfig(entry);
    for (const policy of [
      { create: "agent" },
      { transition: "off" },
      { autostart: { labels: ["k"], match: "any" } },
    ]) {
      expect(canonicalConfig({ ...entry, ...policy })).toBe(pinned);
      expect(legacyCanonicalConfig({ ...entry, ...policy })).not.toBe(pinned);
    }
    expect(canonicalConfig({ ...entry, prefix: "X" })).not.toBe(pinned);
  });
});
