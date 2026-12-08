/** TASK-PC62: the plugins section of a project's settings works out its form without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { PluginOptionsSchema, PluginView, ProjectSettings } from "@kodel-ai/node-client";
import {
  agentMay,
  agentPolicy,
  optionLabel,
  optionsFromInputs,
  optionText,
  problemText,
  readOnly,
  sourceBadge,
  sourceOrigin,
  sourceTitle,
  summaryLines,
} from "../../ui/src/plugins-model";
import { draftOf, patchOf } from "../../ui/src/settings-model";

const schema: PluginOptionsSchema = {
  type: "object",
  properties: {
    base_url: { type: "string" },
    components: { type: "array", items: { type: "string" } },
    limit: { type: "integer" },
    strict: { type: "boolean" },
  },
  required: ["base_url"],
};

describe("plugins in the window", () => {
  test("pc62_options_form_types_values_by_the_schema", () => {
    expect(
      optionsFromInputs(
        schema,
        { base_url: " https://x ", components: "Backend, API,", limit: "20" },
        { strict: true },
      ),
    ).toEqual({ base_url: "https://x", components: ["Backend", "API"], limit: 20, strict: true });
    expect(optionsFromInputs(schema, { limit: "" }, {})).toEqual({});
    expect(optionText(["a", "b"])).toBe("a, b");
  });

  test("pc62_summary_lines_name_what_the_plugin_reads_and_receives", () => {
    const lines = Object.fromEntries(
      summaryLines({
        plugin: "acme",
        version: "0.1.0",
        from: "git:x#y",
        surfaces: ["tasks"],
        capabilities: ["comments"],
        reads: ["ACME_TOKEN"],
        talks_to: ["tracker.example.com"],
        receives: ["run ids"],
        options: { space: "ENG" },
        source: { prefix: "ACM", create: "off" },
        hashes: { tree: "a".repeat(64), manifest: "b".repeat(64), config: "c".repeat(64) },
        files: 2,
        bytes: 2048,
      }),
    );
    expect(lines.Reads).toBe("ACME_TOKEN");
    expect(lines["Talks to"]).toBe("tracker.example.com");
    expect(lines.Source).toBe("prefix: ACM · create: off");
  });

  test("pc62_saving_settings_keeps_a_plugin_source_whole", () => {
    const saved: ProjectSettings = {
      tasks: {
        store: "home",
        sources: [
          { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
          {
            kind: "plugin:acme",
            name: "acme",
            prefix: "ACM",
            options: { space: "ENG" },
            create: "off",
            transition: "off",
            from: "git:x#y",
          },
        ],
        default_create: "local",
      },
      agents: { max_runs: 1, max_parallel: 8 },
      pipelines: { store: "home" as const, chosen: false },
    };
    const patch = patchOf(saved, { ...draftOf(saved), prefix: "KDL" });
    expect(patch.tasks?.sources?.[1]).toMatchObject({ from: "git:x#y" });
  });
});

describe("ui_rules task source cards", () => {
  const github = {
    id: "github",
    source: "github",
    from: "builtin:github",
    state: "trusted",
  } as PluginView;
  const acme = {
    id: "acme",
    source: "acme",
    from: "git:https://git.example.com/tools/acme.git//plugin#4f2a9c1e0b7d",
    state: "untrusted",
    summary: { version: "1.2.0", source: { prefix: "ACM" } },
  } as unknown as PluginView;

  test("ui_rules_option_keys_read_as_words", () => {
    expect(optionLabel("api_url")).toBe("API URL");
    expect(optionLabel("web_host")).toBe("Web host");
    expect(optionLabel("closedStates")).toBe("Closed states");
  });

  test("ui_rules_a_source_is_named_and_placed_in_words", () => {
    expect(sourceTitle({ name: "local", kind: "local" })).toBe("Kodel tasks");
    expect(sourceTitle({ name: "github", kind: "plugin:github" }, github)).toBe("GitHub issues");
    expect(sourceTitle({ name: "acme", kind: "plugin:acme" }, acme)).toBe("acme");
    expect(sourceOrigin({ name: "acme", kind: "plugin:acme" }, acme)).toBe(
      "Plugin acme 1.2.0 from https://git.example.com/tools/acme.git at 4f2a9c1 · keys ACM-12",
    );
  });

  test("ui_rules_the_badge_says_whether_it_works", () => {
    expect(sourceBadge(undefined, undefined).tone).toBe("ok");
    expect(sourceBadge(acme, undefined)).toEqual({ text: "Off · needs your review", tone: "wait" });
    expect(
      sourceBadge(github, {
        id: "github",
        source: "github",
        state: "trusted",
        ok: false,
        problems: [{ kind: "verify", message: "401" }],
      }).tone,
    ).toBe("bad");
  });

  test("ui_rules_a_refused_github_sign_in_reads_as_what_to_do", () => {
    expect(
      problemText(
        "GitHub answered 401 to GET /repos/a/b: Bad credentials; the node's GitHub sign-in is not accepted: connect GitHub again",
      ),
    ).toMatch(/^GitHub no longer accepts the node's sign-in/);
    expect(problemText("the space is not found")).toBe("the space is not found");
  });

  test("ui_rules_a_right_is_what_the_agent_may_and_read_only_locks_both", () => {
    expect(agentMay("agent")).toBe(true);
    expect(agentMay("person")).toBe(false);
    expect(agentMay("off")).toBe(false);
    expect(agentPolicy(true)).toBe("agent");
    expect(agentPolicy(false)).toBe("person");
    expect(readOnly("off", "off")).toBe(true);
    expect(readOnly("off", "person")).toBe(false);
  });
});
