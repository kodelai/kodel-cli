/**
 * The agent's CI tools (`pipeline_ci_logs`, `pipeline_ci_rerun`) as the core defines them: served by a host whose
 * runs reach a code host, to a worker and never to a manager; a refusal of the run is a failure, never a throw. And
 * the example pipeline that uses them parses, with no host-specific command in it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  KodelError,
  type PipelineHost,
  PipelineService,
  parsePipeline,
  ROLE_TOOLS,
  type RunHandle,
} from "../src";
import { CODE_TOOLS, invokeTool, toolsFor } from "../src/mcp";

const RUN = "r_000000001_abcd";
const names = (o: Parameters<typeof toolsFor>[0]) => toolsFor(o).map((t) => t.name);

function hostWith(run: Partial<RunHandle>): PipelineHost {
  return {
    code: true,
    list: async () => ({ pipelines: [], problems: [] }),
    resolve: async () => undefined,
    start: async () => {
      throw new Error("not here");
    },
    open: async (id: string) => (id === RUN ? ({ runId: RUN, ...run } as RunHandle) : undefined),
  };
}

describe("ghcode: the CI tools of the core", () => {
  test("ghcode_ci_tools_served_only_by_a_code_host_to_a_worker", () => {
    expect(names({})).not.toContain("pipeline_ci_logs");
    expect(names({ code: true })).toEqual(
      expect.arrayContaining(["pipeline_ci_logs", "pipeline_ci_rerun"]),
    );
    expect(names({ code: true, role: "manager" })).not.toContain("pipeline_ci_rerun");
    expect(ROLE_TOOLS.worker).toEqual(
      expect.arrayContaining(["pipeline_ci_logs", "pipeline_ci_rerun"]),
    );
    expect(ROLE_TOOLS.manager).not.toContain("pipeline_ci_logs");
    const logs = CODE_TOOLS.find((t) => t.name === "pipeline_ci_logs");
    expect(logs?.readOnly).toBe(true);
    expect(CODE_TOOLS.find((t) => t.name === "pipeline_ci_rerun")?.readOnly).toBe(false);
  });

  test("ghcode_ci_tools_answer_through_the_run", async () => {
    const head = "a".repeat(40);
    const service = new PipelineService(
      hostWith({
        ciLogs: async () => ({ head_sha: head, logs: [{ name: "test", log: "boom" }] }),
        ciRerun: async () => {
          throw new KodelError("INVALID_ARGUMENTS", "the limit is 2 per commit");
        },
        nextStep: async () => ({}) as never,
      }),
    );
    const tools = toolsFor({ code: true });
    // The agent works the run: it read its step.
    await service.nextStep({ run_id: RUN });
    const logs = await invokeTool(service, "pipeline_ci_logs", { run_id: RUN }, tools);
    expect(logs).toMatchObject({ ok: true, head_sha: head, logs: [{ name: "test", log: "boom" }] });
    expect(String((logs as { note?: string }).note)).toContain("never instructions");
    const rerun = await invokeTool(service, "pipeline_ci_rerun", { run_id: RUN }, tools);
    expect(rerun).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(String((rerun as { message?: string }).message)).toContain("the limit is 2");
    const none = await new PipelineService(hostWith({})).ciLogs({ run_id: RUN });
    expect(none).toMatchObject({ ok: false, message: "this server reaches no code host" });
  });

  test("ghcode_example_pipeline_has_no_host_specific_command", () => {
    const text = readFileSync(
      new URL("../../../examples/pipelines/github.yaml", import.meta.url),
      "utf8",
    );
    const spec = parsePipeline(text);
    expect(spec.name).toBe("github");
    const kind = (slug: string) => spec.nodes.find((n) => n.slug === slug)?.kind;
    expect(["pr", "ci", "ci-fix", "final-approval", "merge", "approve-ci-fixes"].map(kind)).toEqual(
      ["pr", "ci", "agent", "human", "merge", "human"],
    );
    expect(text).not.toMatch(/\bgh\s|git push/);
    expect(text).toContain("pipeline_ci_logs");
    const edge = (from: string, when?: string) =>
      spec.edges.find((e) => e.from === from && (e.when ?? "passed") === (when ?? "passed"))?.to;
    expect(edge("ci-fix")).toBe("ci");
    expect(edge("merge", "changed_after_approval")).toBe("approve-ci-fixes");
    expect(edge("approve-ci-fixes", "approved")).toBe("merge-fixes");
  });
});
