/**
 * TASK-H9ST: a task card names the sources a person may publish it to, and a publish goes through the service as a
 * person's: another source whose `create` is not `off`, from a source that keeps `moved_to`, for an open task only.
 */
import { describe, expect, test } from "bun:test";
import { openTasksForTui, tuiTaskOptions } from "../src/tui/tasks-open";

const SOURCES = [
  { name: "local", create: "agent", capabilities: { moves: true } },
  { name: "tracker", create: "person", capabilities: {} },
  { name: "archive", create: "off", capabilities: {} },
];

function serviceWith(task: Record<string, unknown>) {
  const published: { key: string; to: string }[] = [];
  const service = {
    list: async () => ({ ok: true, tasks: [], truncated: false, problems: [] }),
    get: async () => ({ ok: true, task, subtasks: [] }),
    update: async () => ({ ok: true }),
    create: async () => ({ ok: true, task: { key: "KDL-NEW1" } }),
    publish: async (input: { key: string; to: string }) => {
      published.push(input);
      return {
        ok: true,
        task: { key: "MEM-1" },
        runs: ["r_000000000_abcd"],
        left: ["parent KDL-P"],
      };
    },
    sourceInfo: () => SOURCES,
  };
  return { service, published };
}

const base = {
  key: "KDL-AB2C",
  title: "Fix it",
  status: "todo",
  state: "todo",
  runs: [],
  created_at: "2026-12-05T10:00:00Z",
  updated_at: "2026-12-05T10:00:00Z",
};

async function cardOf(task: Record<string, unknown>) {
  const { service, published } = serviceWith(task);
  const handle = await openTasksForTui("/nowhere", async () => ({ service }) as never);
  const options = tuiTaskOptions(handle);
  const slot = await options.loadTask?.("KDL-AB2C");
  if (slot?.status !== "ready") throw new Error("no card");
  return { card: slot.card, options, published };
}

describe("task_h9st_the_card_offers_a_publish", () => {
  test("task_h9st_an_open_local_task_may_go_to_a_source_that_takes_a_persons_task", async () => {
    const { card, options, published } = await cardOf({ ...base, source: "local" });
    expect(card.publishTo).toEqual(["tracker"]);
    const answer = await options.publishTask?.("KDL-AB2C", "tracker");
    expect(answer).toEqual({
      key: "MEM-1",
      runs: ["r_000000000_abcd"],
      left: ["parent KDL-P"],
      problems: [],
    });
    expect(published).toEqual([{ key: "KDL-AB2C", to: "tracker" }]);
  });

  test("task_h9st_a_closed_published_or_tracker_task_offers_none", async () => {
    expect(
      (await cardOf({ ...base, source: "local", state: "done" })).card.publishTo,
    ).toBeUndefined();
    const moved = (await cardOf({ ...base, source: "local", moved_to: "MEM-1" })).card;
    expect(moved.publishTo).toBeUndefined();
    expect(moved.movedTo).toBe("MEM-1");
    // A source that keeps no `moved_to` publishes nothing.
    expect((await cardOf({ ...base, source: "tracker" })).card.publishTo).toBeUndefined();
  });
});
