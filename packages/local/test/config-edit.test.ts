/**
 * The node's one edit of a person's config (STEP-11): `tasks.enabled`, changed in place byte for byte,
 * refused for a shape that cannot be edited so, and checked by parsing the text before and after.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { parse } from "yaml";
import {
  CONFIG_FILE,
  editTasksEnabled,
  loadConfig,
  parseConfigText,
  type TasksEdit,
  verifyTasksEdit,
} from "../src";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

function edited(text: string, on: boolean): string {
  const result = editTasksEnabled(encode(text), on);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  expect(result.changed).toBe(true);
  expect(result.config.tasks.enabled).toBe(on);
  return decode(result.bytes);
}

function refusal(text: string | Uint8Array, on: boolean): string {
  const result: TasksEdit = editTasksEnabled(typeof text === "string" ? encode(text) : text, on);
  if (result.ok) throw new Error(`edited: ${JSON.stringify(decode(result.bytes))}`);
  return result.reason;
}

/** The parsed data with `tasks.enabled` taken out, as the guard compares it. */
function dataBut(text: string): unknown {
  const data = (parse(text) ?? {}) as Record<string, unknown>;
  const tasks = data.tasks as Record<string, unknown> | undefined;
  if (tasks === undefined) return data;
  const { enabled: _e, ...rest } = tasks;
  const { tasks: _t, ...others } = data;
  return Object.keys(rest).length === 0 ? others : { ...others, tasks: rest };
}

/**
 * The lines that differ: one line whose `true`/`false` flipped, or one inserted `enabled` line, or an
 * appended `tasks` block of two lines. Anything else is more than one value.
 */
function expectOneValue(before: string, after: string) {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }
  const removed = a.slice(head, a.length - tail);
  const added = b.slice(head, b.length - tail);
  if (removed.length === 1 && added.length === 1) {
    const flip = (line: string) => line.replace(/\b(true|false|True|False|TRUE|FALSE)\b/, "X");
    expect(flip(added[0] ?? "")).toBe(flip(removed[0] ?? ""));
    return;
  }
  expect(removed.filter((line) => line !== "")).toEqual([]);
  expect(added.length).toBeLessThanOrEqual(3);
  for (const line of added) expect(line).toMatch(/^(\s*enabled: (true|false)|tasks:|)\r?$/);
}

// `configText` of packages/cli/src/init/index.ts, as `kodel init` writes it.
const initConfig = (tasks: boolean, home: boolean) =>
  [
    "# The Kodel project config. Every key is optional.",
    "version: 1",
    ...(home ? ["storage: home", "project_id: etude-k3f9a2x1"] : []),
    "tasks:",
    `  enabled: ${tasks}`,
    "",
  ].join("\n");

