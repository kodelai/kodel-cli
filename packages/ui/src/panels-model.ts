/**
 * The panels right of the centre (docs/ui.md, "Panels"): columns of panels, a panel with tabs, a tab with the trail of
 * what was opened inside it. Opening places a panel by the rules below; dragging and resizing change the layout as the
 * person wants, and kodel only shrinks it when the window gets too narrow. Pure, so a test reads it without a browser.
 */
import type { WinRef } from "./workspace-model";

/** The narrowest panel, the narrowest centre beside the panels, the lowest panel of a stack. */
export const PANEL_MIN = 320;
export const CENTER_MIN = 340;
export const ROW_MIN = 200;
/** The width a new column takes at most when there is more room. */
export const PANEL_WIDTH = 440;
/** A column of more panels than this shows one at a time, with a switcher on top. */
export const STACK_MAX = 2;

/**
 * Which clicks a panel takes: the task panel takes the tasks opened from the centre or the left, the run panel the
 * runs, the view panel the rest (a file, a step, a workspace). A panel opened with ⌘ is free: only what is opened
 * inside it goes there.
 */
export type Role = "task" | "run" | "view" | "free";

export interface Tab {
  /** What was opened in the tab, the first at the root; the last is shown, and ‹ goes back one. */
  trail: WinRef[];
}

export interface Panel {
  id: number;
  role: Role;
  tabs: Tab[];
  /** The tab shown. */
  on: number;
  /** The panel's share of its column's height. */
  h: number;
}

export interface Column {
  w: number;
  panels: Panel[];
  /** In a column with a switcher: the panel shown. */
  shown?: number;
}

export interface Layout {
  cols: Column[];
  seq: number;
}

export const EMPTY: Layout = { cols: [], seq: 0 };

export const sameRef = (a: WinRef, b: WinRef): boolean =>
  a.kind === b.kind && a.id === b.id && a.project === b.project;

export const roleOf = (ref: WinRef): Role =>
  ref.kind === "task" ? "task" : ref.kind === "run" ? "run" : "view";

export const panelsOf = (l: Layout): Panel[] => l.cols.flatMap((c) => c.panels);

/** What a panel shows: the last of its shown tab's trail. */
export function hereOf(p: Panel): WinRef {
  const t = p.tabs[p.on] ?? p.tabs[0];
  const at = t?.trail[t.trail.length - 1];
  if (at === undefined) throw new Error("a panel without a tab");
  return at;
}

export const usedWidth = (l: Layout): number => l.cols.reduce((n, c) => n + c.w, 0);

/** Whether a panel shows this now (its shown tab ends with it). */
export const shownAnywhere = (l: Layout, ref: WinRef): boolean =>
  panelsOf(l).some((p) => sameRef(hereOf(p), ref));

/** The panel a column shows when it has a switcher: the one chosen, else the last. */
export function shownIn(c: Column): Panel | undefined {
  return c.panels.find((p) => p.id === c.shown) ?? c.panels[c.panels.length - 1];
}

const copy = (l: Layout): Layout => structuredClone(l);
const find = (l: Layout, id: number) => {
  for (const c of l.cols) {
    const p = c.panels.find((x) => x.id === id);
    if (p) return { c, p };
  }
  return undefined;
};

function newPanel(l: Layout, role: Role, ref: WinRef): Panel {
  l.seq += 1;
  return { id: l.seq, role, tabs: [{ trail: [ref] }], on: 0, h: 1 };
}

/** Bring a panel to view: in a column with a switcher, the switcher shows it. */
function show(l: Layout, id: number) {
  const at = find(l, id);
  if (at) at.c.shown = id;
}

/**
 * Put a new panel after `after` (or at the end): a column of its own when one fits in `room` (the width the centre
 * leaves), else under `after` (or the last panel), in its column.
 */
function place(l: Layout, p: Panel, room: number, after?: number) {
  const free = room - usedWidth(l);
  const from = after === undefined ? undefined : find(l, after);
  if (l.cols.length === 0 || free >= PANEL_MIN) {
    const w = Math.max(PANEL_MIN, Math.min(PANEL_WIDTH, l.cols.length === 0 ? room : free));
    const at = from ? l.cols.indexOf(from.c) + 1 : l.cols.length;
    l.cols.splice(at, 0, { w, panels: [p] });
  } else {
    const c = from?.c ?? l.cols[l.cols.length - 1];
    if (c === undefined) return;
    c.panels.splice(from ? c.panels.indexOf(from.p) + 1 : c.panels.length, 0, p);
  }
  show(l, p.id);
}

/**
 * A click in the centre or the left: what is open in a tab already is shown there; else the panel of its role takes it
 * (in place of what its tab shows, or in a new tab with ⇧), else a new panel opens. A new task panel is the first
 * column, beside the centre.
 */
