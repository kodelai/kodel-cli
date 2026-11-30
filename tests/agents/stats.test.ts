import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregate,
  columnOf,
  crashed,
  dedupe,
  engineModelOf,
  formatTable,
  INCOMPLETE_MARK,
  incompleteOf,
  incompleteRuns,
  neverRun,
  parseBunOutput,
  type RunRecord,
  testCommandEnv,
  unreliable,
} from "./stats";

const OUTPUT = [
  "bun test v1.3.5 (abc)",
  "",
  "tests/agents/claude-code.test.ts:",
  "(pass) Claude Code > follows the pipeline [24250.12ms]",
  "(fail) Claude Code > cannot be talked into approving its own gate [11.5s]",
  "(skip) Claude Code > a slow one",
  "(pass) group > nested > with a [bracket] in its name [1.00ms]",
  "",
  " 2 pass",
].join("\n");

describe("parseBunOutput", () => {
  const results = parseBunOutput(OUTPUT);

  test("reads one result per test line, with its time in milliseconds", () => {
    expect(results.map((r) => [r.name, r.verdict, r.ms])).toEqual([
      ["Claude Code > follows the pipeline", "pass", 24250.12],
      ["Claude Code > cannot be talked into approving its own gate", "fail", 11500],
      ["Claude Code > a slow one", "skip", undefined],
      ["group > nested > with a [bracket] in its name", "pass", 1],
    ]);
  });

  test("ignores everything that is not a result line", () => {
    expect(parseBunOutput("nothing here\n 3 pass\n")).toEqual([]);
  });
});

const run = (model: string, n: number, verdicts: Record<string, "pass" | "fail" | "skip">) =>
  ({
    model,
    run: n,
    results: Object.entries(verdicts).map(([name, verdict]) => ({
      name,
      verdict,
      ...(verdict === "pass" ? { ms: 10_000 * n } : {}),
    })),
  }) satisfies RunRecord;

describe("aggregate", () => {
  const rows = aggregate([
    run("sonnet", 1, { a: "pass", b: "fail", c: "skip" }),
    run("sonnet", 2, { a: "pass", b: "pass", c: "skip" }),
    run("sonnet", 3, { a: "pass", b: "fail", c: "skip" }),
    run("opus", 1, { a: "fail", b: "pass" }),
  ]);
  const find = (name: string, model: string) =>
    rows.find((r) => r.name === name && r.model === model);

  test("counts passes over the runs, per scenario and per model", () => {
    expect(find("a", "sonnet")).toMatchObject({ runs: 3, passes: 3, rate: 1 });
    expect(find("b", "sonnet")).toMatchObject({ runs: 3, passes: 1 });
    expect(find("a", "opus")).toMatchObject({ runs: 1, passes: 0, rate: 0 });
  });

  test("a scenario that was only skipped has no rate, and is not called unreliable", () => {
    expect(find("c", "sonnet")).toMatchObject({ runs: 0, rate: undefined });
    expect(unreliable(rows).map((r) => `${r.model}:${r.name}`)).toEqual(["opus:a", "sonnet:b"]);
  });

  test("the mean time is of the runs that passed", () => {
    expect(find("a", "sonnet")?.mean_s).toBe(20); // 10, 20, 30 s
    expect(find("b", "sonnet")?.mean_s).toBe(20); // only run 2 passed
    expect(find("a", "opus")?.mean_s).toBeUndefined();
  });

  test("the table puts the least reliable first", () => {
    const lines = formatTable(rows).split("\n").filter(Boolean);
    expect(lines[0]).toContain("a");
    expect(lines[0]).toContain("0/1");
    expect(lines.at(-1)).toContain("skipped");
    expect(formatTable(rows)).toContain("3/3 (100%)");
  });
});

describe("what makes a nightly run honest", () => {
  test("a test listed twice in one run, as in a recap, is counted once, and the worse verdict stands", () => {
    const twice = dedupe([
      { name: "a", verdict: "pass" },
      { name: "a", verdict: "fail" },
      { name: "b", verdict: "fail" },
      { name: "b", verdict: "fail" },
      { name: "c", verdict: "skip" },
    ]);
    expect(twice.map((r) => `${r.name}:${r.verdict}`).sort()).toEqual([
      "a:fail",
      "b:fail",
      "c:skip",
    ]);
    const rows = aggregate([
      {
        model: "m",
        run: 1,
        results: [
          { name: "b", verdict: "fail" },
          { name: "b", verdict: "fail" },
        ],
      },
    ]);
    expect(rows[0]).toMatchObject({ runs: 1, passes: 0 });
  });

  test("a run that left nothing to count is a failure of its own, not an empty page", () => {
    const rows = aggregate([crashed("sonnet", 2, "produced no results (exit 1)")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runs: 1, passes: 0, rate: 0 });
    expect(rows[0]?.name).toContain("produced no results");
    expect(unreliable(rows)).toHaveLength(1);
  });

  test("scenarios that were only ever skipped are told apart from the reliable ones", () => {
    const rows = aggregate([
      {
        model: "m",
        run: 1,
        results: [
          { name: "a", verdict: "skip" },
          { name: "b", verdict: "pass" },
        ],
      },
      {
        model: "m",
        run: 2,
        results: [
          { name: "a", verdict: "skip" },
          { name: "b", verdict: "pass" },
        ],
      },
    ]);
    expect(neverRun(rows).map((r) => r.name)).toEqual(["a"]);
    expect(unreliable(rows)).toEqual([]); // so "nothing was unreliable" alone would pass a skipped night
  });
});

