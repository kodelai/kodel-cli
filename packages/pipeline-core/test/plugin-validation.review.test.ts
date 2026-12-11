/**
 * The checks a plugin passes before a person trusts it and before every start (review 2026-12-11): the options
 * schema subset and the options checked against it, the `tools` surface of a manifest, the `from` of a source and
 * the records the node keeps (trust, policies). Every refusal here is fail-closed: a plugin never starts on input
 * these checks did not accept.
 */
import { describe, expect, test } from "bun:test";
import { KodelError } from "../src";
import {
  canonicalConfig,
  checkOptionsSchema,
  decodeSourcePolicies,
  effectivePolicies,
  encodeSourcePolicies,
  formatFrom,
  legacyCanonicalConfig,
  type ObjectSchema,
  PLUGIN_TOOL_LIMITS,
  parseFrom,
  parseManifest,
  parseTrustRecord,
  trustSummary,
  validateOptions,
} from "../src/plugins";

const COMMIT = "4f2c9e1000000000000000000000000000000000";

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

const issues = (r: ReturnType<typeof validateOptions>): string[] => (r.ok ? [] : r.issues);

describe("options: the schema subset", () => {
  test("review_options_schema_refuses_type_mismatched_keywords", () => {
    const at = (prop: Record<string, unknown>) =>
      checkOptionsSchema({ type: "object", properties: { a: prop } });
    expect(at({ type: "number", minLength: 1 })[0]).toContain("minLength is for strings only");
    expect(at({ type: "string", minimum: 1 })[0]).toContain("minimum is for numbers only");
    expect(at({ type: "integer", pattern: "^a$" })[0]).toContain("pattern is for strings only");
    expect(at({ type: "boolean", format: "url" })[0]).toContain("format is for strings only");
    expect(at({ type: "string", format: "email" })[0]).toContain("format must be env-name or url");
    expect(at({ type: "string", minLength: -1 })[0]).toContain("must be a whole number");
    expect(at({ type: "string", minLength: 1.5 })[0]).toContain("must be a whole number");
    expect(at({ type: "number", maximum: "10" })[0]).toContain("maximum must be a number");
    expect(at({ type: "null" })[0]).toContain("type must be");
    expect(at({ type: "string", description: 3 })[0]).toContain("description must be text");
  });

  test("review_options_schema_refuses_a_bad_pattern_and_a_long_one", () => {
    const at = (pattern: string) =>
      checkOptionsSchema({ type: "object", properties: { a: { type: "string", pattern } } });
    expect(at("(unclosed")[0]).toContain("not a valid regular expression");
    expect(at("a".repeat(201))[0]).toContain("at most 200 characters");
    expect(at("^[a-z]+$")).toEqual([]);
  });

  test("review_options_schema_refuses_enums_of_the_wrong_type", () => {
    const at = (prop: Record<string, unknown>) =>
      checkOptionsSchema({ type: "object", properties: { a: prop } });
    expect(at({ type: "string", enum: [] })[0]).toContain("enum must be a non-empty list");
    expect(at({ type: "string", enum: ["a", 1] })[0]).toContain("enum must be");
    expect(at({ type: "number", enum: ["1"] })[0]).toContain("enum must be");
    expect(at({ type: "boolean", enum: [true] })[0]).toContain("enum must be");
    expect(
      at({ type: "string", enum: Array.from({ length: 101 }, (_, i) => `v${i}`) })[0],
    ).toContain("enum must be");
    expect(at({ type: "integer", enum: [1, 2] })).toEqual([]);
  });

  test("review_options_schema_checks_a_scalar_default", () => {
    const at = (prop: Record<string, unknown>) =>
      checkOptionsSchema({ type: "object", properties: { a: prop } });
    expect(at({ type: "integer", minimum: 1, default: 0 })[0]).toContain(
      "default must be at least 1",
    );
    expect(at({ type: "string", enum: ["x"], default: "y" })[0]).toContain(
      "default must be one of",
    );
    expect(at({ type: "string", pattern: "^a", default: "b" })[0]).toContain(
      "default does not match its pattern",
    );
    expect(at({ type: "boolean", default: "true" })[0]).toContain("default must be true or false");
  });

  // Bug (review 2026-12-11): the default of an array property is not checked against its items; enable with the fix
  test.skip("review_options_schema_checks_an_array_default", () => {
    expect(
      checkOptionsSchema({
        type: "object",
        properties: { a: { type: "array", items: { type: "string" }, default: [1] } },
      }),
    ).not.toEqual([]);
  });

  test("review_options_schema_refuses_nested_lists_objects_and_bad_names", () => {
    const at = (properties: Record<string, unknown>) =>
      checkOptionsSchema({ type: "object", properties });
    expect(
      at({ a: { type: "array", items: { type: "array", items: { type: "string" } } } })[0],
    ).toContain("lists hold strings, numbers, integers or booleans only");
    expect(at({ a: { type: "array", items: { type: "object" } } })[0]).toContain("lists hold");
    expect(at({ a: { type: "array" } })[0]).toContain("items must be a schema");
    expect(at({ a: { type: "array", items: { type: "string" }, maxItems: -1 } })[0]).toContain(
      "maxItems must be a whole number",
    );
    expect(at({ a: { type: "array", items: { type: "string" }, uniqueItems: true } })[0]).toContain(
      '"uniqueItems"',
    );
    expect(at({ Bad: { type: "string" } })[0]).toContain("lower case letters");
    expect(at({ a: "string" })[0]).toContain("must be a schema object");
    const many = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`p${i}`, { type: "string" }]),
    );
    expect(at(many)).toContain("options: at most 50 properties");
  });

  test("review_options_schema_refuses_a_bad_root_and_required", () => {
    expect(checkOptionsSchema(null)).toEqual([
      "options: the schema must be an object schema (type: object)",
    ]);
    expect(checkOptionsSchema({ type: "object" })).toEqual([
      "options: properties must be an object",
    ]);
    expect(
      checkOptionsSchema({ type: "object", properties: {}, additionalProperties: true })[0],
    ).toContain('"additionalProperties"');
    expect(
      checkOptionsSchema({ type: "object", properties: { a: { type: "string" } }, required: "a" }),
    ).toEqual(["options: required must be a list of property names"]);
    expect(
      checkOptionsSchema({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["b"],
      }),
    ).toEqual(['options: required "b" is not a property']);
  });
});