describe("onboard settings: the edit of tasks.enabled", () => {
  test("onboard_settings_edit_changes_only_the_tasks_value_byte_for_byte", () => {
    const rows: { name: string; before: string; on: boolean; after: string }[] = [
      {
        name: "block, false to true",
        before: "version: 1\ntasks:\n  enabled: false\n",
        on: true,
        after: "version: 1\ntasks:\n  enabled: true\n",
      },
      {
        name: "block, true to false, keys after",
        before: "tasks:\n  enabled: true\n  adapter: local\nversion: 1\n",
        on: false,
        after: "tasks:\n  enabled: false\n  adapter: local\nversion: 1\n",
      },
      {
        name: "a comment after the value",
        before: "tasks:\n  enabled: true # note: on\n",
        on: false,
        after: "tasks:\n  enabled: false # note: on\n",
      },
      {
        name: "True",
        before: "tasks:\n  enabled: True\n",
        on: false,
        after: "tasks:\n  enabled: false\n",
      },
      {
        name: "a tag stays, the value changes",
        before: "tasks:\n  enabled: !!bool true\n",
        on: false,
        after: "tasks:\n  enabled: !!bool false\n",
      },
      {
        name: "the value on the next line",
        before: "tasks:\n  enabled:\n    true\n  adapter: local\n",
        on: false,
        after: "tasks:\n  enabled:\n    false\n  adapter: local\n",
      },
      {
        name: "flow mapping",
        before: "tasks: { enabled: false, adapter: local }\n",
        on: true,
        after: "tasks: { enabled: true, adapter: local }\n",
      },
      {
        name: "flow mapping on several lines",
        before: "tasks: {\n  adapter: local,\n  enabled: false\n}\n",
        on: true,
        after: "tasks: {\n  adapter: local,\n  enabled: true\n}\n",
      },
      {
        name: "CRLF",
        before: "version: 1\r\ntasks:\r\n  enabled: false\r\n",
        on: true,
        after: "version: 1\r\ntasks:\r\n  enabled: true\r\n",
      },
      {
        name: "Cyrillic and emoji before the value: offsets in the string, not in bytes",
        before: "# Задачи 🚀 проекта\ntasks:\n  # заметка 🧪: трекер\n  enabled: false # ещё 🙂\n",
        on: true,
        after: "# Задачи 🚀 проекта\ntasks:\n  # заметка 🧪: трекер\n  enabled: true # ещё 🙂\n",
      },
      {
        name: "other enabled keys come first and stay",
        before: [
          "serve:",
          "  enabled: false",
          "history:",
          "  output:",
          "    enabled: false",
          "tasks:",
          "  adapters:",
          "    local:",
          "      enabled: false",
          "      tasks:",
          "        enabled: false",
          "      note: |",
          "        tasks:",
          "          enabled: false",
          "  on_run:",
          "    mode: auto",
          "  enabled: false",
          "",
        ].join("\n"),
        on: true,
        after: [
          "serve:",
          "  enabled: false",
          "history:",
          "  output:",
          "    enabled: false",
          "tasks:",
          "  adapters:",
          "    local:",
          "      enabled: false",
          "      tasks:",
          "        enabled: false",
          "      note: |",
          "        tasks:",
          "          enabled: false",
          "  on_run:",
          "    mode: auto",
          "  enabled: true",
          "",
        ].join("\n"),
      },
      {
        name: "no enabled in the block: one line at the block's indent, before what trails it",
        before:
          "version: 1\ntasks:\n  adapter: local\n  timeout_s: 30\n\n# serve below\nserve:\n  enabled: false\n",
        on: true,
        after:
          "version: 1\ntasks:\n  adapter: local\n  timeout_s: 30\n  enabled: true\n\n# serve below\nserve:\n  enabled: false\n",
      },
      {
        name: "no enabled, a nested block last, a comment at a lower indent",
        before:
          "tasks:\n    adapters:\n        local:\n            prefix: KDL\n# the end of tasks\nversion: 1\n",
        on: true,
        after:
          "tasks:\n    adapters:\n        local:\n            prefix: KDL\n    enabled: true\n# the end of tasks\nversion: 1\n",
      },
      {
        name: "no enabled, the block ends the file without a line break",
        before: "tasks:\n  adapter: local",
        on: true,
        after: "tasks:\n  adapter: local\n  enabled: true",
      },
      {
        name: "no enabled, CRLF",
        before: "tasks:\r\n  adapter: local\r\nversion: 1\r\n",
        on: true,
        after: "tasks:\r\n  adapter: local\r\n  enabled: true\r\nversion: 1\r\n",
      },
      {
        name: "no tasks: a block at the end",
        before: "version: 1\nserve:\n  enabled: true\n",
        on: true,
        after: "version: 1\nserve:\n  enabled: true\ntasks:\n  enabled: true\n",
      },
      {
        name: "no tasks, no final line break",
        before: "version: 1",
        on: true,
        after: "version: 1\ntasks:\n  enabled: true\n",
      },
      {
        name: "no tasks, CRLF",
        before: "version: 1\r\n",
        on: true,
        after: "version: 1\r\ntasks:\r\n  enabled: true\r\n",
      },
      { name: "empty file", before: "", on: true, after: "tasks:\n  enabled: true\n" },
      {
        name: "comments only, one of them a tasks block",
        before: "# tasks:\n#   enabled: false\n",
        on: true,
        after: "# tasks:\n#   enabled: false\ntasks:\n  enabled: true\n",
      },
    ];
    for (const row of rows) {
      const result = editTasksEnabled(encode(row.before), row.on);
      expect({ name: row.name, ok: result.ok }).toEqual({ name: row.name, ok: true });
      const after = edited(row.before, row.on);
      expect({ name: row.name, after }).toEqual({ name: row.name, after: row.after });
      expect({ name: row.name, data: dataBut(after) }).toEqual({
        name: row.name,
        data: dataBut(row.before),
      });
    }
  });

  test("onboard_settings_edit_keeps_the_bom_and_refuses_what_is_not_utf8", () => {
    const bom = [0xef, 0xbb, 0xbf];
    const withBom = new Uint8Array([...bom, ...encode("tasks:\n  enabled: false\n")]);
    const result = editTasksEnabled(withBom, true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.bytes]).toEqual([...bom, ...encode("tasks:\n  enabled: true\n")]);

    const appended = editTasksEnabled(new Uint8Array([...bom, ...encode("version: 1\n")]), true);
    if (!appended.ok) throw new Error(appended.reason);
    expect([...appended.bytes]).toEqual([
      ...bom,
      ...encode("version: 1\ntasks:\n  enabled: true\n"),
    ]);

    const broken = new Uint8Array([
      ...encode("# caf"),
      0xe9,
      ...encode("\ntasks:\n  enabled: false\n"),
    ]);
    expect(refusal(broken, true)).toContain("UTF-8");
  });

  test("onboard_settings_edit_writes_nothing_when_the_value_is_already_so", () => {
    for (const [text, on] of [
      ["tasks:\n  enabled: true\n", true],
      ["tasks:\n  enabled: false\n", false],
      ["version: 1\n", false],
      ["", false],
      ["tasks:\n  adapter: local\n", false],
      ["tasks: { adapter: local }\n", false],
    ] as const) {
      const bytes = encode(text);
      const result = editTasksEnabled(bytes, on);
      if (!result.ok) throw new Error(result.reason);
      expect(result.changed).toBe(false);
      expect(result.bytes).toBe(bytes);
      expect(result.config.tasks.enabled).toBe(on);
    }
  });

  test("onboard_settings_edit_refuses_shapes_it_cannot_edit_in_place", () => {
    // `only`: refused when asked to turn tasks on; off is what an absent enabled already means.
    const rows: { text: string; reason: string; only?: true }[] = [
      { text: "tasks:\n  enabled: false\ntasks:\n  adapter: local\n", reason: "does not load" },
      { text: "tasks:\n  enabled: false\n  enabled: false\n", reason: "does not load" },
      { text: "tasks:\n  enabled: &t false\n", reason: "anchor" },
      { text: "tasks: &t\n  enabled: false\n", reason: "anchor" },
      { text: "tasks:\n  &k enabled: false\n", reason: "anchor" },
      {
        text: "history:\n  prompts:\n    enabled: &off false\ntasks:\n  enabled: *off\n",
        reason: "anchor",
      },
      {
        text: "tasks:\n  adapters: &a\n    local: {}\n  enabled: false\n",
        reason: "anchor",
      },
      { text: "tasks: true\n", reason: "does not load" },
      { text: "tasks: null\n", reason: "does not load" },
      { text: "tasks:\n", reason: "does not load" },
      { text: "tasks: { adapter: local }\n", reason: "without enabled", only: true },
      { text: "tasks: {\n  adapter: local\n}\n", reason: "without enabled", only: true },
      { text: '"tasks":\n  enabled: false\n', reason: "quoted" },
      { text: "'tasks':\n  enabled: false\n", reason: "quoted" },
      { text: "tasks :\n  enabled: false\n", reason: "quoted" },
      { text: '"tasks": { enabled: false }\n', reason: "quoted" },
      { text: 'tasks:\n  "enabled": false\n', reason: "quoted" },
      { text: "tasks:\n  enabled : false\n", reason: "quoted" },
      { text: "tasks:\n  !!str enabled: false\n", reason: "quoted" },
      { text: "---\ntasks:\n  enabled: false\n", reason: "document marker" },
      { text: "tasks:\n  enabled: false\n...\n", reason: "document marker" },
      { text: "version: 1\n---\nversion: 1\n", reason: "document marker" },
      { text: "%YAML 1.1\n---\ntasks:\n  enabled: yes\n", reason: "document marker" },
      { text: "{ version: 1, tasks: { enabled: false } }\n", reason: "top level" },
      { text: "{ version: 1 }\n", reason: "top level" },
      { text: "tasks:\n  enabled: false\nnot_a_key: 1\n", reason: "does not load" },
      { text: 'tasks:\n  enabled: "yes"\n', reason: "does not load" },
      { text: "tasks:\n  enabled:\n", reason: "does not load" },
      { text: "tasks:\n  enabled: [\n", reason: "does not load" },
    ];
    for (const row of rows) {
      for (const on of row.only ? [true] : [true, false]) {
        const reason = refusal(row.text, on);
        expect({ text: row.text, reason }).toEqual({
          text: row.text,
          reason: expect.stringContaining(row.reason),
        });
        // Plain kodel words: the file's contents are never quoted back.
        expect(reason).not.toContain("enabled:");
      }
    }
  });
});

