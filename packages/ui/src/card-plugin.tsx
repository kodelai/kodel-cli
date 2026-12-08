/** @jsxImportSource preact */
/**
 * `ui://kodel/plugin-proposal` (TASK-YX58): a plugin the node's manager proposed, as a card the person acts in. The
 * card shows the manager's own words (what the plugin would do, and why), which the node redacted when it kept the
 * proposal, and says whose words they are. Start developing opens the Plugins window with the proposal filled in;
 * Dismiss is done with it. What became of it since is read from the node.
 */
import type { CardSnapshot } from "@kodel-ai/pipeline-core/cards";
import { useEffect, useState } from "preact/hooks";
import type { CardProps } from "./cards";
import { useClient } from "./context";
import { kindLabel, proposedBy } from "./plugin-dev-model";
import { pluginProposalHash, pluginsHash } from "./workspace-model";

export function PluginProposalCard(props: CardProps) {
  const api = useClient();
  const snap = props.show.snapshot as CardSnapshot<"show_plugin_proposal">;
  /** Whether it still waits: unknown while asked, and when the node cannot say. */
  const [waits, setWaits] = useState<boolean | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const read = () =>
    api.pluginProposals().then(
      (list) => setWaits(list.some((p) => p.id === snap.id)),
      () => setWaits(undefined),
    );
  useEffect(() => {
    void read();
  }, [snap.id]);
  const dismiss = async () => {
    setBusy(true);
    try {
      await api.dismissPluginProposal(snap.id);
      await read();
    } catch (e) {
      props.data.notify(e instanceof Error ? e.message : String(e), false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      class="uc uc-plugincard"
      data-ui={props.show.uri}
      data-proposal={snap.id}
      data-state={waits === false ? "done" : "waits"}
    >
      <div class="uc-gate">
        <div class="uc-gtop">
          <span>Plugin proposed</span>
          <b>{kindLabel(snap.kind)}</b>
          {waits === false ? <span class="uc-done">started or dismissed</span> : null}
        </div>
        <div class="uc-meta">
          <span>
            {proposedBy({
              ...(snap.project === undefined ? {} : { project: snap.project }),
              by: { role: snap.by, ...(snap.run === undefined ? {} : { run: snap.run }) },
              proposed_at: snap.proposed_at,
            })}
          </span>
        </div>
        <div>
          <div class="uc-lbl">What it would do, in the agent's words</div>
          <div class="uc-words uc-pwords">{snap.idea}</div>
        </div>
        <div>
          <div class="uc-lbl">Why</div>
          <div class="uc-words uc-pwords">{snap.why}</div>
        </div>
        <div class="uc-acts">
          {waits === false ? (
            <a class="ws-btn" href={pluginsHash()}>
              Plugins
            </a>
          ) : (
            <>
              <button
                type="button"
                class="ws-btn"
                disabled={busy || waits === undefined}
                onClick={() => void dismiss()}
              >
                Dismiss
              </button>
              <span class="ws-sp" />
              <a
                class={`ws-btn primary${waits === undefined ? " is-off" : ""}`}
                href={pluginProposalHash(snap.id)}
                aria-disabled={waits === undefined}
              >
                Start developing
              </a>
            </>
          )}
        </div>
        {waits === false ? null : (
          <div class="uc-note">
            Nothing is built until you start it: an agent then writes the plugin with you, and a
            version runs only after you accept it.
          </div>
        )}
      </div>
    </section>
  );
}
