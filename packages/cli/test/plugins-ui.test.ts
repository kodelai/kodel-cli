/** TASK-PC62: the plugins section of a project's settings works out its form without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { PluginOptionsSchema, ProjectSettings } from "@kodel-ai/node-client";
import { optionsFromInputs, optionText, summaryLines } from "../../ui/src/plugins-model";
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
            pass_env: ["GITHUB_TOKEN"],
          },
        ],
        default_create: "local",
      },
      agents: { max_runs: 1, max_parallel: 8 },
    };
    const patch = patchOf(saved, { ...draftOf(saved), prefix: "KDL" });
    expect(patch.tasks?.sources?.[1]).toMatchObject({
      from: "git:x#y",
      pass_env: ["GITHUB_TOKEN"],
    });
  });
});
