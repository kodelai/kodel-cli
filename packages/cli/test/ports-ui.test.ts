// TASK-WS: the words of the ports of a workspace in its Workspace window.
import { describe, expect, test } from "bun:test";
import type { ForwardItemView } from "@kodel-ai/node-client";
import { forwardBadge, forwardsOf, forwardTitle, PORTS_EMPTY } from "../../ui/src/ports-model";

const f = (over: Partial<ForwardItemView>): ForwardItemView => ({
  id: "a".repeat(32),
  workspace: "w1",
  port: 5173,
  visibility: "owner",
  status: "open",
  created_via: "agent",
  created_at: 1,
  ...over,
});

describe("TASK-WS the ports panel", () => {
  test("tws_a_forward_reads_as_a_badge_and_a_name", () => {
    expect(forwardBadge(f({}))).toEqual({ word: "Open to you", tone: "ok" });
    expect(forwardBadge(f({ visibility: "public" })).word).toBe("Shared");
    expect(forwardBadge(f({ status: "dead" }))).toEqual({ word: "Stopped", tone: "bad" });
    expect(forwardTitle(f({}))).toBe("Port 5173");
    expect(forwardTitle(f({ label: "Vite" }))).toBe("Vite");
  });

  test("tws_the_panel_lists_the_workspaces_own_open_ports_first", () => {
    const list = [
      f({ id: "1", status: "dead" }),
      f({ id: "2" }),
      f({ id: "3", status: "closed" }),
      f({ id: "4", workspace: "w2" }),
    ];
    expect(forwardsOf(list, "w1").map((x) => x.id)).toEqual(["2", "1"]);
    expect(forwardsOf(list, undefined)).toEqual([]);
    expect(PORTS_EMPTY).toContain("agent");
  });
});
