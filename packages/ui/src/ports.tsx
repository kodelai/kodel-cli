/** @jsxImportSource preact */
/**
 * The ports of a workspace (TASK-WS, `docs/workspaces.md`, "Ports"), in its Workspace window: one card per forwarded
 * port, with Open (a one-time link of the node, opened in a browser), Share (a link for anyone, shown once) and Close.
 * The agent opens a port; what is done with it is the person's.
 */
import { ApiError, type ForwardItemView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import type { Platform } from "./platform";
import { forwardBadge, forwardBy, forwardsOf, forwardTitle, PORTS_EMPTY } from "./ports-model";

const REFRESH_MS = 10_000;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function PortsSection(props: { project: string; workspace: string | undefined }) {
  const api = useClient();
  const platform = usePlatform();
  const [list, setList] = useState<ForwardItemView[] | undefined>(undefined);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    let alive = true;
    setList(undefined);
    setHidden(false);
    const read = () =>
      api.forwards(props.project).then(
        (all) => {
          if (alive) setList(all);
        },
        // A node that forwards no port (an older one, the demo): no section at all. A read that failed on the way is
        // tried again at the next refresh.
        (e: unknown) => {
          if (alive && e instanceof ApiError && e.status === 404) setHidden(true);
        },
      );
    void read();
    const timer = setInterval(() => void read(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api, props.project]);
  if (hidden || props.workspace === undefined) return null;
  const shown = forwardsOf(list ?? [], props.workspace);
  const replace = (f: ForwardItemView) =>
    setList((old) => (old ?? []).map((x) => (x.id === f.id ? f : x)));
  return (
    <div class="wh-ports" id="wh-ports">
      <div class="wh-ports-head">
        <b>Ports</b>
      </div>
      {list === undefined ? (
        <p class="ws-faint wh-note">Reading the ports…</p>
      ) : shown.length === 0 ? (
        <p class="ws-faint wh-note" id="wh-ports-empty">
          {PORTS_EMPTY}
        </p>
      ) : (
        shown.map((f) => (
          <PortCard
            key={f.id}
            forward={f}
            remote={platform.remoteNode}
            project={props.project}
            openForward={platform.openForward}
            onLink={() => api.forwardLink(f.id, props.project)}
            onShare={async () => {
              const url = await api.shareForward(f.id, props.project);
              replace({ ...f, visibility: "public" });
              return url;
            }}
            onUnshare={async () => replace(await api.unshareForward(f.id, props.project))}
            onClose={async () => replace(await api.closeForward(f.id, props.project))}
          />
        ))
      )}
    </div>
  );
}

function PortCard(props: {
  forward: ForwardItemView;
  remote: string | undefined;
  project: string;
  openForward: Platform["openForward"];
  onLink(): Promise<{ url: string; local: boolean }>;
  onShare(): Promise<string>;
  onUnshare(): Promise<void>;
  onClose(): Promise<void>;
}) {
  const f = props.forward;
  const badge = forwardBadge(f);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [link, setLink] = useState<string | undefined>(undefined);
  const [shared, setShared] = useState<string | undefined>(undefined);
  const [asking, setAsking] = useState<"share" | "close" | undefined>(undefined);
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(undefined);
    try {
      await work();
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const open = () =>
    act(async () => {
      const { url, local } = await props.onLink();
      if (props.openForward !== undefined) {
        await props.openForward({ project: props.project, id: f.id, url, local });
        return;
      }
      if (!local) {
        throw new Error(
          "This port opens on the node's machine, or from the desktop app connected to this node.",
        );
      }
      // The link is good once for a minute: opened at once, and shown in case the browser kept the tab from opening.
      // `noopener` makes `window.open` answer null even when the tab opened: the opener is cut by hand instead.
      const tab = window.open(url, "_blank");
      if (tab === null) setLink(url);
      else tab.opener = null;
    });
  return (
    <article class="wh-repo wh-port" data-forward={f.id} data-status={f.status}>
      <div class="wh-rtop">
        <b>{forwardTitle(f)}</b>
        <span class="wh-mono ws-faint">:{f.port}</span>
        <span class="ws-sp" />
        <span class={`ws-src-badge t-${badge.tone}`} data-badge={badge.word}>
          <span class={`ws-src-dot t-${badge.tone}`} />
          {badge.word}
        </span>
      </div>
      <div class="wh-rmeta">
        <span>{forwardBy(f)}</span>
        {f.status === "dead" && f.reason ? <span class="wh-warn">{f.reason}</span> : null}
      </div>
      {props.remote !== undefined && props.openForward === undefined && f.status === "open" ? (
        <p class="ws-faint wh-note">
          It opens in a browser of the node's machine ({props.remote}).
        </p>
      ) : null}
      {problem !== undefined ? <p class="ws-bad wh-note">{problem}</p> : null}
      {link !== undefined ? (
        <p class="wh-note">
          The browser did not open a tab:{" "}
          <a href={link} target="_blank" rel="noopener noreferrer">
            open the port
          </a>{" "}
          (the link works once, for a minute).
        </p>
      ) : null}
      {shared !== undefined ? (
        <div class="ws-src-notice" data-shared="1">
          <span>
            Anyone with this link opens the port until you stop sharing it. It is shown once:{" "}
            <span class="wh-mono">{shared}</span>
          </span>
          <button
            type="button"
            class="ws-chip"
            onClick={() => void navigator.clipboard?.writeText(shared)}
          >
            Copy
          </button>
        </div>
      ) : null}
      {f.status !== "open" ? null : asking === "share" ? (
        <div class="ws-src-review" data-confirm="share">
          <p class="ws-wsp-say">
            Anyone who gets the link opens this port, without a paired device, until you stop
            sharing it.
          </p>
          <div class="ws-src-acts">
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  setShared(await props.onShare());
                  setAsking(undefined);
                })
              }
            >
              Share
            </button>
            <button type="button" class="ws-btn quiet" onClick={() => setAsking(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      ) : asking === "close" ? (
        <div class="ws-src-review" data-confirm="close">
          <p class="ws-wsp-say">
            The port closes for every browser. The program keeps running; the agent can open it
            again.
          </p>
          <div class="ws-src-acts">
            <button
              type="button"
              class="ws-btn danger"
              disabled={busy}
              onClick={() => act(props.onClose)}
            >
              Close it
            </button>
            <button type="button" class="ws-btn quiet" onClick={() => setAsking(undefined)}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div class="ws-src-acts">
          <button type="button" class="ws-btn" disabled={busy} onClick={() => void open()}>
            Open
          </button>
          {f.visibility === "public" ? (
            <button
              type="button"
              class="ws-btn quiet"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await props.onUnshare();
                  setShared(undefined);
                })
              }
            >
              Stop sharing
            </button>
          ) : (
            <button
              type="button"
              class="ws-btn quiet"
              disabled={busy}
              onClick={() => setAsking("share")}
            >
              Share…
            </button>
          )}
          <button
            type="button"
            class="ws-btn quiet"
            disabled={busy}
            onClick={() => setAsking("close")}
          >
            Close…
          </button>
        </div>
      )}
    </article>
  );
}