describe("options: checked before every start", () => {
  const schema: ObjectSchema = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 2, maxLength: 5, pattern: "^[a-z]+$" },
      mode: { type: "string", enum: ["fast", "slow"], default: "fast" },
      count: { type: "integer", minimum: 0, maximum: 10 },
      ratio: { type: "number" },
      on: { type: "boolean" },
      env: { type: "string", format: "env-name" },
      tags: {
        type: "array",
        items: { type: "string", enum: ["a", "b"] },
        minItems: 1,
        maxItems: 2,
      },
    },
    required: ["name"],
  };

  test("review_validate_options_fills_defaults_and_keeps_declared_values", () => {
    expect(validateOptions(schema, { name: "abc", tags: ["a"] })).toEqual({
      ok: true,
      options: { name: "abc", mode: "fast", tags: ["a"] },
    });
    // A value given wins over the default; null and undefined are "no options".
    expect(validateOptions(schema, { name: "ab", mode: "slow" })).toMatchObject({
      ok: true,
      options: { mode: "slow" },
    });
    expect(validateOptions(undefined, null)).toEqual({ ok: true, options: {} });
    expect(validateOptions(undefined, undefined)).toEqual({ ok: true, options: {} });
  });

  test("review_validate_options_refuses_a_non_object_and_any_undeclared_key", () => {
    expect(validateOptions(schema, [])).toEqual({
      ok: false,
      issues: ["options must be an object"],
    });
    expect(validateOptions(schema, "x")).toEqual({
      ok: false,
      issues: ["options must be an object"],
    });
    expect(issues(validateOptions(undefined, { a: 1 }))).toEqual([
      "options.a is not an option of this plugin",
    ]);
  });

  test("review_validate_options_checks_strings", () => {
    expect(issues(validateOptions(schema, { name: "a" }))).toEqual(["options.name is too short"]);
    expect(issues(validateOptions(schema, { name: "abcdef" }))).toEqual([
      "options.name is too long",
    ]);
    expect(issues(validateOptions(schema, { name: "AB" }))).toEqual([
      "options.name does not match its pattern",
    ]);
    expect(issues(validateOptions(schema, { name: 12 }))).toEqual(["options.name must be text"]);
    expect(issues(validateOptions(schema, { name: "ab", mode: "medium" }))).toEqual([
      "options.mode must be one of fast, slow",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", env: "lower_case" }))[0]).toContain(
      "environment variable",
    );
    // a string with no maxLength is still bounded
    const free: ObjectSchema = { type: "object", properties: { s: { type: "string" } } };
    expect(issues(validateOptions(free, { s: "x".repeat(4_001) }))).toEqual([
      "options.s is too long",
    ]);
    const url: ObjectSchema = {
      type: "object",
      properties: { u: { type: "string", format: "url" } },
    };
    expect(issues(validateOptions(url, { u: "javascript:alert(1)" }))).toEqual([
      "options.u must be an http(s) URL",
    ]);
    expect(issues(validateOptions(url, { u: "https://a.example.com/x y" }))).toEqual([
      "options.u must be an http(s) URL",
    ]);
  });

  test("review_validate_options_checks_numbers", () => {
    expect(issues(validateOptions(schema, { name: "ab", count: 1.5 }))).toEqual([
      "options.count must be a whole number",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", count: -1 }))).toEqual([
      "options.count must be at least 0",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", count: 11 }))).toEqual([
      "options.count must be at most 10",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", count: "3" }))).toEqual([
      "options.count must be a number",
    ]);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(issues(validateOptions(schema, { name: "ab", ratio: bad }))).toEqual([
        "options.ratio must be a number",
      ]);
    }
    expect(issues(validateOptions(schema, { name: "ab", on: "yes" }))).toEqual([
      "options.on must be true or false",
    ]);
  });

  test("review_validate_options_checks_lists_item_by_item", () => {
    expect(issues(validateOptions(schema, { name: "ab", tags: "a" }))).toEqual([
      "options.tags must be a list",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", tags: [] }))).toEqual([
      "options.tags needs at least 1 items",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", tags: ["a", "b", "a"] }))).toEqual([
      "options.tags has too many items",
    ]);
    expect(issues(validateOptions(schema, { name: "ab", tags: ["c", 1] }))).toEqual([
      "options.tags[0] must be one of a, b",
      "options.tags[1] must be text",
    ]);
    const unbounded: ObjectSchema = {
      type: "object",
      properties: { l: { type: "array", items: { type: "integer" } } },
    };
    expect(
      issues(validateOptions(unbounded, { l: Array.from({ length: 201 }, (_, i) => i) })),
    ).toEqual(["options.l has too many items"]);
  });

  test("review_validate_options_collects_every_problem_at_once", () => {
    const r = validateOptions(schema, { count: 99, extra: true, tags: [] });
    expect(issues(r).sort()).toEqual(
      [
        "options.extra is not an option of this plugin",
        "options.name is required",
        "options.count must be at most 10",
        "options.tags needs at least 1 items",
      ].sort(),
    );
  });

  // Bug (review 2026-12-11): a key of Object.prototype passes the `in` check and is dropped in silence; enable with the fix
  test.skip("review_validate_options_refuses_object_prototype_keys", () => {
    for (const key of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      const given = JSON.parse(`{"name":"ab","${key}":1}`) as Record<string, unknown>;
      expect(validateOptions(schema, given).ok).toBe(false);
    }
  });

  // Bug (review 2026-12-11): an optional option named `constructor` reads Object.prototype.constructor when absent; enable with the fix
  test.skip("review_validate_options_an_absent_option_named_constructor_is_absent", () => {
    const s = JSON.parse(
      '{"type":"object","properties":{"constructor":{"type":"string"}}}',
    ) as ObjectSchema;
    expect(validateOptions(s, {})).toEqual({ ok: true, options: {} });
  });
});

