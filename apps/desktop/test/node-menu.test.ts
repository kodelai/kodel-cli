/** The nodes of the window as the switch at the top of the left column shows them (TASK-NSHZ, `node/menu.ts`). */
import { expect, test } from "bun:test";
import type { NodesAnswer } from "../src/bridge.ts";
import { countKey, nodeMenu, openStateOf, whereOf, withoutNode } from "../src/node/menu.ts";

const LIST: NodesAnswer = {
  current: "box",
  nodes: [
    { id: "local", kind: "local", name: "This node", address: "/run/node.sock" },
    { id: "box", kind: "remote", name: "kodel-box", address: "https://kodel-box.lab:4317" },
    { id: "build", kind: "remote", name: "build-1", address: "https://build-1.lab" },
  ],
  setup: { local: "on", onboarding: false, canStart: true },
};

const noop = () => undefined;
const input = (over: Partial<Parameters<typeof nodeMenu>[0]> = {}) => ({
  list: LIST,
  openState: "live" as const,
  waiting: {
    [countKey("box", "p")]: 2,
    [countKey("box", "q")]: 1,
    [countKey("local", "p")]: 0,
  },
  openReady: true,
  select: noop,
  settings: noop,
  add: noop,
  setupLocal: noop,
  ...over,
});

test("tasknshz_every_node_is_a_row_with_where_it_is_its_state_and_what_waits", () => {
  const menu = nodeMenu(input());
  expect(menu.open).toBe("box");
  expect(menu.rows).toEqual([
    {
      id: "local",
      name: "This node",
      kind: "local",
      where: "this computer",
      state: "live",
      waiting: 0,
    },
    {
      id: "box",
      name: "kodel-box",
      kind: "remote",
      where: "kodel-box.lab:4317",
      state: "live",
      waiting: 3,
    },
    // Its stream in the background has said nothing yet: the window does not know.
    {
      id: "build",
      name: "build-1",
      kind: "remote",
      where: "build-1.lab",
      state: "unknown",
      waiting: null,
    },
  ]);
});

test("tasknshz_the_open_node_counts_only_while_its_screens_show_it", () => {
  const menu = nodeMenu(input({ openReady: false, openState: "down" }));
  const open = menu.rows.find((r) => r.id === "box");
  expect(open?.state).toBe("down");
  expect(open?.waiting).toBeNull();
});

test("tasknshz_the_open_nodes_state_comes_from_what_the_shell_found", () => {
  expect(openStateOf("ready")).toBe("live");
  expect(openStateOf("connecting")).toBe("starting");
  expect(openStateOf("starting")).toBe("starting");
  expect(openStateOf("unreachable")).toBe("down");
  expect(openStateOf("start_failed")).toBe("down");
  expect(openStateOf("api_mismatch")).toBe("error");
  expect(openStateOf("error")).toBe("error");
});

test("tasknshz_the_build_hint_rides_with_the_menu", () => {
  const hint = { update: "node" as const, text: "This node runs kodel 0.1.0-beta.2" };
  expect(nodeMenu(input({ hint })).hint).toEqual(hint);
  expect("hint" in nodeMenu(input())).toBe(false);
});

test("tasknshz_where_a_node_is_and_its_counts_without_it", () => {
  expect(whereOf("local", "/x/node.sock")).toBe("this computer");
  expect(whereOf("remote", "not a url")).toBe("not a url");
  expect(Object.keys(withoutNode(input().waiting, "box"))).toEqual([countKey("local", "p")]);
});

test("tasknshz_this_machine_not_set_up_rides_with_the_menu", () => {
  const off = nodeMenu(input({ list: { ...LIST, setup: { ...LIST.setup, local: "off" } } }));
  expect(off.local).toBe("off");
  expect(off.setupLocal).toBeDefined();
});
