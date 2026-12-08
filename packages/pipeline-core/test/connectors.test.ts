import { describe, expect, test } from "bun:test";
import {
  allowanceOf,
  CONNECTOR_ARGS_LIMIT,
  type ConnectorFacts,
  checkConnectorCall,
  connectorPlan,
  connectorsOfStep,
  connectorsUnavailableError,
  connectorToolName,
  cutConnectorText,
  describeAccess,
  engineToolNameProblem,
  evaluateConnectorAccess,
  KodelError,
  matchesMask,
  openAgentSteps,
  parseConnectorCall,
  parseConnectorToolName,
  parsePipeline,
  redactArgsByKey,
  sessionConnectors,
  stepConnectors,
  validatePipeline,
} from "../src";

const doc = (...lines: string[]) => `${lines.join("\n")}\n`;

const PIPELINE = doc(
  "name: demo",
  "mcp:",
  "  servers:",
  '    - { name: github, tools: ["get_*", "list_*"] }',
  "    - { name: sentry, optional: true }",
  "nodes:",
  "  - slug: plan",
  "    kind: agent",
  "    prompt: plan {{task}}",
  "  - slug: impl",
  "    kind: agent",
  "    prompt: do it",
  "    mcp:",
  "      servers:",
  "        - { name: playwright }",
  '        - { name: github, tools: ["get_*", "create_pull_request"] }',
  "      remove: [sentry]",
  "  - slug: review",
  "    kind: agent",
  "    prompt: review",
  "    mcp:",
  "      inherit: false",
  '      servers: [{ name: github, tools: ["create_pull_request_review"] }]',
  "  - slug: build",
  "    kind: command",
  "    command: make",
  "edges:",
  "  - { from: plan, to: impl }",
  "  - { from: impl, to: review }",
  "  - { from: review, to: build }",
  "  - { from: build, to: impl, when: failed }",
);

function messages(text: string): string[] {
  const result = validatePipeline(text);
  return result.ok ? [] : result.issues.map((i) => i.message);
}

describe("yx58 the mcp blocks of a pipeline", () => {
  test("yx58_step_inherits_replaces_by_name_adds_and_removes", () => {
    const spec = parsePipeline(PIPELINE);
    expect(connectorsOfStep(spec, "plan")).toEqual([
      { name: "github", tools: ["get_*", "list_*"] },
      { name: "sentry", optional: true },
    ]);
    // github replaced whole (its masks widened), sentry removed, playwright added after the pipeline's entries.
    expect(connectorsOfStep(spec, "impl")).toEqual([
      { name: "github", tools: ["get_*", "create_pull_request"] },
      { name: "playwright" },
    ]);
    expect(connectorsOfStep(spec, "review")).toEqual([
      { name: "github", tools: ["create_pull_request_review"] },
    ]);
  });

  test("yx58_a_step_no_agent_works_gets_no_connectors", () => {
    const spec = parsePipeline(PIPELINE);
    expect(connectorsOfStep(spec, "build")).toEqual([]);
    expect(() => connectorsOfStep(spec, "nope")).toThrow(KodelError);
  });

  test("yx58_a_pipeline_without_mcp_asks_for_nothing", () => {
    const spec = parsePipeline(
      doc("name: d", "nodes:", "  - slug: a", "    kind: agent", "    prompt: x"),
    );
    expect(spec.mcp).toBeUndefined();
    expect(connectorsOfStep(spec, "a")).toEqual([]);
  });

  test("yx58_mcp_on_a_command_or_human_step_is_refused", () => {
    const text = doc(
      "name: d",
      "nodes:",
      "  - slug: a",
      "    kind: command",
      "    command: make",
      "    mcp: { servers: [{ name: github }] }",
    );
    expect(messages(text).join("\n")).toContain(
      "only a step an agent works through the tools takes mcp",
    );
  });

  test("yx58_bad_blocks_are_refused_with_the_reason", () => {
    const text = doc(
      "name: d",
      "mcp:",
      "  servers:",
      "    - { name: github }",
      "    - { name: github }",
      "nodes:",
      "  - slug: a",
      "    kind: agent",
      "    prompt: x",
      "    mcp:",
      "      servers: [{ name: playwright }]",
      "      remove: [playwright, sentry]",
      "  - slug: b",
      "    kind: agent",
      "    prompt: y",
      "    mcp: { inherit: false, remove: [github] }",
    );
    const all = messages(text).join("\n");
    expect(all).toContain('connector "github" is listed twice');
    expect(all).toContain('connector "playwright" is both added and removed');
    expect(all).toContain('connector "sentry" is removed, but the pipeline does not list it');
    expect(all).toContain("the step inherits nothing");
  });

  test("yx58_names_and_masks_are_strict", () => {
    const bad = (block: string) =>
      messages(
        doc(
          "name: d",
          `mcp: ${block}`,
          "nodes:",
          "  - slug: a",
          "    kind: agent",
          "    prompt: x",
        ),
      );
    expect(bad("{ servers: [{ name: kodel }] }").join()).toContain("kodel's own server");
    expect(bad("{ servers: [{ name: GitHub }] }").length).toBeGreaterThan(0);
    expect(bad('{ servers: [{ name: github, tools: ["a b"] }] }').length).toBeGreaterThan(0);
    expect(bad("{ servers: [{ name: github, url: x }] }").length).toBeGreaterThan(0);
    expect(bad("{ servers: [{ name: github, tools: [] }] }").length).toBeGreaterThan(0);
  });

  test("yx58_stepConnectors_without_blocks", () => {
    expect(stepConnectors(undefined, undefined)).toEqual([]);
    expect(stepConnectors(undefined, { servers: [{ name: "a1" }] })).toEqual([{ name: "a1" }]);
  });
});