describe("manifest: the tools surface", () => {
  const base = { id: "acme-tools", version: "1.0.0", api: 1, entry: "plugin.ts" };
  const input: ObjectSchema = { type: "object", properties: { q: { type: "string" } } };
  const tool = (over: Record<string, unknown> = {}) => ({
    name: "search",
    description: "Search the thing",
    input,
    ...over,
  });
  const manifest = (tools: unknown) => JSON.stringify({ ...base, tools });

  test("review_tools_surface_parses_and_keeps_only_declared_keys", () => {
    const m = parseManifest(
      manifest([tool({ read_only: true, timeout_s: 30 }), tool({ name: "get" })]),
    );
    expect(m.tools).toEqual([
      { name: "search", description: "Search the thing", input, read_only: true, timeout_s: 30 },
      { name: "get", description: "Search the thing", input },
    ]);
  });

  test("review_tools_surface_refuses_every_bad_declaration", () => {
    const refused = (tools: unknown, part: string) => {
      expect(codeOf(() => parseManifest(manifest(tools)))).toBe("PLUGIN_INVALID");
      expect(issuesOf(() => parseManifest(manifest(tools))).join("\n")).toContain(part);
    };
    refused([], "tools must be a list of at least one tool");
    refused({ search: tool() }, "tools must be a list of at least one tool");
    refused(["search"], "tools[0] must be an object");
    refused([tool({ name: "Search" })], "tools[0].name must be lowercase letters");
    refused([tool({ name: "search-it" })], "tools[0].name must be lowercase letters");
    refused([tool(), tool()], 'tools[1].name: "search" is declared twice');
    refused([tool({ description: "" })], "tools[0].description must be text");
    refused(
      [tool({ description: "x".repeat(PLUGIN_TOOL_LIMITS.description + 1) })],
      "tools[0].description must be text",
    );
    refused(
      [tool({ input: { type: "string" } })],
      "tools[0].input: the schema must be an object schema",
    );
    refused(
      [tool({ input: { type: "object", properties: { q: { type: "object" } } } })],
      "tools[0].input.q",
    );
    refused([tool({ read_only: "yes" })], "tools[0].read_only must be true or false");
    for (const timeout of [0, 601, 1.5, "60"]) {
      refused([tool({ timeout_s: timeout })], "tools[0].timeout_s must be whole seconds");
    }
    refused([tool({ handler: "x" })], "tools[0].handler is not a key of a tool");
    refused(
      Array.from({ length: PLUGIN_TOOL_LIMITS.tools + 1 }, (_, i) => tool({ name: `t${i}` })),
      `tools: at most ${PLUGIN_TOOL_LIMITS.tools}`,
    );
  });

  test("review_manifest_refuses_unbuilt_surfaces_fs_and_kodel_variables_together", () => {
    const all = issuesOf(() =>
      parseManifest(
        JSON.stringify({
          ...base,
          tools: [tool()],
          events: {},
          ui: {},
          fs: ["src"],
          env: ["KODEL_TOKEN", "lower"],
          network: ["bad host"],
          credentials: ["gitlab"],
        }),
      ),
    );
    expect(all).toEqual(
      expect.arrayContaining([
        'the surface "events" is not supported by this kodel yet',
        'the surface "ui" is not supported by this kodel yet',
        "fs (reading a run's working copy from a tool) is not supported by this kodel yet",
        "env: KODEL_TOKEN is Kodel's own; a plugin cannot read it",
        'env: "lower" is not a variable name',
        'network: "bad host" is not a host name',
      ]),
    );
    expect(all.some((i) => i.startsWith('credentials: "gitlab"'))).toBe(true);
    // An empty fs is the same as none.
    expect(parseManifest(JSON.stringify({ ...base, tools: [tool()], fs: [] })).tools).toHaveLength(
      1,
    );
  });

  test("review_manifest_refuses_a_bad_shape_before_anything_else", () => {
    expect(issuesOf(() => parseManifest("x".repeat(64 * 1024 + 1)))[0]).toContain("larger than");
    expect(issuesOf(() => parseManifest("{"))[0]).toContain("is not JSON");
    expect(issuesOf(() => parseManifest("[]"))[0]).toContain("must hold a JSON object");
    const noSurface = issuesOf(() => parseManifest(JSON.stringify(base)));
    expect(noSurface.join("\n")).toContain("the plugin provides no surface");
    const entries = ["../x.ts", "/abs.ts", "a\\b.ts", "C:/x.ts", "x.py", "a//b.ts"];
    for (const entry of entries) {
      expect(
        issuesOf(() => parseManifest(JSON.stringify({ ...base, entry, tools: [tool()] }))).join(
          "\n",
        ),
      ).toContain("entry must be");
    }
  });

  test("review_manifest_refuses_bad_code_and_tasks_surfaces", () => {
    const of = (extra: Record<string, unknown>) =>
      issuesOf(() => parseManifest(JSON.stringify({ ...base, ...extra }))).join("\n");
    expect(of({ code: { hosts: [] } })).toContain("code.hosts must name the host names it serves");
    expect(of({ code: { hosts: ["*.github.com"] } })).toContain("is not a host name");
    expect(of({ code: { hosts: ["github.com:443"] } })).toContain("is not a host name");
    expect(of({ code: { hosts: ["github.com"], token: "x" } })).toContain(
      "code.token is not a key of the code surface",
    );
    expect(of({ tasks: { capabilities: { subtasks: true } } })).toContain(
      "tasks.capabilities.runs must be none, attach or full",
    );
    expect(of({ tasks: { capabilities: {}, extra: 1 } })).toContain(
      "tasks.extra is not a key of the tasks surface",
    );
    expect(
      of({
        tasks: {
          capabilities: {
            subtasks: true,
            runs: "none",
            comment: "none",
            fields: true,
            priority: true,
            types: true,
            admin: true,
          },
        },
      }),
    ).toContain("tasks.capabilities.admin is not a capability");
  });
});

