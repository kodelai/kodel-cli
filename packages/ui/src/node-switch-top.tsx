/** @jsxImportSource preact */
/**
 * The node the window shows, at the top of the left column, above its projects: its name, its state in a word and
 * what waits, and a menu of the other nodes, their settings and the way to add one (`docs/ui.md`). The words are in
 * `node-switch-model.ts`; what the nodes are, and what a choice does, the platform says (`Platform.nodes`).
 */
import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icons";
import type { NodeMenu, NodeRow } from "./node-menu";
import {
  buttonLine,
  hasMenu,
  notSetUp,
  openRow,
  rowLine,
  stateWord,
  waitingAll,
} from "./node-switch-model";

/** The color of a node's dot: the word beside it says the same. */
const dotOf = (row: NodeRow): string =>
  row.state === "live"
    ? "d-done"
    : row.state === "down" || row.state === "error"
      ? "d-fail"
      : row.state === "starting"
        ? "d-wait"
        : "d-off";

export function NodeSwitchTop(props: { menu: NodeMenu }) {
  const { menu } = props;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // A click anywhere else, or Escape, closes the menu.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const row = openRow(menu);
  if (row === undefined) return null;
  const state = stateWord(row.state);
  const waiting = waitingAll(menu);
  const head = (
    <>
      <span class={`ws-dot ${dotOf(row)}`} />
      <span class="ws-pt">
        <span class="ws-pn">{row.name}</span>
        <span class={`ws-ps ${row.state === "live" ? "" : (state?.tone ?? "")}`.trim()}>
          {buttonLine(menu)}
        </span>
      </span>
    </>
  );

  // One node and nowhere to go (the web page of a node): its name and its settings, no menu.
  if (!hasMenu(menu)) {
    return (
      <div class="ws-nsw" id="ws-node" data-state={row.state} data-node={row.id}>
        <div class="ws-nswbtn ws-nswstill">
          {head}
          <button
            type="button"
            class="ws-nswgear"
            id="ws-node-settings"
            title={`Settings of ${row.name}`}
            aria-label={`Settings of ${row.name}`}
            onClick={() => menu.settings(row.id)}
          >
            <Icon name="gear" size={14} />
          </button>
        </div>
      </div>
    );
  }

  const close = (then: () => void) => {
    setOpen(false);
    then();
  };
  /** Arrows move between the menu's items, as in a menu of the system. */
  const onMenuKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...(list.current?.querySelectorAll<HTMLElement>("[data-nsw-item]") ?? [])];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? at + 1 : at - 1;
    items[(next + items.length) % items.length]?.focus();
  };
  return (
    <div class="ws-nsw" id="ws-node" data-state={row.state} data-node={row.id} ref={box}>
      <button
        type="button"
        id="ws-node-switch"
        class="ws-nswbtn"
        aria-haspopup="true"
        aria-expanded={open}
        title={waiting > 0 ? `${waiting} waiting on your nodes` : undefined}
        onClick={() => setOpen(!open)}
      >
        {head}
        <span class="ws-chev">▾</span>
      </button>
      {open ? (
        <div class="ws-nswmenu" id="ws-node-menu" role="menu" ref={list} onKeyDown={onMenuKey}>
          {menu.rows.map((r) => {
            const off = notSetUp(r, menu);
            const word = off ? undefined : stateWord(r.state);
            return (
              <Fragment key={r.id}>
                <div
                  class="ws-nswrow"
                  data-node={r.id}
                  data-kind={r.kind}
                  data-state={off ? "off" : r.state}
                  aria-current={r.id === menu.open}
                >
                  <button
                    type="button"
                    class="ws-nswpick"
                    data-nsw-item
                    onClick={(e) =>
                      close(() => {
                        if (e.shiftKey && menu.openInNewWindow) menu.openInNewWindow(r.id);
                        else if (off) menu.setupLocal?.();
                        else menu.select?.(r.id);
                      })
                    }
                  >
                    <span class={`ws-dot ${off ? "d-off" : dotOf(r)}`} />
                    <span class="ws-pt">
                      <span class="ws-pn">{r.name}</span>
                      <span class="ws-ps">
                        {rowLine(r, menu)}
                        {word && r.state !== "live" ? (
                          <span class={`ws-nswword ${word.tone}`}> · {word.word}</span>
                        ) : null}
                        {off && menu.setupLocal ? <span class="ws-nswword"> · Set up</span> : null}
                      </span>
                    </span>
                    {r.waiting ? <span class="ws-count">{r.waiting}</span> : null}
                  </button>
                  <button
                    type="button"
                    class="ws-nswgear"
                    data-settings={r.id}
                    title={`Settings of ${r.name}`}
                    aria-label={`Settings of ${r.name}`}
                    onClick={() => close(() => menu.settings(r.id))}
                  >
                    <Icon name="gear" size={14} />
                  </button>
                </div>
                {r.id === menu.open && menu.hint ? (
                  <p id="node-build-hint" class="ws-nswhint" data-update={menu.hint.update}>
                    {menu.hint.text}
                  </p>
                ) : null}
              </Fragment>
            );
          })}
          {menu.add ? (
            <>
              <div class="ws-nswsep" />
              <button
                type="button"
                class="ws-nswadd"
                id="node-add"
                data-nsw-item
                onClick={() => close(() => menu.add?.())}
              >
                <span class="ws-lbl">+ Add a node…</span>
              </button>
            </>
          ) : null}
          {menu.openInNewWindow ? (
            <p class="ws-nswtip">⇧-click a node to open it in a new window</p>
          ) : null}
        </div>
      ) : null}
      {menu.hint && !open ? (
        <span class="ws-nswflag" id="node-build-flag" data-update={menu.hint.update}>
          {menu.hint.update === "node" ? "Update the node" : "Update the app"}
        </span>
      ) : null}
    </div>
  );
}
