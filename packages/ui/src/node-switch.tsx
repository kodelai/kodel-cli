/** @jsxImportSource preact */
/**
 * The node the window shows, and the switch to another one, at the top of a screen with no left column (the screen
 * that adds a project): without it, a node with no project would hold the window.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { usePlatform } from "./context";

export function NodeSwitch(props: { live: boolean }) {
  const platform = usePlatform();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  if (!platform.nodes) return null;
  return (
    <div class="ws-nodeswitch" id="ws-node-switch" ref={box}>
      <button
        type="button"
        class="ws-nodeswitch-btn"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen(!open)}
      >
        <span class={`ws-dot ${props.live ? "d-done" : "d-fail"}`} />
        <span>{platform.nodeName ?? "Node"}</span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 4l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" />
        </svg>
      </button>
      {open ? <div class="ws-nodeswitch-list">{platform.nodes({ live: props.live })}</div> : null}
    </div>
  );
}
