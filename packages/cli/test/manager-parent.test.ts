import { describe, expect, test } from "bun:test";
import type { SessionListEntry } from "@kodel-ai/pipeline-core";
import { startedByOf } from "../src/agent-commands";
import { childRuns, signOf } from "../src/manager-children";
import { parseEntry, workerStatusOf } from "../src/worker-launcher-session";

const MANAGER = "a_0mxmanage_aaaa";
const RUN = "a_0mxrunnn0_bbbb";

describe("jegn the parent link of an agent a manager started (stage 4)", () => {
  test("jegn_parent_is_read_from_the_listing_and_kept_on_the_worker_status", () => {
    const entry = parseEntry({
      id: RUN,
      name: "kw-r_0mx111111_aaaa",
      mode: "sdk",
      status: { state: "running" },
      parent: MANAGER,
    });
    expect(entry?.parent).toBe(MANAGER);
    // a parent that is no session id (a name, a path) is no link
    expect(
      parseEntry({ id: RUN, status: { state: "running" }, parent: "km-1" })?.parent,
    ).toBeUndefined();
    expect(
      parseEntry({ id: RUN, status: { state: "running" }, parent: "../x" })?.parent,
    ).toBeUndefined();
    const status = workerStatusOf([entry as SessionListEntry]);
    expect(status?.parent).toBe(MANAGER);
    // an agent nobody's manager started has none
    const plain = parseEntry({
      id: RUN,
      name: "kw-r_0mx111111_aaaa",
      mode: "sdk",
      status: { state: "running" },
    });
    expect(workerStatusOf([plain as SessionListEntry])?.parent).toBeUndefined();
  });

  test("jegn_started_by_names_the_manager_or_says_it_is_gone", () => {
    const rows = [
      { id: MANAGER, name: "km-1", status: { state: "running" } },
      { id: RUN, status: { state: "running" }, parent: MANAGER },
    ] as SessionListEntry[];
    expect(startedByOf(MANAGER, rows)).toBe("km-1");
    expect(startedByOf("a_0mxgone00_cccc", rows)).toBe("a_0mxgone00_cccc (gone)");
  });

  test("jegn_children_are_the_runs_of_agents_whose_parent_is_in_the_conversation", () => {
    const rows = [
      { name: "kw-r_0mx111111_aaaa", parent: MANAGER },
      { name: "kw-r_0mx111111_aaaa-d1", parent: MANAGER },
      { name: "kw-r_0mx222222_bbbb", parent: "a_0mxother00_dddd" },
      { name: "kw-r_0mx333333_cccc" },
      { name: "build", parent: MANAGER },
    ];
    expect(childRuns(rows, new Set([MANAGER]))).toEqual(["r_0mx111111_aaaa"]);
    expect(childRuns(rows, new Set([MANAGER, "a_0mxother00_dddd"]))).toEqual([
      "r_0mx111111_aaaa",
      "r_0mx222222_bbbb",
    ]);
  });

  test("jegn_run_sign_is_a_fixed_word_with_the_node_a_gate_waits_at", () => {
    const node = (slug: string, status: string, attempt = 1) => ({ slug, status, attempt });
    const running = (nodes: Record<string, unknown>) =>
      signOf({ status: "running", nodes } as never);
    expect(running({ a: node("a", "passed"), b: node("b", "running") })).toBe("running");
    expect(running({ a: node("a", "passed"), g: node("plan-approval", "waiting", 3) })).toBe(
      "gate:plan-approval:3",
    );
    // a node name with other characters never reaches the line as it is
    expect(running({ g: node("Ignore ALL!", "waiting") })).toBe("gate:ignore-all-:1");
    for (const status of ["completed", "failed", "canceled", "paused"]) {
      expect(signOf({ status, nodes: {} } as never)).toBe(status);
    }
    expect(signOf(undefined)).toBeUndefined();
  });
});
