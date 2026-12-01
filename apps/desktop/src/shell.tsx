/** @jsxImportSource preact */
/**
 * The desktop's own level above the shared screens: which node, whether it is there and lets this device in,
 * its projects; then the screens of one project (`App` of `@kodel-ai/ui`) with a client for it. One local node
 * for now; the factory of several nodes builds on this.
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
  type Project,
  probeNode,
} from "./node/api.ts";
import { environmentCredentials } from "./node/credentials.ts";
import { projectFetch } from "./node/routes.ts";
import { DESKTOP_PLATFORM } from "./platform.ts";

/** How often a node that is not there is asked again. */
const RETRY_MS = 3_000;

const globalFetch: Fetch = (input, init) => fetch(input, init);

const STATE_TEXT: Record<Project["state"], string> = {
  active: "Runs going",
  idle: "Idle",
  off: "Off",
  error: "Error",
  missing: "Folder missing",
};
const STATE_DOT: Record<Project["state"], string> = {
  active: "running",
  idle: "done",
  off: "canceled",
  error: "failed",
  missing: "unreadable",
};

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

function ProjectList(props: {
  address: string;
  projects: Project[];
  waiting: Record<string, number>;
  live: boolean;
  onOpen: (id: string) => void;
}) {
  return (
    <div class="app screen" id="node-state" data-state="ready">
      <header class="bar">
        <div class="bar-title">
          <h1>Projects</h1>
          <span class="bar-sub">
            {props.address} · {props.live ? "live" : "offline"}
          </span>
        </div>
      </header>
      {props.projects.length === 0 ? (
        <p class="empty" id="no-projects">
          This node has no projects yet.
        </p>
      ) : (
        <div id="projects">
          {props.projects.map((p) => {
            const openable = p.state !== "missing" && p.state !== "error";
            const waiting = props.waiting[p.id] ?? 0;
            return (
              <button
                key={p.id}
                type="button"
                class="row project-row"
                data-project={p.id}
                data-state={p.state}
                disabled={!openable}
                onClick={() => props.onOpen(p.id)}
              >
                <span class={`dot dot-${STATE_DOT[p.state]}`} />
                <span class="row-main">
                  <span class="row-title">{p.id}</span>
                  <span class="row-meta">
                    {STATE_TEXT[p.state]}
                    {p.serve ? " · served" : ""}
                    {p.reason ? ` · ${p.reason}` : ""}
                  </span>
                </span>
                {waiting > 0 ? (
                  <span class="badge project-waiting" title="Waiting for you">
                    {waiting}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
      <footer class="node-foot">
        <KodelStatus />
        <CliCommand />
      </footer>
    </div>
  );
}

function ProjectScreens(props: { target: NodeTarget; projectId: string; onBack: () => void }) {
  const { target, projectId } = props;
  const client = useMemo(
    () =>
      createNodeClient({
        baseUrl: target.address,
        auth: { kind: "bearer", token: target.token ?? "" },
        fetch: projectFetch(projectId, globalFetch),
      }),
    [target, projectId],
  );
  return (
    <div class="project" data-project={projectId}>
      <nav class="desktop-bar">
        <button type="button" id="back-to-projects" class="btn" onClick={props.onBack}>
          ‹ Projects
        </button>
        <span class="desktop-bar-title">{projectId}</span>
      </nav>
      <ClientContext.Provider value={client}>
        <PlatformContext.Provider value={DESKTOP_PLATFORM}>
          <App />
        </PlatformContext.Provider>
      </ClientContext.Provider>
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
  const [open, setOpen] = useState<string | undefined>();
  const [waiting, setWaiting] = useState<Record<string, number>>({});
  const [live, setLive] = useState(false);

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

  // The node's stream keeps the list current: `node` when its projects change, `runs` with what waits.
  const ready = node.kind === "ready";
  useEffect(() => {
    if (!ready || !target) return;
    let stream: EventStream | undefined = fetchEvents(
      globalFetch,
      `${target.address}/v1/events`,
      authHeaders(target.token),
      {
        open: () => setLive(true),
        error: () => {
          setLive(false);
          void check();
        },
        events: {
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
    return () => {
      stream?.close();
      stream = undefined;
      setLive(false);
    };
  }, [ready, target, check]);

  const openProject = (id: string) => {
    // The screens of a project route by the hash; each project starts on its list of runs.
    history.replaceState(null, "", "#/runs");
    setOpen(id);
  };
  const back = () => {
    history.replaceState(null, "", "#/");
    setOpen(undefined);
    void check();
  };

  // The screens of a project title the window themselves; above them it counts what waits in every project.
  const inProject = open !== undefined && node.kind === "ready";
  const waitingAll = node.kind === "ready" ? Object.values(waiting).reduce((a, b) => a + b, 0) : 0;
  useEffect(() => {
    if (!inProject) document.title = waitingAll > 0 ? `(${waitingAll}) Kodel` : "Kodel";
  }, [inProject, waitingAll]);
  useEffect(() => {
    // The tray is a hint: a failure is only logged.
    traySetWaiting(waitingAll).catch((e: unknown) => console.warn("tray:", e));
  }, [waitingAll]);

  if (node.kind !== "ready") return <NodeNotice node={node} onRetry={() => void check()} />;
  if (open !== undefined && target) {
    return <ProjectScreens key={open} target={target} projectId={open} onBack={back} />;
  }
  return (
    <ProjectList
      address={node.address}
      projects={node.projects}
      waiting={waiting}
      live={live}
      onOpen={openProject}
    />
  );
}