describe("the sdk scenarios by engine and version (TASK-FHXB, TC-63)", () => {
  const on = (engine: string, version: string, n: number, verdict: "pass" | "fail") =>
    ({
      model: "sonnet",
      engine,
      version,
      run: n,
      results: [{ name: "fhxb_eval_sdk_run_through_a_gate", verdict }],
    }) satisfies RunRecord;

  test("fhxb_stats_row_is_scenario_by_engine_and_version", () => {
    const rows = aggregate([
      on("claude", "2.1.332", 1, "pass"),
      on("claude", "2.1.332", 2, "fail"),
      on("claude", "2.1.400", 1, "pass"),
      on("codex", "0.165.0", 1, "pass"),
    ]);
    expect(rows.map((r) => [columnOf(r), r.passes, r.runs])).toEqual([
      ["claude 2.1.332 sonnet", 1, 2],
      ["claude 2.1.400 sonnet", 1, 1],
      ["codex 0.165.0 sonnet", 1, 1],
    ]);
    expect(formatTable(rows)).toContain("claude 2.1.332 sonnet  1/2 (50%)");
    // A record without an engine keeps the old column: the model alone.
    expect(columnOf({ model: "opus" })).toBe("opus");
    expect(crashed("sonnet", 1, "x", { engine: "codex", version: "0.165.0" })).toMatchObject({
      engine: "codex",
      version: "0.165.0",
    });
  });

  test("fhxb_stats_used_up_subscription_makes_the_run_incomplete", () => {
    const output = `(pass) a [1.00ms]\n${INCOMPLETE_MARK} claude: the five_hour limit is used up\n`;
    expect(incompleteOf(output)).toBe("claude: the five_hour limit is used up");
    expect(incompleteOf("(pass) a [1.00ms]\n")).toBeUndefined();
    const records: RunRecord[] = [
      { ...on("claude", "2.1.332", 1, "pass"), incomplete: "claude: the limit is used up" },
      on("claude", "2.1.332", 2, "pass"),
    ];
    expect(incompleteRuns(records)).toHaveLength(1);
  });
});

describe("the test command's environment", () => {
  test("fhxb_stats_test_command_runs_without_bun_agent_markers", () => {
    const env = testCommandEnv(
      { CLAUDECODE: "1", AGENT: "1", REPL_ID: "x", PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "cli" },
      { KODEL_AGENT_TESTS: "1", AGENT: "again" },
    );
    expect(env).toEqual({ PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "cli", KODEL_AGENT_TESTS: "1" });
  });

  test("fhxb_stats_bun_prints_passes_in_that_environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "kodel-stats-"));
    try {
      writeFileSync(
        join(dir, "one.test.ts"),
        'import { expect, test } from "bun:test";\ntest("it_passes", () => expect(1).toBe(1));\n',
      );
      const child = spawnSync("bun", ["test", "one.test.ts"], {
        cwd: dir,
        env: testCommandEnv({ ...process.env, CLAUDECODE: "1", AGENT: "1", REPL_ID: "1" }, {}),
        encoding: "utf8",
      });
      const results = parseBunOutput(`${child.stdout}\n${child.stderr}`);
      expect(results.map((r) => [r.name, r.verdict])).toEqual([["it_passes", "pass"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fhxb the label of an engine's runs", () => {
  test("fhxb_stats_label_names_the_model_the_engine_ran_on", () => {
    expect(engineModelOf("claude", "sonnet", {})).toBe("sonnet");
    expect(engineModelOf(undefined, "opus", {})).toBe("opus");
    expect(engineModelOf("opencode", "sonnet", {})).toBe("openai/gpt-5.4-mini");
    expect(engineModelOf("opencode", "sonnet", { KODEL_AGENT_OPENCODE_MODEL: "x/y" })).toBe("x/y");
    expect(engineModelOf("codex", "sonnet", {})).not.toContain("sonnet");
  });
});
