/** @jsxImportSource preact */
/**
 * The desktop's own level above the shared screens: whether its node is there and speaks this API; then the
 * screens of the node (`App` of `@kodel-ai/ui`), with one client whose calls go through the shell to the node's
 * unix socket (`node/ipc-fetch.ts`). One local node for now; the factory of several nodes builds on this.
 */
import { createNodeClient } from "@kodel-ai/node-client";
import { App, ClientContext, type Platform, PlatformContext } from "@kodel-ai/ui";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type CommandError,
  cliCommandStatus,
  installCliCommand,
  isCommandError,
  nodeConfig,
  nodeStart,
  traySetWaiting,
} from "./bridge.ts";
import { type CliView, cliView, loadStatus, type Status, statusText } from "./kodel-status.ts";
import { API_VERSION, type NodeState, probeNode } from "./node/api.ts";
import { AutoStart } from "./node/autostart.ts";
import { ipcFetch, NODE_ORIGIN } from "./node/ipc-fetch.ts";
import { WaitNotes } from "./node/notes.ts";
import { type NodeWatch, watchedClient } from "./node/watch.ts";
import { DESKTOP_PLATFORM } from "./platform.ts";

/** macOS lays the window's buttons over the page; elsewhere the window keeps its title bar. */
const MAC = /Mac OS X|Macintosh/.test(navigator.userAgent);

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

const asCommandError = (e: unknown): CommandError =>
  isCommandError(e) ? e : { code: "BRIDGE_ERROR", message: String(e) };

async function settle<T>(p: Promise<T>): Promise<T | CommandError> {
  try {
    return await p;
  } catch (e) {
    return asCommandError(e);
  }
}

/**
 * What the window shows: the node's own states (`node/api.ts`), and the app's start of the node (`nodeStart`) while it
 * runs and when it failed.
 */
type View =
  | NodeState
  | { kind: "starting"; socket: string }
  | { kind: "start_failed"; socket: string; code: string; message: string };

/** The heading of a failed start, by the shell's code. */
const START_FAILED_TITLE: Record<string, string> = {
  KODEL_NOT_FOUND: "kodel was not found",
  NODE_START_FAILED: "The Kodel node did not start",
  NODE_START_TIMEOUT: "The Kodel node did not come up in time",
  NODE_NOT_ANSWERING: "The Kodel node does not answer",
};

/**
 * The `kodel` command in the PATH, and the button that installs it (or replaces another kodel). `quiet` (the foot of
 * the workspace) says nothing unless there is something to install.
 */
