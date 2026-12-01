/** @jsxImportSource preact */
/**
 * The desktop's own level above the shared screens: whether its node is there and speaks this API; then the
 * screens of the node (`App` of `@kodel-ai/ui`), with one client whose calls go through the shell to the node's
 * unix socket (`node/ipc-fetch.ts`). One local node for now; the factory of several nodes builds on this.
 */
import { createNodeClient } from "@kodel-ai/node-client";
import { App, ClientContext, PlatformContext } from "@kodel-ai/ui";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  type CommandError,
  cliCommandStatus,
  installCliCommand,
  isCommandError,
  nodeConfig,
  traySetWaiting,
} from "./bridge.ts";
import { type CliView, cliView, loadStatus, type Status, statusText } from "./kodel-status.ts";
import { API_VERSION, type NodeState, probeNode } from "./node/api.ts";
import { ipcFetch, NODE_ORIGIN } from "./node/ipc-fetch.ts";
import { type NodeWatch, watchedClient } from "./node/watch.ts";
import { DESKTOP_PLATFORM } from "./platform.ts";

/** How often a node that is not there is asked again. */
const RETRY_MS = 3_000;

const nodeFetch = ipcFetch();

function KodelStatus() {
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  useEffect(() => {
    void loadStatus().then(setStatus);
  }, []);
  return (
    <p id="kodel-status" class="hint" data-state={status.kind}>
      {statusText(status)}
    </p>
  );
}

async function settle<T>(p: Promise<T>): Promise<T | CommandError> {
  try {
    return await p;
  } catch (e) {
    return isCommandError(e) ? e : { code: "BRIDGE_ERROR", message: String(e) };
  }
}

/** The `kodel` command in the PATH, and the button that installs it (or replaces another kodel). */
function CliCommand() {
  const [view, setView] = useState<CliView | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void settle(cliCommandStatus()).then((s) => setView(cliView(s)));
  }, []);
  const install = async () => {
    setBusy(true);
    setView(cliView(await settle(installCliCommand(view?.action === "replace"))));
    setBusy(false);
  };
  return (
    <p class="hint cli-command">
      <span id="cli-status">{view?.text ?? ""}</span>{" "}
      <button
        type="button"
        id="cli-install"
        class="btn"
        hidden={!view?.action}
        disabled={busy}
        onClick={() => void install()}
      >
        {view?.action === "replace" ? "Replace it" : "Install the kodel command"}
      </button>
    </p>
  );
}

function Notice(props: {
  state: string;
  title: string;
  children: ComponentChildren;
  onRetry?: () => void;
}) {
  return (
    <div class="pair node-notice" id="node-state" data-state={props.state}>
      <h1>{props.title}</h1>
      {props.children}
      {props.onRetry ? (
        <button type="button" id="node-retry" class="btn primary wide" onClick={props.onRetry}>
          Try again
        </button>
      ) : null}
      <KodelStatus />
      <CliCommand />
    </div>
  );
}

/** What a version mismatch asks the person to update. */
function mismatchText(got: string | null): string {
  if (got === null) {
    return "It does not say which version of the Kodel API it speaks: it may be an older kodel, or not kodel at all. Update kodel there.";
  }
  const theirs = Number(got);
  const newer = Number.isFinite(theirs) && theirs > Number(API_VERSION);
  return `It speaks version ${got} of the Kodel API, and this app speaks ${API_VERSION}. ${
    newer ? "Update this app." : "Update kodel on the node."
  }`;
}

function NodeNotice(props: { node: Exclude<NodeState, { kind: "ready" }>; onRetry: () => void }) {
  const { node, onRetry } = props;
  const where = <code>{node.socket}</code>;
  switch (node.kind) {
    case "connecting":
      return (
        <Notice state="connecting" title="Connecting…">
          <p class="muted">Looking for the Kodel node on {where}.</p>
        </Notice>
      );
    case "unreachable":
      return (
        <Notice state="unreachable" title="Kodel is not running" onRetry={onRetry}>
          <p>
            Nothing answers on {where} ({node.detail}). Start the Kodel node on this computer:{" "}
            <code>kodel daemon run</code>.
          </p>
          <p class="muted">Trying again every few seconds…</p>
        </Notice>
      );
    case "api_mismatch":
      return (
        <Notice state="api_mismatch" title="This node speaks another API version" onRetry={onRetry}>
          <p>The node on {where} answers, but not in a way this app understands.</p>
          <p id="node-api-detail">{mismatchText(node.got)}</p>
        </Notice>
      );
    case "error":
      return (
        <Notice state="error" title="The node answered with an error" onRetry={onRetry}>
          <p>
            <code>{node.code}</code>: {node.message}
          </p>
        </Notice>
      );
  }
}

export function Shell() {
  const [node, setNode] = useState<NodeState>({ kind: "connecting", socket: "…" });
  const [socket, setSocket] = useState<string | undefined>();

  useEffect(() => {
    nodeConfig()
      .then((config) => {
        setNode({ kind: "connecting", socket: config.socket });
        setSocket(config.socket);
      })
      .catch((e: unknown) => {
        const error: CommandError = isCommandError(e)
          ? e
          : { code: "BRIDGE_ERROR", message: String(e) };
        setNode({ kind: "error", socket: "(no socket)", ...error });
      });
  }, []);

  const check = useCallback(async () => {
    if (socket === undefined) return;
    setNode(await probeNode(socket, nodeFetch));
  }, [socket]);

  useEffect(() => {
    void check();
  }, [check]);

  useEffect(() => {
    if (node.kind !== "unreachable") return;
    const t = setInterval(() => void check(), RETRY_MS);
    return () => clearInterval(t);
  }, [node.kind, check]);

  // The tray counts what waits in every project, from the node's stream that `App` opens (`node/watch.ts`); the
  // same stream tells the shell when the node changed or went away, and the shell checks it again.
  const [waiting, setWaiting] = useState<Record<string, number>>({});
  const ready = node.kind === "ready";
  const watch = useMemo<NodeWatch>(
    () => ({
      waiting: (project, count) => setWaiting((w) => ({ ...w, [project]: count })),
      changed: () => void check(),
    }),
    [check],
  );
  const waitingAll = ready ? Object.values(waiting).reduce((a, b) => a + b, 0) : 0;
  useEffect(() => {
    // The tray is a hint: a failure is only logged.
    traySetWaiting(waitingAll).catch((e: unknown) => console.warn("tray:", e));
  }, [waitingAll]);
  // Once the node is ready, `App` titles the window (with what waits); before that it is just the app's name.
  useEffect(() => {
    if (!ready) document.title = "Kodel";
  }, [ready]);

  // One client for the node, its calls over the IPC: the screens pick the project themselves.
  const client = useMemo(
    () =>
      watchedClient(
        createNodeClient({ baseUrl: NODE_ORIGIN, auth: { kind: "transport" }, fetch: nodeFetch }),
        watch,
      ),
    [watch],
  );

  if (node.kind !== "ready") return <NodeNotice node={node} onRetry={() => void check()} />;
  return (
    <>
      <nav class="desktop-bar" id="node-state" data-state="ready">
        <KodelStatus />
        <CliCommand />
      </nav>
      <ClientContext.Provider value={client}>
        <PlatformContext.Provider value={DESKTOP_PLATFORM}>
          <App />
        </PlatformContext.Provider>
      </ClientContext.Provider>
    </>
  );
}
