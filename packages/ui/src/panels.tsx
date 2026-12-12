/** @jsxImportSource preact */
/**
 * The panels right of the centre (docs/ui.md, "Panels"): the columns of panels-model.ts as the page draws them, with
 * their tabs, the ‹ back of a tab, the switcher of a column of three, and the drag that moves a panel or resizes a
 * column or a stack. What a panel shows is drawn by `body`, which the workspace gives.
 */
import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import {
  back,
  type Column,
  closePanel,
  closeTab,
  dropAt,
  hereOf,
  type Layout,
  movePanel,
  type Panel,
  type Rect,
  resizeColumn,
  resizeRows,
  STACK_MAX,
  selectTab,
  shownIn,
  showPanel,
  usedWidth,
} from "./panels-model";
import type { WinRef } from "./workspace-model";

/** The words of a panel: its kind and short title, for a tab, the switcher and the ‹ back. */
export interface RefWords {
  kind: string;
  title: string;
  tip: string;
}

/** The head of a panel, given its title by what it shows (a file adds its counts). */
export type PanelHead = (title: ComponentChildren, tip: string) => ComponentChildren;

export function Panels(props: {
  layout: Layout;
  room: number;
  /** A phone: one panel at a time over the whole screen, the others in the switcher; nothing to drag. */
  phone?: boolean;
  onLayout: (l: Layout) => void;
  words: (ref: WinRef) => RefWords;
  /** What a panel shows; `head` draws the line above it, with the ‹ back when the tab went `deep`er. */
  body: (ref: WinRef, head: PanelHead, deep: boolean) => ComponentChildren;
}) {
  const { layout } = props;
  const set = props.onLayout;
  const [mark, setMark] = useState<Rect | undefined>();
  const [dragging, setDragging] = useState<number | undefined>();
  const ghost = useRef<HTMLDivElement>(null);

  const startMove = (e: PointerEvent, p: Panel) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    const x0 = e.clientX;
    const y0 = e.clientY;
    let moving = false;
    let target: ReturnType<typeof dropAt>;
    const boxes = () =>
      [...document.querySelectorAll<HTMLElement>("#ws-windows [data-panel]")].map((el) => {
        const r = el.getBoundingClientRect();
        return {
          panel: Number(el.dataset.panel),
          col: Number(el.dataset.col),
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
        };
      });
    const move = (m: PointerEvent) => {
      if (!moving && Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return;
      if (!moving) {
        moving = true;
        setDragging(p.id);
        document.body.classList.add("ws-moving");
      }
      if (ghost.current) {
        ghost.current.style.left = `${m.clientX + 12}px`;
        ghost.current.style.top = `${m.clientY + 12}px`;
      }
      const center = document.querySelector(".ws-center")?.getBoundingClientRect();
      target = dropAt(m.clientX, m.clientY, boxes(), center, p.id);
      setMark(target?.mark);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.classList.remove("ws-moving");
      setDragging(undefined);
      setMark(undefined);
      if (moving && target) set(movePanel(layout, p.id, target.drop, props.room));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const startColumn = (e: PointerEvent, ci: number, c: Column) => {
    e.preventDefault();
    const base = layout;
    const x0 = e.clientX;
    document.body.classList.add("ws-resizing");
    const move = (m: PointerEvent) => set(resizeColumn(base, ci, c.w + x0 - m.clientX, props.room));
    const up = () => {
      document.body.classList.remove("ws-resizing");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const startRows = (e: PointerEvent, ci: number, i: number) => {
    e.preventDefault();
    const base = layout;
    const col = (e.currentTarget as HTMLElement).parentElement;
    const panels = col ? [...col.querySelectorAll<HTMLElement>(":scope > [data-panel]")] : [];
    const a = panels[i - 1]?.offsetHeight ?? 0;
    const b = panels[i]?.offsetHeight ?? 0;
    const y0 = e.clientY;
    document.body.classList.add("ws-resizing-rows");
    const move = (m: PointerEvent) => set(resizeRows(base, ci, i, a + m.clientY - y0, a + b));
    const up = () => {
      document.body.classList.remove("ws-resizing-rows");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const panel = (p: Panel, ci: number, flex: number) => {
    const here = hereOf(p);
    const tab = p.tabs[p.on];
    const before = tab && tab.trail.length > 1 ? tab.trail[tab.trail.length - 2] : undefined;
    // A tab is named by what it opened with; the head says how deep it went.
    const w = props.words(tab?.trail[0] ?? here);
    const head: PanelHead = (title, tip) => (
      <div class="ws-phead">
        {before ? (
          <button
            type="button"
            class="ws-pback"
            title={`Back to ${props.words(before).tip}`}
            onClick={() => set(back(layout, p.id))}
          >
            ‹ {props.words(before).title}
          </button>
        ) : null}
        <span class="ws-wt" title={tip}>
          {title}
        </span>
      </div>
    );
    return (
      <section
        key={p.id}
        class={`ws-win ws-panel${dragging === p.id ? " dragging" : ""}${here.kind === "file" || here.kind === "wfile" ? " file" : ""}`}
        data-panel={p.id}
        data-col={ci}
        data-role={p.role}
        data-window={`${here.kind}:${here.id}`}
        data-project={here.project}
        style={{ flex: `${flex} 1 0` }}
      >
        <div
          class="ws-pbar"
          title="Drag to move the panel"
          onPointerDown={(e) => (props.phone ? undefined : startMove(e as PointerEvent, p))}
        >
          <span class="ws-pgrip" aria-hidden="true">
            ⠿
          </span>
          <span class="ws-wk">{w.kind}</span>
          <div class="ws-ptabs" role="tablist" aria-label={`Tabs of the ${w.kind} panel`}>
            {p.tabs.map((t, i) => {
              const root = t.trail[0];
              if (root === undefined) return null;
              const rw = props.words(root);
              return (
                <div key={i} class={`ws-ptab${i === p.on ? " on" : ""}`} title={rw.tip}>
                  <button
                    type="button"
                    role="tab"
                    class="ws-ptab-t"
                    aria-selected={i === p.on}
                    onClick={() => set(selectTab(layout, p.id, i))}
                  >
                    {rw.title}
                  </button>
                  {p.tabs.length > 1 ? (
                    <button
                      type="button"
                      class="ws-ptx"
                      aria-label={`Close the tab ${rw.title}`}
                      onClick={() => set(closeTab(layout, p.id, i))}
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
          <button
            type="button"
            class="ws-wx"
            aria-label="Close"
            title="Close the panel"
            onClick={() => set(closePanel(layout, p.id))}
          >
            ×
          </button>
        </div>
        {props.body(here, head, before !== undefined)}
      </section>
    );
  };

  const used = usedWidth(layout);
  return (
    <aside
      class="ws-right ws-panels"
      id="ws-windows"
      aria-label="Windows"
      style={props.phone ? undefined : { width: `${used}px` }}
    >
      {layout.cols.map((c, ci) => {
        const grip = (
          <button
            type="button"
            class="ws-colgrip"
            aria-label="Width of the column"
            title="Drag to change the width"
            onPointerDown={(e) => startColumn(e as PointerEvent, ci, c)}
            onKeyDown={(e) => {
              // Arrows move the edge by 16 px, as a drag would.
              const step = e.key === "ArrowLeft" ? 16 : e.key === "ArrowRight" ? -16 : 0;
              if (step === 0) return;
              e.preventDefault();
              set(resizeColumn(layout, ci, c.w + step, props.room));
            }}
          />
        );
        if (c.panels.length > (props.phone ? 1 : STACK_MAX)) {
          const shown = shownIn(c);
          return (
            <div
              class="ws-pcol switch"
              style={props.phone ? undefined : { width: `${c.w}px` }}
              data-col={ci}
              key={c.panels[0]?.id}
            >
              {grip}
              <div class="ws-pswitch" role="tablist" aria-label="Panels of this column">
                {c.panels.map((p) => {
                  const w = props.words(hereOf(p));
                  return (
                    <button
                      type="button"
                      role="tab"
                      key={p.id}
                      aria-selected={p === shown}
                      class={p === shown ? "on" : ""}
                      title={w.tip}
                      onClick={() => set(showPanel(layout, p.id))}
                    >
                      {w.title}
                    </button>
                  );
                })}
              </div>
              {shown ? panel(shown, ci, 1) : null}
            </div>
          );
        }
        return (
          <div
            class="ws-pcol"
            style={props.phone ? undefined : { width: `${c.w}px` }}
            data-col={ci}
            key={c.panels[0]?.id}
          >
            {grip}
            {c.panels.map((p, i) => [
              i > 0 ? (
                <button
                  type="button"
                  key={`g${p.id}`}
                  class="ws-rowgrip"
                  aria-label="Height of the panels"
                  title="Drag to change the heights"
                  onPointerDown={(e) => startRows(e as PointerEvent, ci, i)}
                />
              ) : null,
              panel(p, ci, p.h),
            ])}
          </div>
        );
      })}
      {mark ? (
        <div
          class="ws-dropmark"
          style={{
            left: `${mark.left}px`,
            top: `${mark.top}px`,
            width: `${mark.width}px`,
            height: `${mark.height}px`,
          }}
        />
      ) : null}
      {dragging !== undefined ? (
        <div class="ws-pghost" ref={ghost}>
          {(() => {
            const p = layout.cols.flatMap((c) => c.panels).find((x) => x.id === dragging);
            return p ? props.words(hereOf(p)).tip : "";
          })()}
        </div>
      ) : null}
    </aside>
  );
}
