import { describe, expect, test } from "bun:test";
import { KodelError } from "../src";
import {
  canonicalConfig,
  changedParts,
  checkApi,
  checkOptionsSchema,
  parseFrom,
  parseManifest,
  parsePluginLine,
  parseTrustRecord,
  pluginIdOf,
  trustSummary,
  validateOptions,
} from "../src/plugins";

const tracker = {
  id: "acme-tracker",
  version: "0.1.0",
  api: 1,
  entry: "plugin.ts",
  env: ["ACME_TOKEN"],
  network: ["tracker.example.com"],
  options: {
    type: "object",
    properties: {
      base_url: { type: "string", format: "url" },
      token_env: { type: "string", format: "env-name" },
      components: { type: "array", items: { type: "string" }, maxItems: 5 },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    },
    required: ["base_url", "token_env"],
  },
  tasks: {
    capabilities: {
      subtasks: true,
      runs: "attach",
      comment: "append",
      fields: true,
      priority: true,
      types: true,
    },
  },
};

const codeOf = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof KodelError ? e.code : "other";
  }
  return undefined;
};

const issuesOf = (f: () => unknown): string[] => {
  try {
    f();
  } catch (e) {
    return ((e as KodelError).details?.issues as string[]) ?? [];
  }
  return [];
};

describe("plugin manifest", () => {
  test("pc62_tracker_manifest_parses", () => {
    const m = parseManifest(JSON.stringify(tracker));
    expect(m.id).toBe("acme-tracker");
    expect(m.tasks?.capabilities.runs).toBe("attach");
    expect(m.env).toEqual(["ACME_TOKEN"]);
  });

  test("pc62_unbuilt_surface_refused_naming_it", () => {
    for (const surface of ["ui", "tools", "events"]) {
      const issues = issuesOf(() => parseManifest(JSON.stringify({ ...tracker, [surface]: {} })));
      expect(issues.some((i) => i.includes(`"${surface}" is not supported`))).toBe(true);
    }
  });

  test("pc62_unknown_key_refused", () => {
    expect(codeOf(() => parseManifest(JSON.stringify({ ...tracker, hooks: [] })))).toBe(
      "PLUGIN_INVALID",
    );
  });

  test("pc62_entry_must_stay_inside_the_folder", () => {
    for (const entry of ["../x.ts", "/abs.ts", "a/../../b.ts", "a\\b.ts", "plugin.py"]) {
      expect(codeOf(() => parseManifest(JSON.stringify({ ...tracker, entry })))).toBe(
        "PLUGIN_INVALID",
      );
    }
  });

  test("pc62_kodel_variables_cannot_be_declared", () => {
    expect(
      issuesOf(() => parseManifest(JSON.stringify({ ...tracker, env: ["KODEL_STATE_DIR"] })))[0],
    ).toContain("Kodel's own");
  });

  test("pc62_api_outside_range_refused_with_both_versions", () => {
    const m = parseManifest(JSON.stringify({ ...tracker, api: 2 }));
    try {
      checkApi(m);
      throw new Error("not refused");
    } catch (e) {
      expect((e as KodelError).code).toBe("PLUGIN_API_UNSUPPORTED");
      expect((e as KodelError).message).toContain("api 2");
      expect((e as KodelError).message).toContain("supports 1");
    }
  });

  test("pc62_plugin_kind_round_trip", () => {
    expect(pluginIdOf("plugin:acme-tracker")).toBe("acme-tracker");
    expect(pluginIdOf("local")).toBeUndefined();
    expect(pluginIdOf("plugin:Bad")).toBeUndefined();
  });
});

describe("options schema subset", () => {
  test("pc62_schema_outside_subset_refused", () => {
    expect(
      checkOptionsSchema({ type: "object", properties: { a: { type: "object" } } }),
    ).not.toEqual([]);
    expect(
      checkOptionsSchema({ type: "object", properties: { a: { type: "string", oneOf: [] } } })[0],
    ).toContain('"oneOf"');
    expect(checkOptionsSchema(tracker.options)).toEqual([]);
  });

  test("pc62_options_checked_against_schema", () => {
    const m = parseManifest(JSON.stringify(tracker));
    const ok = validateOptions(m.options, {
      base_url: "https://x.example.com/api",
      token_env: "ACME_TOKEN",
    });
    expect(ok).toEqual({
      ok: true,
      options: { base_url: "https://x.example.com/api", token_env: "ACME_TOKEN", limit: 50 },
    });
    const bad = validateOptions(m.options, {
      base_url: "nope",
      token_env: "lower",
      extra: 1,
      limit: 1000,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues.length).toBe(4);
    const missing = validateOptions(m.options, {});
    expect(missing.ok).toBe(false);
  });
});

describe("plugin sources", () => {
  test("pc62_git_source_pins_commit", () => {
    expect(
      parseFrom("git:https://git.example.com/t/p.git#4f2c9e1000000000000000000000000000000000"),
    ).toEqual({
      kind: "git",
      url: "https://git.example.com/t/p.git",
      commit: "4f2c9e1000000000000000000000000000000000",
    });
    expect(
      parseFrom(
        "git:git@git.example.com:t/p.git//plugins/tracker#4f2c9e1aa0000000000000000000000000000000",
      ),
    ).toMatchObject({
      subdir: "plugins/tracker",
    });
    expect(codeOf(() => parseFrom("git:https://git.example.com/t/p.git#main"))).toBe(
      "CONFIG_INVALID",
    );
    expect(
      codeOf(() =>
        parseFrom(
          "git:https://me:tok@git.example.com/p.git#4f2c9e1000000000000000000000000000000000",
        ),
      ),
    ).toBe("CONFIG_INVALID");
    expect(
      codeOf(() =>
        parseFrom(
          "git:https://git.example.com/p.git//../x#4f2c9e1000000000000000000000000000000000",
        ),
      ),
    ).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseFrom("relative/folder"))).toBe("CONFIG_INVALID");
    expect(parseFrom("~/.kodel/plugins/local/x")).toEqual({
      kind: "folder",
      path: "~/.kodel/plugins/local/x",
    });
  });
});

