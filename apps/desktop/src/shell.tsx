/** @jsxImportSource preact */
/**
 * The desktop's own level above the shared screens: which node is open (this machine's, over its unix socket, or a
 * remote one the app paired with a code of `kodel web pair`), whether it is there and speaks this API; then the
 * screens of the node (`App` of `@kodel-ai/ui`), with one client whose calls go through the shell to that node
 * (`node/ipc-fetch.ts`). One node is open in a window; the list holds every node the person paired, the switch at the
 * top of the left column changes the window's node or opens one in a window of its own (`node/menu.ts`), and a window
 * that shows none asks which (`node/choose.tsx`). The app itself watches every node (`src-tauri/src/node/watch.rs`):
 * what waits or failed on any of them is told in a system notification and counted in the tray, also while the
 * windows are hidden, and the window hears the counts; a click on a notification opens the run (`node/open.ts`).
 */

import { createNodeClient } from "@kodel-ai/node-client";
import { App, ClientContext, type Platform, PlatformContext, ThemeButton } from "@kodel-ai/ui";
import { Channel } from "@tauri-apps/api/core";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type CommandError,
  cliCommandStatus,
  forwardTunnel,
  installCliCommand,
  isCommandError,
  LOCAL_NODE,
  type NodeEntry,
  type NodesAnswer,
  type NoteTarget,
  nodeConfig,
  nodeForget,
  nodePair,
  nodeSelect,
  nodeSetup,
  nodeStart,
  nodesList,
  nodesWatchListen,
  notifyListen,
  openExternal,
  type UpdateProgress,
  updateCheck,
  updateInstall,
  type WatchMessage,
  windowOpen,
} from "./bridge.ts";
import { type CliView, cliView, loadStatus, type Status, statusText } from "./kodel-status.ts";
import { AddNode } from "./node/add-node.tsx";
import { API_VERSION, type NodeState, probeNode } from "./node/api.ts";
import { AutoStart } from "./node/autostart.ts";
import { buildHint } from "./node/build.ts";
import { ChooseNode } from "./node/choose.tsx";
import { ipcFetch, NODE_ORIGIN } from "./node/ipc-fetch.ts";
import { type NodeCounts, nodeMenu, openStateOf } from "./node/menu.ts";
import { Onboarding } from "./node/onboarding.tsx";
import { openTarget } from "./node/open.ts";
import { NodeForget } from "./node/picker.tsx";
import { startFailedText } from "./node/start-failed.ts";
import { type NodeWatch, watchedClient, watchedFetch } from "./node/watch.ts";
import { DESKTOP_PLATFORM } from "./platform.ts";
import { afterCheck, scheduleChecks, type UpdateState, updateView } from "./update.ts";

/** macOS lays the window's buttons over the page; elsewhere the window keeps its title bar. */
const MAC = /Mac OS X|Macintosh/.test(navigator.userAgent);

/** How often a node that is not there is asked again. */
const RETRY_MS = 3_000;

