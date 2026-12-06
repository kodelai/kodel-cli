import { expect, test } from "bun:test";
import type { EventHandlers, NodeClient } from "@kodel-ai/node-client";
import { teeHandlers, watchedClient } from "../src/node/watch.ts";

function recorder() {
  const seen: string[] = [];
  return {
    seen,
    watch: {
      waiting: (project: string, count: number) => seen.push(`waiting ${project} ${count}`),
      runs: (project: string, sessions: unknown[]) =>
        seen.push(`runs ${project} ${sessions.length}`),
      changed: () => seen.push("changed"),
    },
  };
}

test("runs events give the shell the waiting count, then reach the screens as they came", () => {
  const { seen, watch } = recorder();
  const screens: string[] = [];
  const tee = teeHandlers({ events: { runs: (raw) => screens.push(raw) } }, watch);
  const raw = JSON.stringify({
    project: "etude",
    sessions: [{ status: "waiting" }, { status: "running" }, null, { status: "waiting" }],
  });
  tee.events.runs?.(raw);
  tee.events.runs?.("not json");
  const odd = JSON.stringify({ project: "notes", sessions: "nope" });
  tee.events.runs?.(odd);
  expect(seen).toEqual(["waiting etude 2", "runs etude 3", "waiting notes 0", "runs notes 0"]);
  expect(screens).toEqual([raw, "not json", odd]);
});

test("a node event or a failed stream makes the shell check the node, and the screens still hear it", () => {
  const { seen, watch } = recorder();
  const screens: string[] = [];
  const tee = teeHandlers(
    { events: { node: () => screens.push("node") }, error: () => screens.push("error") },
    watch,
  );
  tee.events.node?.("{}");
  tee.error?.();
  expect(seen).toEqual(["changed", "changed"]);
  expect(screens).toEqual(["node", "error"]);
});

test("the watched client opens the node's one stream, with the handlers teed", () => {
  const { seen, watch } = recorder();
  let opened: EventHandlers | undefined;
  const client = {
    nodeEvents: (h: EventHandlers) => {
      opened = h;
      return { close() {} };
    },
  } as unknown as NodeClient;
  watchedClient(client, watch).nodeEvents({ events: {} });
  opened?.events.runs?.(JSON.stringify({ project: "p", sessions: [] }));
  expect(seen).toEqual(["waiting p 0", "runs p 0"]);
});

test("task_zdxq_a_running_run_whose_agent_exited_counts_as_waiting", () => {
  const { seen, watch } = recorder();
  const tee = teeHandlers({ events: {} }, watch);
  tee.events.runs?.(
    JSON.stringify({
      project: "etude",
      sessions: [
        { status: "running", agentExited: { agent: "kw-r_1", label: "exited (1)" } },
        { status: "running" },
        { status: "waiting" },
      ],
    }),
  );
  expect(seen[0]).toBe("waiting etude 2");
});