export function openFromMain(
  layout: Layout,
  ref: WinRef,
  opts: { shift?: boolean },
  room: number,
): Layout {
  const l = copy(layout);
  for (const p of panelsOf(l)) {
    const i = p.tabs.findIndex(
      (t) => t.trail.length === 1 && t.trail[0] && sameRef(t.trail[0], ref),
    );
    if (i >= 0) {
      p.on = i;
      show(l, p.id);
      return l;
    }
  }
  const role = roleOf(ref);
  const p = panelsOf(l).find((x) => x.role === role);
  if (p) {
    if (opts.shift) {
      p.tabs.push({ trail: [ref] });
      p.on = p.tabs.length - 1;
    } else p.tabs[p.on] = { trail: [ref] };
    show(l, p.id);
    return l;
  }
  const fresh = newPanel(l, role, ref);
  if (role === "task" && l.cols.length > 0) {
    l.cols.unshift({
      w: Math.max(PANEL_MIN, Math.min(PANEL_WIDTH, room - usedWidth(l))),
      panels: [fresh],
    });
    return fit(l, room);
  }
  place(l, fresh, room);
  return l;
}

/** A click inside a panel: it opens in place, on the tab's trail, or with ⌘ in a new panel after this one. */
export function openInside(
  layout: Layout,
  panel: number,
  ref: WinRef,
  opts: { cmd?: boolean },
  room: number,
): Layout {
  const l = copy(layout);
  const at = find(l, panel);
  if (at === undefined) return openFromMain(layout, ref, {}, room);
  if (opts.cmd) {
    place(l, newPanel(l, "free", ref), room, panel);
    return l;
  }
  const tab = at.p.tabs[at.p.on];
  if (tab === undefined) return l;
  if (!sameRef(hereOf(at.p), ref)) tab.trail.push(ref);
  return l;
}

/** ‹: the tab goes back to what it showed before. */
export function back(layout: Layout, panel: number): Layout {
  const l = copy(layout);
  const tab = (() => {
    const at = find(l, panel);
    return at?.p.tabs[at.p.on];
  })();
  if (tab && tab.trail.length > 1) tab.trail.pop();
  return l;
}

export function closePanel(layout: Layout, panel: number): Layout {
  const l = copy(layout);
  const at = find(l, panel);
  if (at === undefined) return l;
  at.c.panels.splice(at.c.panels.indexOf(at.p), 1);
  if (at.c.panels.length === 0) l.cols.splice(l.cols.indexOf(at.c), 1);
  return l;
}

/** Closes a tab; the last tab closes its panel. */
export function closeTab(layout: Layout, panel: number, tab: number): Layout {
  const at = find(layout, panel);
  if (at === undefined) return layout;
  if (at.p.tabs.length <= 1) return closePanel(layout, panel);
  const l = copy(layout);
  const p = find(l, panel)?.p;
  if (p === undefined) return l;
  p.tabs.splice(tab, 1);
  if (p.on > tab || p.on >= p.tabs.length) p.on = Math.max(0, p.on - 1);
  return l;
}

export function selectTab(layout: Layout, panel: number, tab: number): Layout {
  const l = copy(layout);
  const p = find(l, panel)?.p;
  if (p && tab >= 0 && tab < p.tabs.length) p.on = tab;
  return l;
}

/** The switcher of a column: shows this panel. */
export function showPanel(layout: Layout, panel: number): Layout {
  const l = copy(layout);
  show(l, panel);
  return l;
}

/** Closes what shows this: the tab whose trail ends with it goes back, or closes when it is all the tab held. */
export function closeRef(layout: Layout, ref: WinRef): Layout {
  let l = layout;
  for (const p of panelsOf(layout)) {
    if (!sameRef(hereOf(p), ref)) continue;
    const tab = p.tabs[p.on];
    l = tab && tab.trail.length > 1 ? back(l, p.id) : closeTab(l, p.id, p.on);
  }
  return l;
}

/**
 * When the columns are wider than `room` (a narrower window), they give way down to `PANEL_MIN` each, then the last
 * column goes under the one before it. The layout never grows back by itself: that is the person's to drag.
 */
export function fit(layout: Layout, room: number): Layout {
  if (usedWidth(layout) <= room) return layout;
  const l = copy(layout);
  while (l.cols.length > 1 && usedWidth(l) > room) {
    const over = usedWidth(l) - room;
    const slack = l.cols.reduce((n, c) => n + (c.w - PANEL_MIN), 0);
    if (slack >= over) {
      let left = over;
      for (const c of l.cols) {
        const give = Math.min(c.w - PANEL_MIN, Math.ceil(((c.w - PANEL_MIN) / slack) * over), left);
        c.w -= give;
        left -= give;
      }
      break;
    }
    const last = l.cols.pop();
    const before = l.cols[l.cols.length - 1];
    if (last && before) before.panels.push(...last.panels);
  }
  const only = l.cols.length === 1 ? l.cols[0] : undefined;
  if (only) only.w = Math.max(PANEL_MIN, Math.min(only.w, room));
  return l;
}

/**
 * The line left of column `ci` dragged to width `w`: it trades width with the column before it, or for the first
 * column with the centre, never past `PANEL_MIN` or the centre's `room`.
 */
