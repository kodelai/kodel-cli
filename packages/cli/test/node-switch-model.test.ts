/** The words of the node switch at the top of the left column (TASK-NSHZ), without a browser. */
import { expect, test } from "bun:test";
import type { NodeMenu, NodeRow } from "../../ui/src/node-menu";
import {
  buttonLine,
  hasMenu,
  openRow,
  rowLine,
  stateWord,
  waitingAll,
} from "../../ui/src/node-switch-model";

const row = (over: Partial<NodeRow> & { id: string }): NodeRow => ({
  name: over.id,
  kind: "remote",
  where: `${over.id}.lab`,
  state: "unknown",
  waiting: null,
  ...over,
});

const menu = (over: Partial<NodeMenu> = {}): NodeMenu => ({
  open: "box",
  rows: [
    row({ id: "local", name: "This node", kind: "local", where: "this computer", waiting: 1 }),
    row({ id: "box", state: "live", waiting: 3 }),
    row({ id: "build", state: "unknown" }),
  ],
  select: () => undefined,
  settings: () => undefined,
  add: () => undefined,
  ...over,
});

test("tasknshz_the_button_names_where_the_open_node_is_and_what_waits_on_every_node", () => {
  const m = menu();
  expect(openRow(m)?.id).toBe("box");
  expect(waitingAll(m)).toBe(4);
  expect(buttonLine(m)).toBe("box.lab · 4 waiting");
  expect(buttonLine(menu({ rows: [row({ id: "box", state: "live", waiting: 0 })] }))).toBe(
    "box.lab",
  );
});

test("tasknshz_an_open_node_that_is_not_live_says_its_state_in_a_word", () => {
  for (const [state, word] of [
    ["down", "not answering"],
    ["error", "needs attention"],
    ["starting", "connecting…"],
  ] as const) {
    expect(buttonLine(menu({ rows: [row({ id: "box", state, waiting: 2 })] }))).toBe(word);
    expect(stateWord(state)?.word).toBe(word);
  }
  expect(stateWord("unknown")).toBeUndefined();
});

test("tasknshz_a_row_says_where_the_node_is_and_which_window_shows_it_where_there_are_windows", () => {
  const one = menu();
  expect(rowLine(one.rows[1] as NodeRow, one)).toBe("box.lab");
  const windows = menu({ openInNewWindow: () => undefined });
  expect(rowLine(windows.rows[1] as NodeRow, windows)).toBe("box.lab · this window");
  expect(rowLine(row({ id: "x", openElsewhere: true }), windows)).toBe(
    "x.lab · open in another window",
  );
  expect(rowLine(row({ id: "s", kind: "ssh", where: "kodel-box" }), one)).toBe(
    "through SSH · kodel-box",
  );
});

test("tasknshz_this_machine_not_set_up_says_so", () => {
  const m = menu({ local: "off" });
  expect(rowLine(m.rows[0] as NodeRow, m)).toBe("not set up");
  expect(rowLine(m.rows[0] as NodeRow, menu({ local: "on" }))).toBe("this computer");
});

test("tasknshz_the_switch_opens_a_menu_only_when_there_is_somewhere_to_go", () => {
  expect(hasMenu(menu())).toBe(true);
  const only = menu({ rows: [row({ id: "box", state: "live" })] });
  expect(hasMenu(only)).toBe(true);
  const { add: _add, ...withoutAdd } = only;
  expect(hasMenu(withoutAdd)).toBe(false);
  const { select: _select, add: _add2, ...page } = menu();
  expect(hasMenu(page)).toBe(false);
});

test("tasknshz_an_open_node_that_is_not_listed_falls_back_to_the_first", () => {
  expect(openRow(menu({ open: "gone" }))?.id).toBe("local");
  expect(buttonLine(menu({ rows: [] }))).toBe("");
});