function KodelStatus(props: { status: Status }) {
  const { status } = props;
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
  | { kind: "starting"; where: string }
  | { kind: "start_failed"; where: string; code: string; message: string };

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

/**
 * A newer release of the app, when one is out: "Install and restart" where the app replaces itself, a link to the
 * release where it is a deb (`update.ts`). Says nothing otherwise.
 */
function UpdateLine() {
  const [state, setState] = useState<UpdateState>({ kind: "none" });
  const installing = useRef(false);
  useEffect(
    () =>
      scheduleChecks(() => {
        if (installing.current) return;
        void settle(updateCheck()).then((check) => {
          if (!installing.current) setState(afterCheck(check));
        });
      }),
    [],
  );
  const view = updateView(state);
  if (view === null) return null;
  const install = async () => {
    if (state.kind !== "available" && state.kind !== "failed") return;
    const check = state.check;
    installing.current = true;
    setState({ kind: "installing", check, progress: null });
    const channel = new Channel<UpdateProgress>();
    channel.onmessage = (progress) => setState({ kind: "installing", check, progress });
    const done = await settle(updateInstall(channel));
    // On success the app restarts before this; anything that comes back is a failure.
    installing.current = false;
    setState({
      kind: "failed",
      check,
      error: isCommandError(done)
        ? done
        : { code: "UPDATE_FAILED", message: "the app did not restart" },
    });
  };
  return (
    <div id="update" class="hint update-line" data-state={state.kind}>
      <p>
        <span id="update-text">{view.text}</span>{" "}
        {view.action === "install" || view.action === "retry" ? (
          <button
            type="button"
            id="update-install"
            class="btn primary"
            onClick={() => void install()}
          >
            {view.action === "retry" ? "Try again" : "Install and restart"}
          </button>
        ) : null}
        {view.action === "download" && view.page ? (
          <a id="update-download" href={view.page} target="_blank" rel="noreferrer">
            Download
          </a>
        ) : null}
      </p>
      {view.note ? <p id="update-note">{view.note}</p> : null}
    </div>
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
    <div class="pair node-notice" data-state={props.state}>
      <h1>{props.title}</h1>
      {props.children}
      {props.onStart ? (
        <button type="button" id="node-start" class="btn primary" onClick={props.onStart}>
          Start the node
        </button>
      ) : null}
      {props.onRetry ? (
        <button type="button" id="node-retry" class="btn primary" onClick={props.onRetry}>
          Try again
        </button>
      ) : null}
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
  /** The open node is a remote one: the texts name its address, and the app starts nothing there. */
  remote: boolean;
  onRetry: () => void;
  /** Starts the node; absent where the app does not start one (a socket it was pointed at, a remote node). */
  onStart?: () => void;
}) {
  const { node, remote, onRetry, onStart } = props;
  const where = <code>{node.where}</code>;
  const at = remote ? <>at {where}</> : <>on {where}</>;
  switch (node.kind) {
    case "connecting":
      return (
        <Notice state="connecting" title="Connecting…">
          <p class="muted">Looking for the Kodel node {at}.</p>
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
    case "start_failed": {
      const said = startFailedText(node.code, node.message);
      return (
        <Notice state="start_failed" title={said.title} onRetry={onStart ?? onRetry}>
          <p>{said.text}</p>
          <details class="node-notice-details">
            <summary>Details</summary>
            <p id="node-start-detail">
              <code>{node.code}</code>: {node.message}
            </p>
            <p class="muted">
              The app runs <code>kodel daemon run</code>; started by hand, it is found as well.
            </p>
          </details>
        </Notice>
      );
    }
    case "unreachable":
      return remote ? (
        <Notice state="unreachable" title="The remote node does not answer" onRetry={onRetry}>
          <p>
            Nothing answers {at} ({node.detail}). Is <code>kodel daemon run</code> running there,
            and can this computer reach that address?
          </p>
          <p class="muted">Trying again every few seconds…</p>
        </Notice>
      ) : (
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
          <p>The node {at} answers, but not in a way this app understands.</p>
          <p id="node-api-detail">{mismatchText(node.got)}</p>
        </Notice>
      );
    case "error":
      return (
        <Notice
          state="error"
          title={
            node.code === "not_paired"
              ? "This app is no longer paired with the node"
              : "The node answered with an error"
          }
          onRetry={onRetry}
        >
          <p id="node-error-detail">
            <code>{node.code}</code>: {node.message}
          </p>
        </Notice>
      );
  }
}

/** A client of node `id` for the shell itself, its calls over the IPC. */
const clientOf = (id: string) =>
  createNodeClient({
    baseUrl: NODE_ORIGIN,
    auth: { kind: "transport" },
    fetch: ipcFetch(undefined, id),
  });

/** This machine's node alone: the list before it is read, or where it cannot be. */
const LOCAL_ONLY: NodesAnswer = {
  current: LOCAL_NODE,
  nodes: [{ id: LOCAL_NODE, kind: "local", name: "This node", address: "", openElsewhere: false }],
  setup: { local: "on", onboarding: false, canStart: false },
};

export function Shell() {
  const [node, setNode] = useState<View>({ kind: "connecting", where: "…" });
  const [socket, setSocket] = useState<string | undefined>();
  const [canStart, setCanStart] = useState(false);
  const [list, setList] = useState<NodesAnswer | undefined>();
  // The node is started by itself once, when the window opens on no node; after that only when the person asks: a
  // node the person stopped is not started again behind their back (`node/autostart.ts`).
  const autoStart = useRef(new AutoStart());
  // The person chose this machine's node (the first run, or "Set up" in the node switch): the next check starts it.
  const startAsked = useRef(false);

  useEffect(() => {
    nodeConfig()
      .then((config) => {
        setCanStart(config.canStart);
        setSocket(config.socket);
      })
      .catch((e: unknown) => {
        setNode({ kind: "error", where: "(no socket)", ...asCommandError(e) });
      });
    nodesList()
      .then(setList)
      .catch((e: unknown) => {
        console.warn("nodes:", e);
        setList(LOCAL_ONLY);
      });
  }, []);

  const current: NodeEntry | undefined = list?.nodes.find((n) => n.id === list.current);
  const currentId = current?.id;
  // A node on another machine: paired at an address, or reached through SSH.
  const remote = current !== undefined && current.kind !== "local";
  // The app starts this machine's node on its own only when the person set it up (`node_setup`).
  const localOn = list === undefined || list.setup.local === "on";
  /** Where the open node is: this machine's socket, or a remote node's address. */
  const where = remote ? current?.address : socket;
  const fetchNode = useMemo(
    () => (currentId === undefined ? undefined : ipcFetch(undefined, currentId)),
    [currentId],
  );
  // The node the shown state is about: a check of a node that is no longer open changes nothing.
  const openId = useRef(currentId);
  openId.current = currentId;
  const [shownFor, setShownFor] = useState<string | undefined>();
  const show = useCallback((id: string | undefined, view: View | ((shown: View) => View)) => {
    if (id !== openId.current) return;
    setShownFor(id);
    setNode(view);
  }, []);

  const start = useCallback(async () => {
    if (where === undefined || fetchNode === undefined) return;
    const id = currentId;
    show(id, { kind: "starting", where });
    try {
      await nodeStart();
    } catch (e) {
      const error = asCommandError(e);
      if (error.code !== "NODE_START_UNAVAILABLE") {
        show(id, { kind: "start_failed", where, ...error });
        return;
      }
    }
    show(id, await probeNode(where, fetchNode));
  }, [where, fetchNode, currentId, show]);

  const check = useCallback(async () => {
    if (where === undefined || fetchNode === undefined) return;
    const id = currentId;
    const probed = await probeNode(where, fetchNode, undefined, remote);
    // Only this machine's node is started by the app.
    if (!remote && id === openId.current) {
      const asked = startAsked.current && probed.kind === "unreachable" && canStart;
      startAsked.current = false;
      if (asked || autoStart.current.take(probed.kind, canStart && localOn)) {
        await start();
        return;
      }
    }
    // A failed start stays on screen until the node answers (one that came up late, or one the person started).
    show(id, (shown) =>
      probed.kind === "unreachable" && shown.kind === "start_failed" ? shown : probed,
    );
  }, [where, fetchNode, currentId, remote, canStart, localOn, start, show]);

  // Which kodel the app runs: the foot of the left column says it, and a node that runs another release is told.
  const [kodel, setKodel] = useState<Status>({ kind: "loading" });
  useEffect(() => {
    void loadStatus().then(setKodel);
  }, []);

  // A node that is opened is checked before its screens are shown.
  useEffect(() => {
    if (where === undefined) return;
    show(currentId, { kind: "connecting", where });
    void check();
  }, [check]);

  useEffect(() => {
    if (node.kind !== "unreachable" && node.kind !== "start_failed") return;
    const t = setInterval(() => void check(), RETRY_MS);
    return () => clearInterval(t);
  }, [node.kind, check]);

  // What waits on each node and whether it answers, from the app's watch of every node (`src-tauri/src/node/watch.rs`),
  // which also counts the tray and tells the notifications whatever window is open; a change of the list of nodes
  // (paired, forgotten or set up in another window) is read again here.
  const [counts, setCounts] = useState<NodeCounts>({});
  useEffect(() => {
    const channel = new Channel<WatchMessage>();
    channel.onmessage = (message) => {
      if (message.kind === "counts") {
        setCounts(
          Object.fromEntries(
            message.nodes.map((n) => [n.node, { waiting: n.waiting, live: n.live }]),
          ),
        );
      } else {
        nodesList()
          .then(setList)
          .catch((e: unknown) => console.warn("nodes:", e));
      }
    };
    nodesWatchListen(channel).catch((e: unknown) => console.warn("watch:", e));
  }, []);

  /** Opens another node: its counts stay, and the one it replaces is watched in the background from now on. */
  const choose = useCallback(
    async (id: string) => {
      if (id === currentId) return;
      try {
        setList(await nodeSelect(id));
      } catch (e) {
        console.warn("node:", e);
      }
    },
    [currentId],
  );

  const forget = useCallback(async (id: string) => {
    setList(await nodeForget(id));
  }, []);

  const paired = useCallback((next: NodesAnswer) => {
    setList(next);
  }, []);

  // A click on a notification of a run opens it, on its node; Rust has brought the window back already.
  const opening = useRef({ current: currentId, choose });
  opening.current = { current: currentId, choose };
  useEffect(() => {
    const channel = new Channel<NoteTarget>();
    channel.onmessage = (target) => {
      openTarget(target, {
        current: opening.current.current,
        select: (node) => void opening.current.choose(node),
        go: (hash) => {
          location.hash = hash;
        },
      });
    };
    notifyListen(channel).catch((e: unknown) => console.warn("notify:", e));
  }, []);

  const ready = node.kind === "ready" && shownFor === currentId;

  // The kodel the open node runs, read once it is ready (`node/build.ts`); a node that does not say is not told about.
  const [nodeBuild, setNodeBuild] = useState<{ node: string; build: string } | undefined>();
  useEffect(() => {
    if (!ready || currentId === undefined) return;
    let gone = false;
    clientOf(currentId)
      .node()
      .then((info) => {
        if (!gone && typeof info.build === "string")
          setNodeBuild({ node: currentId, build: info.build });
      })
      .catch((e: unknown) => console.warn("node build:", e));
    return () => {
      gone = true;
    };
  }, [ready, currentId]);
  const appRelease = kodel.kind === "ok" ? kodel.version : undefined;
  const openBuild = nodeBuild?.node === currentId ? nodeBuild?.build : undefined;
  const hint = useMemo(() => buildHint(appRelease, openBuild), [appRelease, openBuild]);
  // The open node's stream (its screens') tells the shell when the node changed or went away; what waits is counted
  // by the app's watch.
  const watch = useMemo<NodeWatch>(
    () => ({ waiting: () => undefined, changed: () => void check() }),
    [check],
  );
  // Once the node is ready, `App` titles the window (with what waits); before that it is just the app's name.
  useEffect(() => {
    if (!ready) document.title = "Kodel";
  }, [ready]);

  // The nodes of the switch at the top of the left column, with the open one's state and what waits on each.
  const openKind = ready ? "ready" : shownFor === currentId ? node.kind : "connecting";
  const menu = useMemo(
    () =>
      nodeMenu({
        list: list ?? LOCAL_ONLY,
        openState: openStateOf(openKind),
        counts,
        openReady: ready,
        hint,
        select: (id) => void choose(id),
        settings: (id) => {
          location.hash = "#/node";
          if (id !== list?.current) void choose(id);
        },
        add: () => {
          location.hash = "#/node-add";
        },
        openInNewWindow: (id) => {
          windowOpen(id).catch((e: unknown) => console.warn("window:", e));
        },
        setupLocal: () => {
          startAsked.current = true;
          nodeSetup("on")
            .then(setList)
            .catch((e: unknown) => console.warn("node setup:", e));
        },
      }),
    [list, openKind, counts, ready, hint, choose],
  );

  // The window's own buttons lie over the page on macOS (`titleBarStyle: Overlay`); the left column lists the nodes,
  // and its foot says which kodel the app runs and offers the kodel command when there is one to install.
  const platform = useMemo<Platform>(
    () => ({
      ...DESKTOP_PLATFORM,
      ...(MAC ? { titleBarInset: 42 } : {}),
      nodes: () => menu,
      addRemoteNode: () => {
        location.hash = "#/node-add";
      },
      pairNode: (
        <AddNode
          pair={nodePair}
          onAdded={(next) => {
            location.hash = "#/";
            paired(next);
          }}
          onCancel={() => history.back()}
          drag={false}
          embedded
        />
      ),
      ...(current ? { nodeName: current.name } : {}),
      ...(remote && current
        ? { nodeSettings: <NodeForget node={current} onForget={forget} /> }
        : {}),
      // A remote node's projects are added on its own machine.
      ...(remote && current ? { remoteNode: current.address } : {}),
      // A forwarded port opens in the person's browser: as its link says on this machine's node, through a tunnel
      // of the app's own on a remote one.
      openForward: async ({ project, id, url }) => {
        if (!remote || current === undefined) {
          await openExternal(url);
          return;
        }
        const { port } = await forwardTunnel(current.id, project, id);
        const link = new URL(url);
        await openExternal(`http://ws-${id}.localhost:${port}${link.pathname}${link.search}`);
      },
      sideFooter: (
        <>
          <UpdateLine />
          <div class="ws-footer-line">
            <KodelStatus status={kodel} />
            <ThemeButton />
          </div>
          <CliCommand quiet />
        </>
      ),
    }),
    [menu, remote, current, forget, paired, kodel],
  );

  // One client for the open node, its calls over the IPC: the screens pick the project themselves. A call or the stream
  // that finds the node gone makes the shell check it again (`node/watch.ts`).
  const client = useMemo(
    () =>
      fetchNode === undefined
        ? undefined
        : watchedClient(
            createNodeClient({
              baseUrl: NODE_ORIGIN,
              auth: { kind: "transport" },
              fetch: watchedFetch(fetchNode, watch),
            }),
            watch,
          ),
    [fetchNode, watch],
  );

  // A window opened to show a node that it has not been told yet (File → New Window, or its node was forgotten).
  if (list !== undefined && list.current === "") {
    return (
      <ChooseNode
        list={list}
        counts={counts}
        drag={MAC}
        choose={(id) => void choose(id)}
        pair={nodePair}
        onPaired={setList}
      />
    );
  }

  // The first run: nothing is set up and no node answers here, so the window asks where tasks run.
  if (list?.setup.onboarding) {
    return (
      <Onboarding
        drag={MAC}
        localBlocked={
          kodel.kind === "error"
            ? `Kodel is not found in this app: ${kodel.error.message}`
            : !list.setup.canStart
              ? "This app was pointed at another node's socket, and does not start one."
              : undefined
        }
        useThisComputer={async () => {
          startAsked.current = true;
          setList(await nodeSetup("on"));
        }}
        pair={nodePair}
        onPaired={(next) => {
          nodeSetup("off")
            .then(setList)
            .catch(() => setList(next));
        }}
      />
    );
  }

  // The frame of the workspace stays through a switch of node and while a node is asked: only what the node fills in
  // changes, and the notice of a node that is not ready shows in the middle (`App`'s `notice`).
  const notice: Exclude<View, { kind: "ready" }> | undefined =
    ready && client !== undefined
      ? undefined
      : node.kind === "ready" || shownFor !== currentId
        ? { kind: "connecting", where: where ?? "…" }
        : node;
  return (
    <div id="node-state" data-state={notice?.kind ?? "ready"} data-node={currentId}>
      <ClientContext.Provider value={client}>
        <PlatformContext.Provider value={platform}>
          <App
            node={currentId ?? ""}
            notice={
              notice === undefined ? undefined : (
                <NodeNotice
                  node={notice}
                  remote={remote}
                  onRetry={() => void check()}
                  {...(canStart && !remote ? { onStart: () => void start() } : {})}
                />
              )
            }
          />
        </PlatformContext.Provider>
      </ClientContext.Provider>
    </div>
  );
}
