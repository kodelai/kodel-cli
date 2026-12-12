/** @jsxImportSource preact */
/**
 * Adding a node: pairing one that runs (`PairScreen`), or installing one on a server over SSH (`SshWizard`). The same
 * screen in the workspace ("Add a node…" of the node switch), on the first run and in a window that shows no node.
 */
import { useState } from "preact/hooks";
import type { NodesAnswer } from "../bridge.ts";
import { PairScreen } from "./picker.tsx";
import { SshWizard } from "./ssh-wizard.tsx";

export function AddNode(props: {
  pair(address: string, code: string, name?: string): Promise<NodesAnswer>;
  /** A node was paired or installed and is open in this window: the new list. */
  onAdded(list: NodesAnswer): void;
  onCancel(): void;
  /** The strip that moves the window (macOS). */
  drag: boolean;
  /** Shown in the middle of the workspace, beside its left column. */
  embedded?: boolean;
  /** Which way first. */
  start?: "pair" | "install";
}) {
  const [way, setWay] = useState<"pair" | "install">(props.start ?? "pair");
  const switcher = (
    <div class="add-node-ways" role="tablist">
      <button
        type="button"
        role="tab"
        id="add-node-pair"
        aria-selected={way === "pair"}
        onClick={() => setWay("pair")}
      >
        Connect a running node
      </button>
      <button
        type="button"
        role="tab"
        id="add-node-install"
        aria-selected={way === "install"}
        onClick={() => setWay("install")}
      >
        Install on a server over SSH
      </button>
    </div>
  );
  // One frame for both ways, so the switch stays where it is when the person changes the way.
  return (
    <div
      class={`add-node ${props.embedded ? "node-pair-place" : "ws-solo ws-ap-place"}`}
      data-way={way}
      data-tauri-drag-region
    >
      {props.drag && !props.embedded ? <div class="desktop-drag" data-tauri-drag-region /> : null}
      {switcher}
      {way === "pair" ? (
        <PairScreen
          pair={props.pair}
          onPaired={props.onAdded}
          onCancel={props.onCancel}
          drag={false}
          embedded
        />
      ) : (
        <SshWizard onInstalled={props.onAdded} onCancel={props.onCancel} />
      )}
    </div>
  );
}