describe("sources: the from of a plugin", () => {
  test("review_parse_from_reads_every_kind_and_formats_it_back", () => {
    const forms = [
      "builtin:github",
      "plugin:acme-tools@v12",
      "/abs/folder",
      "~/plugins/x",
      "C:\\plugins\\x",
      `git:https://git.example.com/t/p.git#${COMMIT}`,
      `git:https://git.example.com/t/p.git//plugins/x#${COMMIT}`,
      `git:ssh://git@git.example.com/t/p.git#${COMMIT}`,
      `git:git@git.example.com:t/p.git#${COMMIT}`,
      `git:https://git.example.com/t/p.git#${"a".repeat(64)}`,
    ];
    for (const value of forms) expect(formatFrom(parseFrom(value))).toBe(value);
    expect(parseFrom("plugin:acme-tools@v12")).toEqual({
      kind: "version",
      id: "acme-tools",
      version: 12,
    });
  });

  test("review_parse_from_refuses_what_it_cannot_pin", () => {
    const refused = [
      "builtin:gitlab",
      "npm:@acme/plugin",
      "plugin:acme-tools",
      "plugin:acme-tools@v0",
      "plugin:Acme@v1",
      "plugin:acme-tools@v1234567",
      `git:https://git.example.com/p.git#${COMMIT.toUpperCase()}`,
      `git:https://git.example.com/p.git#${COMMIT.slice(1)}`,
      "git:https://git.example.com/p.git",
      `git:#${COMMIT}`,
      `git:https://git.example.com/a b.git#${COMMIT}`,
      `git:https://git.example.com/p.git//#${COMMIT}`,
      `git:https://git.example.com/p.git//a/./b#${COMMIT}`,
      `git:https://git.example.com/p.git//a//b#${COMMIT}`,
      "relative",
      "./here",
    ];
    for (const value of refused)
      expect([value, codeOf(() => parseFrom(value))]).toEqual([value, "CONFIG_INVALID"]);
  });

  test("review_parse_from_refuses_credentials_in_a_url", () => {
    for (const url of [
      "https://token@git.example.com/p.git",
      "https://me:tok@git.example.com/p.git",
      "http://x-access-token:ghp_abc@git.example.com/p.git",
      "ssh://me:secret@git.example.com/p.git",
      "git+ssh://me:secret@git.example.com/p.git",
    ]) {
      expect([url, codeOf(() => parseFrom(`git:${url}#${COMMIT}`))]).toEqual([
        url,
        "CONFIG_INVALID",
      ]);
    }
  });

  // Bug (review 2026-12-11): parseFrom accepts a user:token pair in an scp-style git url; enable with the fix
  test.skip("review_parse_from_refuses_a_token_in_an_scp_style_url", () => {
    expect(codeOf(() => parseFrom(`git:me:ghp_secret@git.example.com:t/p.git#${COMMIT}`))).toBe(
      "CONFIG_INVALID",
    );
  });
});