describe("onboard settings: real configs", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "kodel-config-edit-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("onboard_settings_edit_over_real_configs_stays_in_one_value", async () => {
    const own = await readFile(
      join(import.meta.dir, "..", "..", "..", ".kodel", CONFIG_FILE),
      "utf8",
    );
    const docs: string[] = [
      // docs/tasks.md
      [
        "tasks:",
        "  enabled: true          # default false",
        "  adapter: local         # the kind of adapter; default local",
        "  timeout_s: 30          # how long one call of the adapter may take; default 30",
        "  on_run:",
        "    mode: auto           # what the engine does to the task of a run: auto | ask | disabled; default auto",
        "  adapters:              # the settings of each adapter, one block per kind",
        "    local:",
        "      prefix: KDL        # 2-10 capital letters or digits; default TASK",
        "",
      ].join("\n"),
      // docs/serve.md and docs/decisions.md, with docs/history.md's storage lines
      [
        "storage: home",
        "project_id: etude-k3f9a2x1",
        "serve:",
        "  enabled: true            # default false: the daemon runs idle and says so",
        "  max_workers: 2           # 1..64, default 1: agents that are working",
        "  max_runs: 4              # 1..64, default 1: open runs that have a worker",
        "  stalled_after_s: 1800    # 0..86400, default 1800; 0: never",
        "  start:                   # absent or []: starts nothing, only resumes and watches",
        "    - pipeline: dev        # the first rule whose match fits a task wins",
        "      match:               # every key optional; an empty match is every `todo` task you approved",
        "        status: [todo]             # exact status names",
        "        priority: [urgent, high]   # any of",
        "        parent: TASK-AB12          # direct children only",
        "        approval: required         # default; `any` also takes a task that waits for `kodel task approve`",
        "decisions:",
        "  dialog: false            # the form in the coding agent's own interface",
        "  agent:",
        "    gate: false            # the agent may approve or reject a gate when the person tells it to",
        "    pipeline_change: false # the agent may accept a change of a run's pipeline when told to",
        "    start_task: false      # a manager may start a task's run and agent when told to",
        "",
      ].join("\n"),
      // docs/history.md and docs/mcp-roles.md
      [
        "history:",
        "  agent_log:",
        "    enabled: true        # false stores nothing",
        "    mode: full",
        "    preview_chars: 4000",
        "  tool_calls:",
        "    enabled: true       # false writes nothing and does not read the agent's log",
        "    preview_chars: 200",
        "mcp:",
        "  roles:",
        "    worker:",
        "      remove: [pipeline_plan]",
        "    manager:",
        "      add: [pipeline_start, pipeline_next_step]",
        "      remove: [history_stats]",
      ].join("\n"),
    ];
    const configs = [
      own,
      initConfig(false, false),
      initConfig(true, false),
      initConfig(false, true),
      initConfig(true, true),
      ...docs,
    ];
    for (const text of configs) {
      for (const on of [true, false]) {
        const first = editTasksEnabled(encode(text), on);
        if (!first.ok) throw new Error(`${first.reason}: ${text}`);
        const once = decode(first.bytes);
        if (first.changed) expectOneValue(text, once);
        else expect(once).toBe(text);
        // Back again: the toggle is undone, or leaves the one inserted line.
        const back = editTasksEnabled(first.bytes, !on);
        if (!back.ok) throw new Error(back.reason);
        const twice = decode(back.bytes);
        expectOneValue(text, twice);
        expect(dataBut(twice)).toEqual(dataBut(text));

        // What the loader reads from the file is what the edit returned.
        await mkdir(join(dir, String(on)), { recursive: true });
        await writeFile(join(dir, String(on), CONFIG_FILE), first.bytes);
        expect(await loadConfig(join(dir, String(on)))).toEqual(first.config);
      }
    }
    expect(edited(initConfig(false, true), true)).toBe(initConfig(true, true));
    expect(edited(initConfig(true, false), false)).toBe(initConfig(false, false));
  });

  test("onboard_settings_refuses_when_anything_but_the_value_would_change", async () => {
    // An anchor on the value shared with another block: the value would change the other block too.
    const shared = "tasks:\n  enabled: &t false\ndecisions:\n  agent:\n    gate: *t\n";
    expect(refusal(shared, true)).toContain("anchor");
    // The guard alone refuses the same edit made by cutting the text, as a careless edit would.
    const cut = shared.replace("&t false", "&t true");
    const guarded = verifyTasksEdit(shared, cut, true);
    expect(guarded.ok).toBe(false);
    if (!guarded.ok) expect(guarded.reason).toContain("more of the config");
    // A cut in the wrong place (the first enabled of the file), and a document written anew.
    const two = "serve:\n  enabled: false\ntasks:\n  enabled: false # keep\n";
    expect(verifyTasksEdit(two, two.replace("enabled: false", "enabled: true"), true).ok).toBe(
      false,
    );
    expect(
      verifyTasksEdit(two, "serve:\n  enabled: false\ntasks:\n  enabled: false\n", true).ok,
    ).toBe(false);
    // A value that does not read as asked, and text that is no longer a config.
    const notSet = verifyTasksEdit(two, two, true);
    expect(notSet.ok).toBe(false);
    expect(verifyTasksEdit(two, `${two}tasks: 1\n`, true).ok).toBe(false);
    // The right cut passes, and its config is the loader's.
    const right = verifyTasksEdit(
      two,
      "serve:\n  enabled: false\ntasks:\n  enabled: true # keep\n",
      true,
    );
    if (!right.ok) throw new Error(right.reason);
    expect(right.config.tasks.enabled).toBe(true);
    expect(right.config.serve.enabled).toBe(false);

    // A file that already fails the schema is refused and left as it was.
    for (const broken of [
      "tasks:\n  enabled: false\nunknown_key: 1\n",
      "tasks:\n",
      'tasks:\n  enabled: "yes"\n',
      "storage: { home: 1 }\n",
    ]) {
      expect(refusal(broken, true)).toContain("does not load");
    }

    // The parsed configs before and after are equal but for tasks.enabled.
    const rich = [
      "version: 1",
      "storage: home",
      "project_id: etude-k3f9a2x1",
      "tasks:",
      "  adapter: local",
      "  adapters:",
      "    local:",
      "      prefix: KDL",
      "decisions:",
      "  agent:",
      "    start_task: true",
      "serve:",
      "  enabled: true",
      "",
    ].join("\n");
    const before = parseConfigText(rich);
    const after = editTasksEnabled(encode(rich), true);
    if (!after.ok) throw new Error(after.reason);
    expect(after.config).toEqual({ ...before, tasks: { ...before.tasks, enabled: true } });
  });

  test("onboard_settings_parse_config_text_is_what_load_config_reads", async () => {
    const texts = [
      "",
      "# nothing\n",
      initConfig(true, true),
      "version: 1\nworktree:\n  mode: off\nhistory:\n  output:\n    enabled: false\n",
    ];
    for (const text of texts) {
      await writeFile(join(dir, CONFIG_FILE), text);
      expect(parseConfigText(text)).toEqual(await loadConfig(dir));
    }
    // The same refusal, with the file named only by the loader.
    for (const text of ["not_a_key: 1\n", "tasks:\n  enabled: [\n", "version: 99\n"]) {
      await writeFile(join(dir, CONFIG_FILE), text);
      let loaded: unknown;
      try {
        await loadConfig(dir);
      } catch (error) {
        loaded = error;
      }
      let parsed: unknown;
      try {
        parseConfigText(text);
      } catch (error) {
        parsed = error;
      }
      expect(loaded).toBeInstanceOf(KodelError);
      expect(parsed).toBeInstanceOf(KodelError);
      const file = join(dir, CONFIG_FILE);
      expect((loaded as KodelError).code).toBe((parsed as KodelError).code);
      expect((loaded as KodelError).message).toBe(`${file}: ${(parsed as KodelError).message}`);
      expect((parsed as KodelError).message).not.toContain(file);
    }
  });
});
