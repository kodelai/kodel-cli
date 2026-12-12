/** @jsxImportSource preact */
/**
 * The first run (`docs/desktop.md`, "The first run"): where Kodel runs the tasks, asked once, when nothing is set up
 * and no node answers on this machine (`nodes_list`'s `setup`). This computer starts its own node; a server is
 * reached by pairing a node that runs there. The answer is kept in Rust (`node_setup`); a second node is added later
 * from the node switch.
 */
import { Icon } from "@kodel-ai/ui";
import { useState } from "preact/hooks";
import type { NodesAnswer } from "../bridge.ts";
import { AddNode } from "./add-node.tsx";

export function Onboarding(props: {
  /** Why this computer cannot run the node from the app, if it cannot (no kodel in it, a socket it was pointed at). */
  localBlocked?: string | undefined;
  /** The person chose this computer: the shell keeps it and starts the node. */
  useThisComputer(): Promise<void>;
  pair(address: string, code: string, name?: string): Promise<NodesAnswer>;
  /** A node on a server is paired: the shell keeps that this computer's node is off and opens it. */
  onPaired(list: NodesAnswer): void;
  /** The strip that moves the window (macOS). */
  drag: boolean;
}) {
  const [mode, setMode] = useState<"choose" | "pair" | "install">("choose");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  if (mode !== "choose") {
    return (
      <AddNode
        pair={props.pair}
        onAdded={props.onPaired}
        onCancel={() => setMode("choose")}
        drag={props.drag}
        start={mode}
      />
    );
  }
  return (
    <div class="ws-solo ws-ap-place" id="onboarding" data-tauri-drag-region>
      {props.drag ? <div class="desktop-drag" data-tauri-drag-region /> : null}
      <div class="ws-ap">
        <div class="ws-ap-top">
          <h1>Where will Kodel run tasks?</h1>
          <p class="ws-faint">
            A node runs the agents and keeps the runs. You can add a second one later, at the top of
            the left column.
          </p>
        </div>
        <div class="ws-ap-choices">
          <button
            type="button"
            class="ws-ap-choice"
            id="onboarding-local"
            disabled={busy || props.localBlocked !== undefined}
            onClick={() => {
              setBusy(true);
              setError(undefined);
              props
                .useThisComputer()
                .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false));
            }}
          >
            <span class="ws-ap-icon">
              <Icon name="agent" />
            </span>
            <b>On this computer</b>
            <span class="ws-faint">
              {props.localBlocked ??
                "Agents work here while the computer is awake. Nothing to set up: one engine signed in is enough."}
            </span>
          </button>
          <div class="ws-ap-choice onboarding-server" id="onboarding-server">
            <span class="ws-ap-icon">
              <Icon name="server" />
            </span>
            <b>On a server</b>
            <span class="ws-faint">Tasks go on while the laptop is closed.</span>
            <span class="onboarding-ways">
              <button
                type="button"
                class="onboarding-way"
                id="onboarding-pair"
                disabled={busy}
                onClick={() => setMode("pair")}
              >
                <span>Connect a running node</span>
                <span aria-hidden="true">→</span>
              </button>
              <button
                type="button"
                class="onboarding-way"
                id="onboarding-install"
                disabled={busy}
                onClick={() => setMode("install")}
              >
                <span>Install over SSH</span>
                <span aria-hidden="true">→</span>
              </button>
            </span>
          </div>
        </div>
        {error ? (
          <p class="bad" id="onboarding-error">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