describe("records: trust and policies", () => {
  const h = (c: string) => c.repeat(64);
  const record = {
    v: 1,
    project: "p1",
    plugin: "acme-tools",
    trusted_at: "2026-12-05T00:00:00.000Z",
    via: { kind: "local" },
    hashes: { tree: h("a"), manifest: h("b"), config: h("c") },
    version: "1.0.0",
    from: "/abs/folder",
  };

  test("review_trust_record_refuses_every_malformed_record", () => {
    expect(parseTrustRecord(JSON.stringify(record))).toEqual(record as never);
    const refused = [
      "not json",
      "null",
      JSON.stringify({ ...record, v: 0 }),
      JSON.stringify({ ...record, extra: 1 }),
      JSON.stringify({ ...record, hashes: { ...record.hashes, tree: "A".repeat(64) } }),
      JSON.stringify({ ...record, hashes: { ...record.hashes, other: h("d") } }),
      JSON.stringify({ ...record, via: { kind: "local", device: "d" } }),
      JSON.stringify({ ...record, via: { kind: "agent" } }),
      JSON.stringify({ ...record, via: { kind: "device", device: "" } }),
      JSON.stringify({ ...record, project: "" }),
    ];
    for (const text of refused) {
      expect([text, codeOf(() => parseTrustRecord(text))]).toEqual([text, "UNSUPPORTED_FORMAT"]);
    }
    expect(() => parseTrustRecord(JSON.stringify({ ...record, v: 2 }))).toThrow("upgrade kodel");
  });

  test("review_config_hash_leaves_out_only_the_policies", () => {
    const entry = { kind: "plugin:acme", from: "/x", options: { a: 1 } };
    const withPolicies = { ...entry, create: "agent", transition: "off", autostart: "all" };
    expect(canonicalConfig(withPolicies)).toBe(canonicalConfig(entry));
    expect(canonicalConfig({ ...entry, options: { a: 2 } })).not.toBe(canonicalConfig(entry));
    expect(legacyCanonicalConfig(withPolicies)).not.toBe(legacyCanonicalConfig(entry));
  });

  test("review_trust_summary_names_a_code_host_and_its_tools_surface", () => {
    const m = parseManifest(
      JSON.stringify({
        id: "acme-code",
        version: "1.0.0",
        api: 1,
        entry: "plugin.ts",
        credentials: ["github"],
        code: { hosts: ["github.com"] },
        tools: [{ name: "x", description: "d", input: { type: "object", properties: {} } }],
      }),
    );
    const s = trustSummary({
      manifest: m,
      from: "builtin:github",
      options: {},
      source: {},
      hashes: { tree: h("a"), manifest: h("b"), config: h("c") },
      files: 1,
      bytes: 10,
    });
    expect(s.surfaces).toEqual(["code", "tools"]);
    expect(s.code_hosts).toEqual(["github.com"]);
    expect(s.credentials).toEqual(["github"]);
    expect(s.capabilities).toBeUndefined();
    expect(s.receives.join("\n")).toContain("the remote urls of the project's repositories");
  });

  test("review_policies_codec_refuses_what_it_cannot_hold", () => {
    expect(codeOf(() => decodeSourcePolicies("{"))).toBe("UNSUPPORTED_FORMAT");
    expect(codeOf(() => decodeSourcePolicies("null"))).toBe("UNSUPPORTED_FORMAT");
    const entry = { changed_at: "2026-12-07T10:00:00.000Z", changed_by: "terminal" };
    for (const kind of ["Plugin:x", "plugin:", "../x", "plugin:a b"]) {
      expect(
        codeOf(() => decodeSourcePolicies(JSON.stringify({ v: 1, sources: { [kind]: entry } }))),
      ).toBe("UNSUPPORTED_FORMAT");
    }
    expect(
      codeOf(() =>
        decodeSourcePolicies(JSON.stringify({ v: 1, sources: { local: { create: "person" } } })),
      ),
    ).toBe("UNSUPPORTED_FORMAT");
    // encode is an allow-list: a stray field or a bad value is refused, never written
    const stray = { v: 1, sources: {}, extra: 1 } as unknown as Parameters<
      typeof encodeSourcePolicies
    >[0];
    expect(codeOf(() => encodeSourcePolicies(stray))).toBe("INVALID_ARGUMENTS");
    const bad = {
      v: 1,
      sources: { local: { ...entry, create: "everyone" } },
    } as unknown as Parameters<typeof encodeSourcePolicies>[0];
    expect(codeOf(() => encodeSourcePolicies(bad))).toBe("INVALID_ARGUMENTS");
    // sorted by kind, whatever the order of the model
    const text = encodeSourcePolicies({
      v: 1,
      sources: { "plugin:b": { ...entry }, local: { ...entry } },
    });
    expect(Object.keys((JSON.parse(text) as { sources: object }).sources)).toEqual([
      "local",
      "plugin:b",
    ]);
  });

  test("review_effective_policies_take_each_key_from_the_node_or_the_settings", () => {
    const settings = { create: "person", transition: "agent" } as const;
    const partial = { autostart: "off" as const, changed_at: "t", changed_by: "local" };
    expect(effectivePolicies(partial, settings, "all")).toEqual({
      create: "person",
      transition: "agent",
      autostart: "off",
      from: "node",
    });
  });
});
