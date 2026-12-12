/** @jsxImportSource preact */
/**
 * The node's own kodel (`GET` and `POST /v1/node/update`, `docs/daemon.md`, "Updating the node"): what it runs, what
 * its channel has on npm, and the button that puts that in place. Only a node its person started with
 * `--self-update` has it; the menu lists the section only there.
 */
import type { NodeSelfUpdateView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { nodeUpdateText } from "./node-update-model";
import { SectionHead } from "./settings-frame";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

type State =
  | { kind: "reading" }
  | { kind: "off" }
  | { kind: "ready"; view: NodeSelfUpdateView }
  | { kind: "failed"; message: string };

export function NodeUpdateSection() {
  const api = useClient();
  const [state, setState] = useState<State>({ kind: "reading" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ kind: "reading" });
    api
      .node()
      .then(async (node) => {
        if (node.self_update === undefined) return live && setState({ kind: "off" });
        const view = await api.nodeUpdate();
        if (live) setState({ kind: "ready", view });
      })
      .catch((e: unknown) => live && setState({ kind: "failed", message: messageOf(e) }));
    return () => {
      live = false;
    };
  }, [round]);

  const install = async (view: NodeSelfUpdateView) => {
    if (view.latest === undefined) return;
    if (
      !confirm(
        `Update this node to kodel ${view.latest}? It restarts once the calls in hand are done; its agents go on.`,
      )
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      const done = await api.updateNode(view.latest);
      setState({ kind: "ready", view: { ...view, installed: done.version, available: false } });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="ws-set-sec" id="ws-node-kodel" data-state={state.kind}>
      <SectionHead title="Kodel" lead="The kodel this node runs, and its updates from npm.">
        {state.kind === "ready" || state.kind === "failed" ? (
          <button
            type="button"
            class="ws-btn"
            id="ws-node-kodel-check"
            disabled={busy}
            onClick={() => setRound((r) => r + 1)}
          >
            Check again
          </button>
        ) : null}
      </SectionHead>
      {state.kind === "reading" ? <p class="ws-faint">Asking npm…</p> : null}
      {state.kind === "off" ? (
        <p class="ws-faint">
          This node does not update itself. On its machine, start it with{" "}
          <code>kodel daemon run --self-update alpha</code> (or <code>beta</code>,{" "}
          <code>stable</code>) under a service manager that starts it again.
        </p>
      ) : null}
      {state.kind === "failed" ? <p class="ws-bad">{state.message}</p> : null}
      {state.kind === "ready" ? (
        <UpdateBody view={state.view} busy={busy} onInstall={install} />
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </section>
  );
}

function UpdateBody(props: {
  view: NodeSelfUpdateView;
  busy: boolean;
  onInstall: (view: NodeSelfUpdateView) => void;
}) {
  const text = nodeUpdateText(props.view);
  return (
    <>
      <p id="ws-node-kodel-line">{text.line}</p>
      {text.action !== undefined ? (
        <div>
          <button
            type="button"
            class="ws-btn primary"
            id="ws-node-kodel-update"
            disabled={props.busy || props.view.installing === true}
            onClick={() => props.onInstall(props.view)}
          >
            {props.busy ? "Updating…" : text.action}
          </button>
        </div>
      ) : null}
      {text.note !== undefined ? <p class="ws-faint ws-set-note">{text.note}</p> : null}
    </>
  );
}
