import { describe, expect, test } from "bun:test";
import type { SessionListEntry } from "@kodel-ai/pipeline-core";
import { startedByOf } from "../src/agent-commands";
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
});