describe("yx58 masks", () => {
  test("yx58_mask_star_is_any_run_and_nothing_else_is_special", () => {
    expect(matchesMask("get_issue", "get_issue")).toBe(true);
    expect(matchesMask("get_*", "get_issue")).toBe(true);
    expect(matchesMask("get_*", "list_issues")).toBe(false);
    expect(matchesMask("*", "anything")).toBe(true);
    expect(matchesMask("*_issue", "get_issue")).toBe(true);
    expect(matchesMask("a*b*c", "a-x-b-y-c")).toBe(true);
    expect(matchesMask("a*b*c", "a-c")).toBe(false);
    expect(matchesMask("ab*ba", "aba")).toBe(false);
    expect(matchesMask("get.*", "get_x")).toBe(false);
    expect(matchesMask("Get_*", "get_x")).toBe(false);
  });

  test("yx58_engine_name_limit_is_checked_not_cut", () => {
    expect(engineToolNameProblem("github", "get_issue")).toBeUndefined();
    expect(engineToolNameProblem("github", "x".repeat(45))).toContain("at most 64");
    expect(engineToolNameProblem("github", "x".repeat(44))).toBeUndefined();
    expect(engineToolNameProblem("github", "get.issue")).toContain("characters");
  });
});

describe("yx58 access", () => {
  const facts: ConnectorFacts[] = [
    {
      id: "github",
      state: "ready",
      tools: ["get_issue", "list_issues", "create_pull_request", "delete_repo"],
      grant: ["get_*", "list_*", "create_pull_request"],
    },
    {
      id: "sentry",
      state: "needs_secret",
      tools: ["find_errors"],
      grant: "all",
      detail: "set SENTRY_TOKEN",
    },
    { id: "linear", state: "ready", tools: ["get_issue"], grant: undefined },
    { id: "empty", state: "ready", tools: ["a"], grant: ["b*"] },
  ];

  test("yx58_access_is_request_within_grant_within_approved", () => {
    const access = evaluateConnectorAccess(
      [{ name: "github", tools: ["get_*", "delete_repo", "create_*"] }],
      facts,
    );
    // delete_repo was approved in the catalog but not granted: the pipeline cannot widen past the grant.
    expect(access).toEqual([
      {
        name: "github",
        required: true,
        status: "available",
        tools: ["get_issue", "create_pull_request"],
      },
    ]);
  });

  test("yx58_statuses_of_what_is_missing", () => {
    const access = evaluateConnectorAccess(
      [
        { name: "sentry", optional: true },
        { name: "linear" },
        { name: "nowhere" },
        { name: "empty" },
        { name: "github", tools: ["nothing_*"] },
      ],
      facts,
    );
    expect(access.map((a) => [a.name, a.status, a.required])).toEqual([
      ["sentry", "needs_secret", false],
      ["linear", "not_granted", true],
      ["nowhere", "not_configured", true],
      ["empty", "no_tools_match", true],
      ["github", "no_tools_match", true],
    ]);
    expect(access[0]?.detail).toBe("set SENTRY_TOKEN");
    const plan = connectorPlan(access);
    expect(plan.allowed.size).toBe(0);
    expect(plan.dropped.map((a) => a.name)).toEqual(["sentry"]);
    expect(plan.blocking.map((a) => a.name)).toEqual(["linear", "nowhere", "empty", "github"]);
    const error = connectorsUnavailableError(plan.blocking);
    expect(error.code).toBe("CONNECTOR_UNAVAILABLE");
    expect(error.message).toContain("linear is not granted to this project");
    expect(describeAccess(access[0] as never)).toBe(
      "sentry needs a secret that is not set (set SENTRY_TOKEN)",
    );
  });

  test("yx58_a_call_outside_the_step_is_refused_with_the_step", () => {
    const allowed = new Map([["github", ["get_issue"]]]);
    expect(() =>
      checkConnectorCall(allowed, { connector: "github", tool: "get_issue" }),
    ).not.toThrow();
    try {
      checkConnectorCall(allowed, { connector: "github", tool: "delete_repo", step: "plan" });
      throw new Error("not refused");
    } catch (e) {
      expect(e).toBeInstanceOf(KodelError);
      expect((e as KodelError).code).toBe("CONNECTOR_NOT_IN_STEP");
      expect((e as KodelError).message).toContain('step "plan"');
      expect((e as KodelError).message).toContain("get_issue");
    }
    expect(() => checkConnectorCall(allowed, { connector: "sentry", tool: "x" })).toThrow(
      "not available to this session",
    );
  });

  test("yx58_session_set_is_the_union_of_the_steps", () => {
    const spec = parsePipeline(PIPELINE);
    const union = sessionConnectors(spec.nodes.map((n) => connectorsOfStep(spec, n.slug)));
    expect(union).toEqual([
      {
        name: "github",
        tools: ["get_*", "list_*", "create_pull_request", "create_pull_request_review"],
      },
      { name: "sentry", optional: true },
      { name: "playwright" },
    ]);
    // One step that takes every tool makes the session take every tool; optional only if optional everywhere.
    expect(
      sessionConnectors([[{ name: "a1", tools: ["x"], optional: true }], [{ name: "a1" }]]),
    ).toEqual([{ name: "a1" }]);
  });
});