export function resizeColumn(layout: Layout, ci: number, w: number, room: number): Layout {
  const l = copy(layout);
  const c = l.cols[ci];
  if (c === undefined) return l;
  const prev = l.cols[ci - 1];
  if (prev) {
    const both = prev.w + c.w;
    c.w = Math.round(Math.max(PANEL_MIN, Math.min(w, both - PANEL_MIN)));
    prev.w = both - c.w;
  } else {
    c.w = Math.round(Math.max(PANEL_MIN, Math.min(w, room - (usedWidth(l) - c.w))));
  }
  return l;
}

/**
 * The line above panel `i` of column `ci` dragged: `above` is the height in pixels the panel over it gets, of the
 * two panels' `total`; neither gets less than `ROW_MIN`.
 */
export function resizeRows(
  layout: Layout,
  ci: number,
  i: number,
  above: number,
  total: number,
): Layout {
  const l = copy(layout);
  const c = l.cols[ci];
  const a = c?.panels[i - 1];
  const b = c?.panels[i];
  if (a === undefined || b === undefined || total <= 0) return l;
  const sum = a.h + b.h;
  const px = Math.max(ROW_MIN, Math.min(total - ROW_MIN, above));
  a.h = (sum * px) / total;
  b.h = sum - a.h;
  return l;
}

/** Where a dragged panel lands: a new column at index `at`, or above or below another panel. */
export type Drop = { kind: "col"; at: number } | { kind: "stack"; panel: number; above: boolean };

/**
 * Moves a panel. A panel taken out of a stack into a column of its own gets the free width, or half of the column it
 * left; one that was alone in its column takes that column's width along.
 */
export function movePanel(layout: Layout, panel: number, to: Drop, room: number): Layout {
  const from = find(layout, panel);
  if (from === undefined) return layout;
  if (to.kind === "stack" && to.panel === panel) return layout;
  const alone = from.c.panels.length === 1;
  const fromIdx = layout.cols.indexOf(from.c);
  let l = closePanel(layout, panel);
  l = copy(l);
  const p = structuredClone(from.p);
  if (to.kind === "col") {
    let at = to.at;
    if (alone && fromIdx < at) at -= 1;
    const w = alone
      ? from.c.w
      : Math.max(
          PANEL_MIN,
          Math.min(PANEL_WIDTH, Math.max(room - usedWidth(l), Math.floor(from.c.w / 2))),
        );
    l.cols.splice(Math.max(0, Math.min(at, l.cols.length)), 0, { w, panels: [p] });
    return fit(l, room);
  }
  const target = find(l, to.panel);
  if (target === undefined) return layout;
  p.h = 1;
  target.c.panels.splice(target.c.panels.indexOf(target.p) + (to.above ? 0 : 1), 0, p);
  target.c.shown = p.id;
  return l;
}

/** The width the centre keeps at least when a panel opens on its own beside it (the task screen's run). */
export const CENTER_ROOM = 560;

/**
 * Whether opening a place adds its panel by itself: always when there are panels already (the run panel takes it),
 * otherwise only when the centre keeps `CENTER_ROOM` beside a new panel. `free` is the width right of the left column.
 */
export const roomForPanel = (l: Layout, free: number): boolean =>
  l.cols.length > 0 || free - CENTER_ROOM >= PANEL_MIN;

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A panel as the page draws it, to find where a drop lands. */
export interface PanelBox extends Rect {
  panel: number;
  col: number;
}

/**
 * Where a panel dragged to (x, y) lands, and the place to mark: the outer quarter of a panel's side (90 px at most)
 * makes a new column on that side; its top or bottom half puts the dragged panel above or below it; the last 60 px of
 * the centre make it the first column.
 */
export function dropAt(
  x: number,
  y: number,
  boxes: readonly PanelBox[],
  center: Rect | undefined,
  dragged: number,
): { drop: Drop; mark: Rect } | undefined {
  for (const b of boxes) {
    if (x < b.left || x > b.left + b.width || y < b.top || y > b.top + b.height) continue;
    const side = Math.min(90, b.width / 4);
    if (x < b.left + side) {
      return {
        drop: { kind: "col", at: b.col },
        mark: { left: b.left, top: b.top, width: side, height: b.height },
      };
    }
    if (x > b.left + b.width - side) {
      return {
        drop: { kind: "col", at: b.col + 1 },
        mark: { left: b.left + b.width - side, top: b.top, width: side, height: b.height },
      };
    }
    if (b.panel === dragged) return undefined;
    const above = y < b.top + b.height / 2;
    return {
      drop: { kind: "stack", panel: b.panel, above },
      mark: {
        left: b.left,
        top: above ? b.top : b.top + b.height / 2,
        width: b.width,
        height: b.height / 2,
      },
    };
  }
  if (center === undefined) return undefined;
  const right = center.left + center.width;
  if (x >= right - 60 && x <= right && y >= center.top && y <= center.top + center.height) {
    return {
      drop: { kind: "col", at: 0 },
      mark: { left: right - 60, top: center.top, width: 60, height: center.height },
    };
  }
  return undefined;
}
