/** The nodes of the window as the switch at the top of the left column shows them (TASK-NSHZ, `node/menu.ts`). */
import { expect, test } from "bun:test";
import type { NodesAnswer } from "../src/bridge.ts";
import { type MenuInput, nodeMenu, openStateOf, whereOf } from "../src/node/menu.ts";

const LIST: NodesAnswer = {
  current: "box",
  nodes: [
    {
      id: "local",
      kind: "local",
      name: "This node",
      address: "/run/node.sock",
      openElsewhere: true,
    },
    {
      id: "box",
      kind: "remote",
      name: "kodel-box",
      address: "https://kodel-box.lab:4317",
      openElsewhere: false,
    },
    {
      id: "build",
      kind: "remote",
      name: "build-1",
      address: "https://build-1.lab",
      openElsewhere: false,
    },
  ],
  setup: { local: "on", onboarding: false, canStart: true },
};

const noop = () => undefined;
const input = (over: Partial<MenuInput> = {}): MenuInput => ({
  list: LIST,
  openState: "live",
  counts: { box: { waiting: 3, live: true }, local: { waiting: 1, live: true } },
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
      waiting: 1,
      openElsewhere: true,
    },
    {
      id: "box",
      name: "kodel-box",
      kind: "remote",
      where: "kodel-box.lab:4317",
      state: "live",
      waiting: 3,
    },
    // The app's watch has said nothing of it yet: the window does not know.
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

test("tasknshz_a_node_whose_stream_is_down_is_not_known_to_wait", () => {
  const menu = nodeMenu(input({ counts: { build: { waiting: 2, live: false } } }));
  const build = menu.rows.find((r) => r.id === "build");
  expect(build?.state).toBe("down");
  expect(build?.waiting).toBeNull();
});

test("tasknshz_the_open_nodes_state_comes_from_what_the_shell_found", () => {
  expect(nodeMenu(input({ openState: "down" })).rows[1]?.state).toBe("down");
  expect(openStateOf("ready")).toBe("live");
  expect(openStateOf("connecting")).toBe("starting");
  expect(openStateOf("starting")).toBe("starting");
  expect(openStateOf("unreachable")).toBe("down");
  expect(openStateOf("start_failed")).toBe("down");
  expect(openStateOf("api_mismatch")).toBe("error");
  expect(openStateOf("error")).toBe("error");
});

test("tasknshz_the_build_hint_this_machine_and_new_windows_ride_with_the_menu", () => {
  const hint = { update: "node" as const, text: "This node runs kodel 0.1.0-beta.2" };
  expect(nodeMenu(input({ hint })).hint).toEqual(hint);
  expect("hint" in nodeMenu(input())).toBe(false);
  const off = nodeMenu(input({ list: { ...LIST, setup: { ...LIST.setup, local: "off" } } }));
  expect(off.local).toBe("off");
  expect("openInNewWindow" in off).toBe(false);
  expect(nodeMenu(input({ openInNewWindow: noop })).openInNewWindow).toBeDefined();
});

test("tasknshz_where_a_node_is", () => {
  expect(whereOf("local", "/x/node.sock")).toBe("this computer");
  expect(whereOf("remote", "not a url")).toBe("not a url");
});

test("tasknshz_a_node_reached_through_ssh_says_its_server", () => {
  expect(whereOf("ssh", "ssh://deploy@kodel-box:2222")).toBe("deploy@kodel-box:2222");
  const list: NodesAnswer = {
    ...LIST,
    nodes: [
      {
        id: "box",
        kind: "ssh",
        name: "kodel-box",
        address: "ssh://deploy@kodel-box",
        openElsewhere: false,
      },
    ],
  };
  const row = nodeMenu(input({ list })).rows[0];
  expect(row?.kind).toBe("ssh");
  expect(row?.where).toBe("deploy@kodel-box");
});