describe("yx58 the record of a call", () => {
  test("yx58_arguments_are_redacted_by_key_name", () => {
    expect(
      redactArgsByKey({
        query: "bug",
        api_key: "abc",
        nested: { Authorization: "Bearer x", deep: [{ password: "p", ok: 1 }] },
        headers: { a: "b" },
        tokens_used: 3,
      }),
    ).toEqual({
      query: "bug",
      api_key: "***",
      nested: { Authorization: "***", deep: [{ password: "***", ok: 1 }] },
      headers: "***",
      tokens_used: 3,
    });
    // Past the depth limit an object is dropped whole rather than kept unread.
    const deep = { a: { b: { c: { d: { e: { f: { secret_ish: 1 } } } } } } };
    expect(JSON.stringify(redactArgsByKey(deep))).toContain('"***"');
  });

  test("yx58_record_codec_reads_its_format_and_refuses_another", () => {
    const record = {
      v: 1,
      at: "2026-12-07T10:00:00.000Z",
      connector: "github",
      tool: "get_issue",
      run: "r_0mwq8k2x1_a7fd",
      node_slug: "plan",
      attempt: 1,
      status: "ok",
      duration_ms: 12,
      args: '{"number":1}',
      result: { bytes: 10, excerpt: "{}" },
    };
    expect(parseConnectorCall(record)).toEqual(record as never);
    expect(() => parseConnectorCall({ ...record, v: 2 })).toThrow("cannot read");
    expect(() => parseConnectorCall({ ...record, extra: 1 })).toThrow("malformed");
  });

  test("yx58_long_text_is_cut_with_a_marker", () => {
    const cut = cutConnectorText("x".repeat(CONNECTOR_ARGS_LIMIT + 5), CONNECTOR_ARGS_LIMIT);
    expect(cut.truncated).toBe(true);
    expect(cut.text.endsWith("…[truncated 5 chars]")).toBe(true);
    expect(cutConnectorText("short", 10)).toEqual({ text: "short", truncated: false });
  });
});

describe("yx58 serving through kodel's server", () => {
  test("yx58_names_split_back_at_the_first_separator", () => {
    expect(connectorToolName("github", "get__weird")).toBe("github__get__weird");
    expect(parseConnectorToolName("github__get__weird")).toEqual({
      connector: "github",
      tool: "get__weird",
    });
    expect(parseConnectorToolName("pipeline_next_step")).toBeUndefined();
    expect(parseConnectorToolName("Bad__x")).toBeUndefined();
  });

  test("yx58_open_steps_are_the_agent_steps_being_worked", () => {
    const spec = parsePipeline(PIPELINE);
    const nodes = {
      plan: { status: "passed" },
      impl: { status: "rework" },
      review: { status: "running" },
      build: { status: "running" },
    };
    expect(openAgentSteps(spec, nodes)).toEqual(["impl", "review"]);
    expect(openAgentSteps(spec, { plan: { status: "waiting" } })).toEqual([]);
  });

  test("yx58_allowance_never_lends_one_steps_masks_to_another", () => {
    const facts = [
      {
        id: "github",
        state: "ready" as const,
        tools: ["get_issue", "create_pull_request"],
        grant: "all" as const,
      },
    ];
    const allowed = allowanceOf(
      [[{ name: "github", tools: ["get_*"] }], [{ name: "github", tools: ["create_*"] }], []],
      facts,
    );
    expect(allowed.get("github")).toEqual(["get_issue", "create_pull_request"]);
    expect(allowanceOf([[{ name: "github", tools: ["get_*"] }]], facts).get("github")).toEqual([
      "get_issue",
    ]);
  });
});
