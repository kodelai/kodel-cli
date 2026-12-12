import { describe, expect, test } from "bun:test";
import {
  decide,
  nextStep,
  parsePipeline,
  renderContextOf,
  renderDeep,
  renderTemplate,
} from "../src";

const ctx = { task: "добавить лимит попыток" };

describe("renderTemplate", () => {
  test("fills the task and its slug", () => {
    expect(renderTemplate("do {{task}}", ctx)).toBe("do добавить лимит попыток");
    expect(renderTemplate("docs/plans/{{task.slug}}.md", ctx)).toBe(
      "docs/plans/dobavit_limit_popytok.md",
    );
    expect(renderTemplate("{{ task.slug }}", ctx)).toBe("dobavit_limit_popytok");
  });

  test("fills every occurrence", () => {
    expect(renderTemplate("{{task.slug}}/{{task.slug}}", { task: "a b" })).toBe("a_b/a_b");
  });

  test("a backslash keeps a literal {{", () => {
    expect(renderTemplate("keep \\{{task}} as is, fill {{task.slug}}", { task: "x" })).toBe(
      "keep {{task}} as is, fill x",
    );
  });

  test("unknown placeholders are left as written", () => {
    expect(renderTemplate("{{nope}}", ctx)).toBe("{{nope}}");
  });

  test("the task text is inserted verbatim, even if it looks like a placeholder", () => {
    expect(renderTemplate("{{task}}", { task: "{{task.slug}}" })).toBe("{{task.slug}}");
  });
});

describe("renderDeep", () => {
  test("renders strings inside arrays and objects, leaves other values alone", () => {
    const value = {
      paths: ["docs/{{task.slug}}.md"],
      nested: { text: "{{task}}", n: 3, flag: true, none: null },
    };
    expect(renderDeep(value, { task: "a b" })).toEqual({
      paths: ["docs/a_b.md"],
      nested: { text: "a b", n: 3, flag: true, none: null },
    });
  });

  test("does not modify its input", () => {
    const value = { p: ["{{task}}"] };
    renderDeep(value, { task: "x" });
    expect(value).toEqual({ p: ["{{task}}"] });
  });
});

describe("the placeholders a run gives", () => {
  const run = { slug: "pipeline-version-field", startDate: "2026-10-20" };

  test("{{run.slug}} and {{run.start_date}} are filled, with or without spaces", () => {
    expect(
      renderTemplate("docs/plans/{{run.start_date}}-{{ run.slug }}.md", { task: "t", run }),
    ).toBe("docs/plans/2026-10-20-pipeline-version-field.md");
  });

  test("without a run they stay as written, so a dry run shows where they go", () => {
    expect(renderTemplate("{{run.slug}} {{run.start_date}}", { task: "t" })).toBe(
      "{{run.slug}} {{run.start_date}}",
    );
  });

  test("renderDeep fills them inside values", () => {
    expect(renderDeep({ paths: ["docs/{{run.slug}}.md"] }, { task: "t", run })).toEqual({
      paths: ["docs/pipeline-version-field.md"],
    });
  });

  test("a task that looks like a placeholder is not filled again", () => {
    expect(renderTemplate("{{task}}", { task: "{{run.slug}}", run })).toBe("{{run.slug}}");
  });

  test("renderContextOf uses the stored slug and the day the run started", () => {
    const context = renderContextOf({
      task: "t",
      slug: "stored",
      startedAt: Date.UTC(2026, 9, 20, 23, 30),
    });
    expect(context).toEqual({ task: "t", run: { slug: "stored", startDate: "2026-10-20" } });
  });

  test("a run from before it had a slug reads as the name its task would have given", () => {
    const context = renderContextOf({ task: "Fix login", startedAt: Date.UTC(2026, 0, 2) });
    expect(context.run).toEqual({ slug: "fix-login", startDate: "2026-01-02" });
  });
});

describe("{{task.key}}", () => {
  test("bj8k_task_key_is_filled_with_the_key_of_the_runs_task", () => {
    expect(
      renderTemplate("git switch {{task.key}} && echo '{{ task.key }}: x'", {
        task: "t",
        taskKey: "MDA-123",
      }),
    ).toBe("git switch MDA-123 && echo 'MDA-123: x'");
  });

  test("bj8k_a_run_without_a_task_leaves_task_key_as_written", () => {
    expect(renderTemplate("{{task.key}}", { task: "t" })).toBe("{{task.key}}");
  });

  test("bj8k_a_key_the_shell_could_read_as_code_is_never_filled", () => {
    for (const taskKey of ["A;rm -rf ~", "$(id)", "A B", "`x`", "-flag", "a'b", ""]) {
      expect(renderTemplate("{{task.key}}", { task: "t", taskKey })).toBe("{{task.key}}");
    }
  });

  test("bj8k_renderContextOf_takes_the_key_from_the_run_state", () => {
    const context = renderContextOf({ task: "t", taskKey: "TASK-AB12", startedAt: 0 });
    expect(renderDeep({ command: "test {{task.key}}" }, context)).toEqual({
      command: "test TASK-AB12",
    });
  });
});

describe("{{run.base_branch}}", () => {
  test("base_branch_is_filled_from_the_run_state", () => {
    const context = renderContextOf({ task: "t", startedAt: 0, baseBranch: "main-scenario" });
    expect(
      renderDeep(
        {
          command:
            'gh pr create --base {{run.base_branch}} && git diff "origin/{{ run.base_branch }}"',
        },
        context,
      ),
    ).toEqual({
      command: 'gh pr create --base main-scenario && git diff "origin/main-scenario"',
    });
  });

  test("base_branch_without_one_stays_as_written", () => {
    expect(
      renderTemplate("{{run.base_branch}}", renderContextOf({ task: "t", startedAt: 0 })),
    ).toBe("{{run.base_branch}}");
  });

  test("base_branch_the_shell_could_read_as_code_is_never_filled", () => {
    for (const baseBranch of ["a;rm -rf ~", "$(id)", "a b", "-x", "a/../b", "`x`", ""]) {
      expect(
        renderTemplate(
          "{{run.base_branch}}",
          renderContextOf({ task: "t", startedAt: 0, baseBranch }),
        ),
      ).toBe("{{run.base_branch}}");
    }
  });
});

describe("the base branch of a run", () => {
  test("base_branch_of_the_start_is_kept_journaled_and_filled_into_the_step", () => {
    const spec = parsePipeline(
      [
        "name: demo",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: open the pull request into {{run.base_branch}}",
      ].join("\n"),
    );
    const result = decide(
      spec,
      undefined,
      { type: "start", runId: "r1", task: "t", specHash: "h", baseBranch: "main-scenario" },
      0,
    );
    if (!result.ok) throw result.error;
    expect(result.state.baseBranch).toBe("main-scenario");
    expect(result.journal.find((r) => r.event === "run_started")?.base_branch).toBe(
      "main-scenario",
    );
    const step = nextStep(spec, result.state, 0);
    expect(JSON.stringify(step)).toContain("open the pull request into main-scenario");
  });
});
