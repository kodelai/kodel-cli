/** @jsxImportSource preact */
/**
 * The desktop's own level above the shared screens: which node, and whether it is there and lets this device in.
 * Once it does, the shared `App` of `@kodel-ai/ui` takes over with a client for the node: its projects, the runs
 * of each, what waits across them. One local node for now; the factory of several nodes builds on this.
 */
import {
  createNodeClient,
  type EventStream,
  type Fetch,
  fetchEvents,
  type Session,
} from "@kodel-ai/node-client";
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
import {
  API_VERSION,
  authHeaders,
  type NodeState,
  type NodeTarget,
  probeNode,
} from "./node/api.ts";
import { environmentCredentials } from "./node/credentials.ts";
import { DESKTOP_PLATFORM } from "./platform.ts";

/** How often a node that is not there is asked again. */
const RETRY_MS = 3_000;

const globalFetch: Fetch = (input, init) => fetch(input, init);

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
  const where = <code>{node.address}</code>;
  switch (node.kind) {
    case "connecting":
      return (
        <Notice state="connecting" title="Connecting…">
          <p class="muted">Looking for the Kodel node at {where}.</p>
        </Notice>
      );
    case "unreachable":
      return (
        <Notice state="unreachable" title="Kodel is not running" onRetry={onRetry}>
          <p>
            Nothing answers at {where} ({node.detail}). Start the Kodel node on this computer.
          </p>
          <p class="muted">Trying again every few seconds…</p>
        </Notice>
      );
    case "api_mismatch":
      return (
        <Notice state="api_mismatch" title="This node speaks another API version" onRetry={onRetry}>
          <p>The node at {where} answers, but not in a way this app understands.</p>
          <p id="node-api-detail">{mismatchText(node.got)}</p>
        </Notice>
      );
    case "signed_out":
      return (
        <Notice state="signed_out" title="Not signed in" onRetry={onRetry}>
          {node.reason === "rejected" ? (
            <p>The node at {where} did not accept this device's token: it may have been revoked.</p>
          ) : (
            <p>This app has no device token for the node at {where}.</p>
          )}
          <p class="muted">
            Signing in from the app is not there yet. Until it is, start the app with{" "}
            <code>KODEL_DESKTOP_NODE_TOKEN</code> set to a device token of that node.
          </p>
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

/** The shared screens for the node, with the desktop's lines at their foot. */
function NodeScreens(props: { target: NodeTarget }) {
  const { target } = props;
  const client = useMemo(
    () =>
      createNodeClient({
        baseUrl: target.address,
        auth: { kind: "bearer", token: target.token ?? "" },
        fetch: globalFetch,
      }),
    [target],
  );
  return (
    <div class="node" id="node-state" data-state="ready">
      <ClientContext.Provider value={client}>
        <PlatformContext.Provider value={DESKTOP_PLATFORM}>
          <App />
        </PlatformContext.Provider>
      </ClientContext.Provider>
      <footer class="node-foot">
        <KodelStatus />
        <CliCommand />
      </footer>
    </div>
  );
}

const waitingIn = (sessions: unknown): number =>
  Array.isArray(sessions)
    ? (sessions as Session[]).filter((s) => s?.status === "waiting").length
    : 0;

export function Shell() {
  const [target, setTarget] = useState<NodeTarget | undefined>();
  const [node, setNode] = useState<NodeState>({ kind: "connecting", address: "…" });
  const [waiting, setWaiting] = useState<Record<string, number>>({});

  useEffect(() => {
    nodeConfig()
      .then(async (config) => {
        const token = await environmentCredentials(config).tokenFor(config.address);
        setNode({ kind: "connecting", address: config.address });
        setTarget({ address: config.address, token });
      })
      .catch((e: unknown) => {
        const error: CommandError = isCommandError(e)
          ? e
          : { code: "BRIDGE_ERROR", message: String(e) };
        setNode({ kind: "error", address: "(no address)", ...error });
      });
  }, []);

  const check = useCallback(async () => {
    if (!target) return;
    setNode(await probeNode(target));
  }, [target]);

  useEffect(() => {
    void check();
  }, [check]);

  useEffect(() => {
    if (node.kind !== "unreachable") return;
    const t = setInterval(() => void check(), RETRY_MS);
    return () => clearInterval(t);
  }, [node.kind, check]);

  // The tray counts what waits in every project. `App` keeps a stream of its own for its screens; this one only
  // counts, and notices a node that went away or changed while the screens are up.
  const ready = node.kind === "ready";
  useEffect(() => {
    if (!ready || !target) return;
    const stream: EventStream = fetchEvents(
      globalFetch,
      `${target.address}/v1/events`,
      authHeaders(target.token),
      {
        error: () => void check(),
        events: {
          // The node's projects changed: check it again, as it may also have stopped letting the app in.
          node: () => void check(),
          runs: (raw) => {
            const data = JSON.parse(raw) as { project?: unknown; sessions?: unknown };
            if (typeof data.project !== "string") return;
            const project = data.project;
            setWaiting((w) => ({ ...w, [project]: waitingIn(data.sessions) }));
          },
        },
      },
    );
    return () => stream.close();
  }, [ready, target, check]);

  const waitingAll = ready ? Object.values(waiting).reduce((a, b) => a + b, 0) : 0;
  useEffect(() => {
    // The tray is a hint: a failure is only logged.
    traySetWaiting(waitingAll).catch((e: unknown) => console.warn("tray:", e));
  }, [waitingAll]);
  // Once the node is ready, `App` titles the window (with what waits); before that it is just the app's name.
  useEffect(() => {
    if (!ready) document.title = "Kodel";
  }, [ready]);

  if (node.kind !== "ready") return <NodeNotice node={node} onRetry={() => void check()} />;
  return target ? <NodeScreens target={target} /> : null;
}
