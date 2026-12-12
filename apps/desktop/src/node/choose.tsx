/** @jsxImportSource preact */
/**
 * A window that shows no node yet (File → New Window, the tray's "New window", or its node was forgotten): which node
 * it opens. One window per node: a node another window shows is marked so, and choosing it brings that window forward
 * and closes this one (`node_select`). A node that does not answer can be chosen all the same; the window then says
 * so, as for any node.
 */
import { Icon } from "@kodel-ai/ui";
import { useState } from "preact/hooks";
import type { NodesAnswer } from "../bridge.ts";
import { type NodeCounts, whereOf } from "./menu.ts";
import { PairScreen } from "./picker.tsx";

export function ChooseNode(props: {
  list: NodesAnswer;
  counts: NodeCounts;
  choose(id: string): void;
  pair(address: string, code: string, name?: string): Promise<NodesAnswer>;
  onPaired(list: NodesAnswer): void;
  /** The strip that moves the window (macOS). */
  drag: boolean;
}) {
  const [pairing, setPairing] = useState(false);
  if (pairing) {
    return (
      <PairScreen
        pair={props.pair}
        onPaired={props.onPaired}
        onCancel={() => setPairing(false)}
        drag={props.drag}
      />
    );
  }
  const nodes = props.list.nodes.filter(
    (n) => n.kind !== "local" || props.list.setup.local === "on" || n.openElsewhere,
  );
  const allOpen = nodes.length > 0 && nodes.every((n) => n.openElsewhere);
  return (
    <div class="ws-solo ws-ap-place" id="choose-node" data-tauri-drag-region>
      {props.drag ? <div class="desktop-drag" data-tauri-drag-region /> : null}
      <div class="ws-ap choose-node">
        <div class="ws-ap-top">
          <h1>Which node should this window open?</h1>
          <p class="ws-faint">
            {allOpen
              ? "Every node is open in a window already. Add one, or choose one to bring its window forward."
              : "Each window shows one node. A node open in another window brings that window forward."}
          </p>
        </div>
        <div class="choose-list">
          {nodes.map((n) => {
            const watched = props.counts[n.id];
            const state = watched === undefined ? "" : watched.live ? "live" : "not answering";
            return (
              <button
                type="button"
                key={n.id}
                class="choose-row"
                data-node={n.id}
                data-elsewhere={n.openElsewhere}
                onClick={() => props.choose(n.id)}
              >
                <span
                  class={`ws-dot ${watched === undefined ? "d-off" : watched.live ? "d-done" : "d-fail"}`}
                />
                <span class="ws-pt">
                  <span class="ws-pn">{n.name}</span>
                  <span class="ws-ps">
                    {[whereOf(n.kind, n.address), state, n.openElsewhere ? "open in a window" : ""]
                      .filter((w) => w !== "")
                      .join(" · ")}
                  </span>
                </span>
                {watched?.live && watched.waiting > 0 ? (
                  <span class="ws-count">{watched.waiting}</span>
                ) : null}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          class={`ws-btn ${allOpen ? "primary" : ""}`.trim()}
          id="choose-add"
          onClick={() => setPairing(true)}
        >
          <Icon name="plus" size={14} /> Add a node…
        </button>
      </div>
    </div>
  );
}