function CliCommand(props: { quiet?: boolean }) {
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
  if (props.quiet && !view?.action) return null;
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
  onStart?: () => void;
}) {
  return (
    <div class="pair node-notice" id="node-state" data-state={props.state}>
      {MAC ? <div class="desktop-drag" data-tauri-drag-region /> : null}
      <h1>{props.title}</h1>
      {props.children}
      {props.onStart ? (
        <button type="button" id="node-start" class="btn primary wide" onClick={props.onStart}>
          Start the node
        </button>
      ) : null}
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

function NodeNotice(props: {
  node: Exclude<View, { kind: "ready" }>;
  onRetry: () => void;
  /** Starts the node; absent where the app does not start one (a socket it was pointed at). */
  onStart?: () => void;
}) {
  const { node, onRetry, onStart } = props;
  const where = <code>{node.socket}</code>;
  switch (node.kind) {
    case "connecting":
      return (
        <Notice state="connecting" title="Connecting…">
          <p class="muted">Looking for the Kodel node on {where}.</p>
        </Notice>
      );
    case "starting":
      return (
        <Notice state="starting" title="Starting the Kodel node…">
          <p class="muted">
            Nothing answered on {where}, so the app starts the node of this computer (
            <code>kodel daemon run</code>). It keeps running when the app is closed.
          </p>
        </Notice>
      );
    case "start_failed":
      return (
        <Notice
          state="start_failed"
          title={START_FAILED_TITLE[node.code] ?? "The Kodel node could not be started"}
          onRetry={onStart ?? onRetry}
        >
          <p id="node-start-detail">
            <code>{node.code}</code>: {node.message}
          </p>
          <p class="muted">
            You can also start it yourself: <code>kodel daemon run</code>. The app finds it by
            itself.
          </p>
        </Notice>
      );
    case "unreachable":
      return (
        <Notice
          state="unreachable"
          title="Kodel is not running"
          onStart={onStart}
          onRetry={onRetry}
        >
          <p>
            Nothing answers on {where} ({node.detail}).{" "}
            {onStart ? "Start the node here, or" : "Start the Kodel node on this computer:"}{" "}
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
  const [node, setNode] = useState<View>({ kind: "connecting", socket: "…" });
  const [socket, setSocket] = useState<string | undefined>();
  const [canStart, setCanStart] = useState(false);
  // The node is started by itself once, when the window opens on no node; after that only when the person asks: a
  // node the person stopped is not started again behind their back (`node/autostart.ts`).
  const autoStart = useRef(new AutoStart());

  useEffect(() => {
    nodeConfig()
      .then((config) => {
        setNode({ kind: "connecting", socket: config.socket });
        setCanStart(config.canStart);
        setSocket(config.socket);
      })
      .catch((e: unknown) => {
        setNode({ kind: "error", socket: "(no socket)", ...asCommandError(e) });
      });
  }, []);

  const start = useCallback(async () => {
    if (socket === undefined) return;
    setNode({ kind: "starting", socket });
    try {
      await nodeStart();
    } catch (e) {
      const error = asCommandError(e);
      if (error.code !== "NODE_START_UNAVAILABLE") {
        setNode({ kind: "start_failed", socket, ...error });
        return;
      }
    }
    setNode(await probeNode(socket, nodeFetch));
  }, [socket]);

  const check = useCallback(async () => {
    if (socket === undefined) return;
    const probed = await probeNode(socket, nodeFetch);
    if (autoStart.current.take(probed.kind, canStart)) {
      await start();
      return;
    }
    // A failed start stays on screen until the node answers (one that came up late, or one the person started).
    setNode((current) =>
      probed.kind === "unreachable" && current.kind === "start_failed" ? current : probed,
    );
  }, [socket, canStart, start]);

  useEffect(() => {
    void check();
  }, [check]);

  useEffect(() => {
    if (node.kind !== "unreachable" && node.kind !== "start_failed") return;
    const t = setInterval(() => void check(), RETRY_MS);
    return () => clearInterval(t);
  }, [node.kind, check]);

  // Each new thing that waits at a gate or a pause while the app runs is told once (`node/notes.ts`), for as long as
  // the app runs: a new stream or a node that came back does not tell it again.
  const notes = useRef(new WaitNotes());
  // The tray counts what waits in every project, from the node's stream that `App` opens (`node/watch.ts`); the
  // same stream tells the shell when the node changed or went away, and the shell checks it again.
  const [waiting, setWaiting] = useState<Record<string, number>>({});
  const ready = node.kind === "ready";
  const watch = useMemo<NodeWatch>(
    () => ({
      waiting: (project, count) => setWaiting((w) => ({ ...w, [project]: count })),
      runs: (project, sessions) => {
        for (const note of notes.current.next(project, sessions)) DESKTOP_PLATFORM.notify?.(note);
      },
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

  // The window's own buttons lie over the page on macOS (`titleBarStyle: Overlay`); the foot of the workspace says
  // which kodel the app runs and offers the kodel command when there is one to install.
  const platform = useMemo<Platform>(
    () => ({
      ...DESKTOP_PLATFORM,
      ...(MAC ? { titleBarInset: 30 } : {}),
      sideFooter: (
        <>
          <KodelStatus />
          <CliCommand quiet />
        </>
      ),
    }),
    [],
  );

  // One client for the node, its calls over the IPC: the screens pick the project themselves.
  const client = useMemo(
    () =>
      watchedClient(
        createNodeClient({ baseUrl: NODE_ORIGIN, auth: { kind: "transport" }, fetch: nodeFetch }),
        watch,
      ),
    [watch],
  );

  if (node.kind !== "ready") {
    return (
      <NodeNotice
        node={node}
        onRetry={() => void check()}
        {...(canStart ? { onStart: () => void start() } : {})}
      />
    );
  }
  return (
    <div id="node-state" data-state="ready">
      <ClientContext.Provider value={client}>
        <PlatformContext.Provider value={platform}>
          <App />
        </PlatformContext.Provider>
      </ClientContext.Provider>
    </div>
  );
}
