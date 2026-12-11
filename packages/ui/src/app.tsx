/** @jsxImportSource preact */
/** The screens of one node: pairing, the list of runs (kept current by the node's event stream) and a run. */

import type { Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { type NodeData, useNodeData } from "./node-data";
import { pairCodeOf } from "./pair-link";
import { PLAIN_TEXT } from "./prompt";
import { VoiceTalkProvider } from "./voice";
import { useWide } from "./wide";
import { Workspace } from "./workspace";

/**
 * The pairing code of the page's address, followed as it changes: a `#pair=` link opened in a tab that is already
 * open changes only the hash, and the screen that pairs must show without a reload.
 */
function usePairCode(): string | undefined {
  const [code, setCode] = useState(() => pairCodeOf(location.hash));
  useEffect(() => {
    const onHash = () => setCode(pairCodeOf(location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return code;
}

function guessName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Mac/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  return "Browser";
}

function PairScreen(props: { code?: string; onPaired: () => void }) {
  const api = useClient();
  const [name, setName] = useState(guessName());
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  if (props.code === undefined) {
    return (
      <div class="pair">
        <h1>Kodel</h1>
        <p>This device is not paired.</p>
        <p>
          On the computer where Kodel runs, type <code>kodel web pair</code> and scan the code it
          shows.
        </p>
      </div>
    );
  }
  const code = props.code;
  const pair = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.pair(code, name);
      history.replaceState(null, "", "#/");
      props.onPaired();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="pair">
      <h1>Pair this device</h1>
      <p>
        It will open the runs of every project this computer serves and decide on them, until you
        revoke it.
      </p>
      <label>
        Device name
        <input
          {...PLAIN_TEXT}
          value={name}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
      </label>
      {error ? <p class="bad">{error}</p> : null}
      <button type="button" class="btn primary wide" disabled={busy} onClick={pair}>
        Pair
      </button>
    </div>
  );
}

/** The rights of a device on a node with no project: none, as nothing is there to act on. */
const NO_PROJECT_ME: Me = {
  device: { id: "", name: "" },
  project: "",
  source: "project",
  canDecide: false,
  canComment: false,
  canAsk: false,
  canCommentTask: false,
  canCreateTask: false,
  canPublishTask: false,
  canApproveTask: false,
  canCancel: false,
  canStartTask: false,
  canStopAgent: false,
  canChat: false,
};

export interface AppProps {
  /**
   * The node the screens show, where the app opens one of several (the desktop): what is read from a node is read
   * again from scratch when it changes, and nothing of one node shows on another.
   */
  node?: string;
  /**
   * In place of what the node says, while it cannot be asked (the desktop's notices: connecting, not running). A wide
   * screen keeps the frame of the workspace around it, so that a switch of node changes only what the node fills in.
   */
  notice?: ComponentChildren;
}

/** What `NodeSource` read, and of which node. */
interface Got {
  node: string | undefined;
  data: NodeData;
}

/**
 * Reads the node (`useNodeData`) and hands what it read up to `App`. It is keyed by the node: another node starts its
 * reads afresh, while the frame `App` draws stays where it is.
 */
function NodeSource(props: { node: string | undefined; onData: (got: Got) => void }) {
  const data = useNodeData();
  // A new object on each render: it goes up only when one of its members changed.
  useLayoutEffect(() => props.onData({ node: props.node, data }), Object.values(data));
  return null;
}

export function App(props: AppProps = {}) {
  // One voice talk per device, above the screens: it goes on when another screen opens, and ends when the window shows
  // another node (`voice.tsx`). No key here: the frame stays the same elements through a switch of node.
  return (
    <VoiceTalkProvider>
      <AppOfNode {...props} />
    </VoiceTalkProvider>
  );
}

function AppOfNode(props: AppProps) {
  const [got, setGot] = useState<Got | undefined>();
  const fresh = props.notice === undefined && got?.node === props.node ? got?.data : undefined;
  // What was read of this node while it answered stays while it does not (a restart after an update, the network):
  // the screens, the panels and the words typed in them keep their places under the notice, and once the node answers
  // again they stay until it has said who this device is. A node that refuses the device, or has no project now, is
  // shown as it is.
  const shown = useRef<Got | undefined>(undefined);
  if (fresh?.me) shown.current = { node: props.node, data: fresh };
  const last = shown.current;
  const kept = last !== undefined && last.node === props.node ? last.data : undefined;
  const settled = fresh !== undefined && (fresh.me !== undefined || fresh.noProject);
  const keep = kept !== undefined && !settled;
  return (
    <>
      {props.notice === undefined ? (
        <NodeSource key={props.node ?? ""} node={props.node} onData={setGot} />
      ) : null}
      {keep ? (
        <Screens node={props.node} data={kept} notice={undefined} offline={props.notice} />
      ) : (
        <Screens node={props.node} data={fresh} notice={props.notice} />
      )}
    </>
  );
}

/** The middle while the node is asked: it shows only when the wait lasts. */
const LOADING = <p class="empty ws-late">Loading…</p>;

function Screens(props: {
  node: string | undefined;
  data: NodeData | undefined;
  notice: ComponentChildren | undefined;
  /** The node does not answer and `data` is what it said last: this goes over the middle. */
  offline?: ComponentChildren;
}) {
  const { node, data, notice } = props;
  const wide = useWide();
  const pairCode = usePairCode();
  // Only an app that opens one of several nodes keeps the frame while it asks one: the web UI, with its one node,
  // shows a device that is not paired the pairing screen and no frame before it.
  const framed = node !== undefined;
  if (data === undefined) {
    if (wide && framed) return <Workspace node={node} pending={notice ?? LOADING} />;
    return <>{notice ?? LOADING}</>;
  }
  const { me, unreachable, noProject, whoami } = data;
  if (pairCode !== undefined && !me) {
    return <PairScreen key={pairCode} code={pairCode} onPaired={whoami} />;
  }
  // A phone gets the workspace too, folded to one column (docs/ui.md, "Phone").
  if (me === undefined && noProject) {
    return <Workspace node={node} data={{ ...data, me: NO_PROJECT_ME }} empty />;
  }
  if (me === undefined) {
    if (unreachable) {
      const place = (
        <div class="pair">
          <h1>Can't reach Kodel</h1>
          <p class="muted">
            Is <code>kodel daemon</code> running? Trying again…
          </p>
        </div>
      );
      return wide && framed ? <Workspace node={node} pending={place} /> : place;
    }
    return wide && framed ? <Workspace node={node} pending={LOADING} /> : LOADING;
  }
  if (me === null) return <PairScreen onPaired={whoami} />;
  return <Workspace node={node} data={{ ...data, me }} offline={props.offline} />;
}