describe("trust record", () => {
  const h = (c: string) => c.repeat(64);
  const record = {
    v: 1,
    project: "p1",
    plugin: "acme-tracker",
    trusted_at: "2026-12-05T00:00:00.000Z",
    via: { kind: "device", device: "d_1" },
    hashes: { tree: h("a"), manifest: h("b"), config: h("c") },
    version: "0.1.0",
    from: "git:https://x/p.git#4f2c9e1",
  };

  test("pc62_trust_record_round_trip_and_newer_refused", () => {
    expect(parseTrustRecord(JSON.stringify(record))).toEqual(record as never);
    expect(codeOf(() => parseTrustRecord(JSON.stringify({ ...record, v: 2 })))).toBe(
      "UNSUPPORTED_FORMAT",
    );
    expect(codeOf(() => parseTrustRecord(JSON.stringify({ ...record, extra: 1 })))).toBe(
      "UNSUPPORTED_FORMAT",
    );
  });

  test("pc62_changed_parts_named", () => {
    const r = parseTrustRecord(JSON.stringify(record));
    expect(changedParts(r, { tree: h("a"), manifest: h("b"), config: h("c") })).toEqual([]);
    expect(changedParts(r, { tree: h("d"), manifest: h("b"), config: h("e") })).toEqual([
      "code",
      "config",
    ]);
  });

  test("pc62_config_canonical_regardless_of_key_order", () => {
    expect(canonicalConfig({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalConfig({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  test("pc62_summary_lists_what_the_plugin_reads_and_receives", () => {
    const s = trustSummary({
      manifest: parseManifest(JSON.stringify(tracker)),
      from: "x",
      options: {},
      source: {},
      hashes: { tree: h("a"), manifest: h("b"), config: h("c") },
      files: 2,
      bytes: 10,
    });
    expect(s.reads).toEqual(["ACME_TOKEN"]);
    expect(s.surfaces).toEqual(["tasks"]);
    expect(s.capabilities).toContain("runs (attach)");
  });
});

describe("protocol lines", () => {
  test("pc62_non_protocol_line_is_refused", () => {
    expect(parsePluginLine("hello")).toBeUndefined();
    expect(parsePluginLine(JSON.stringify({ id: 1, result: 2 }))).toBeUndefined();
    expect(parsePluginLine(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: null,
    });
    const err = parsePluginLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32000, message: "no", data: { code: "TASK_AUTH_FAILED" } },
      }),
    );
    expect(err).toMatchObject({ error: { data: { code: "TASK_AUTH_FAILED" } } });
  });
});

describe("the node's sign-ins a plugin asks for", () => {
  const h = (c: string) => c.repeat(64);
  test("ghlive_manifest_declares_credentials", () => {
    expect(parseManifest(JSON.stringify(tracker)).credentials).toEqual([]);
    const m = parseManifest(JSON.stringify({ ...tracker, credentials: ["github"] }));
    expect(m.credentials).toEqual(["github"]);
    const s = trustSummary({
      manifest: m,
      from: "x",
      options: {},
      source: {},
      hashes: { tree: h("a"), manifest: h("b"), config: h("c") },
      files: 1,
      bytes: 1,
    });
    expect(s.credentials).toEqual(["github"]);
  });

  test("ghlive_unknown_credential_is_refused", () => {
    for (const credentials of [["gitlab"], ["github", "github"], "github"]) {
      let e: unknown;
      try {
        parseManifest(JSON.stringify({ ...tracker, credentials }));
      } catch (err) {
        e = err;
      }
      expect((e as KodelError).code).toBe("PLUGIN_INVALID");
    }
  });

  test("ghlive_plugin_call_to_kodel_is_parsed_apart_from_answers", () => {
    expect(
      parsePluginLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "h1",
          method: "host.credential",
          params: { name: "github" },
        }),
      ),
    ).toEqual({ jsonrpc: "2.0", id: "h1", method: "host.credential", params: { name: "github" } });
    // A string id with no method is not a message.
    expect(
      parsePluginLine(JSON.stringify({ jsonrpc: "2.0", id: "h1", result: 1 })),
    ).toBeUndefined();
    expect(parsePluginLine(JSON.stringify({ jsonrpc: "2.0", id: 3, result: 1 }))).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: 1,
    });
  });
});
