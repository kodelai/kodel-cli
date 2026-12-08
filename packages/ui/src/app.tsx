/** @jsxImportSource preact */
/** The screens of one node: pairing, the list of runs (kept current by the node's event stream) and a run. */

import type { Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { AddProject } from "./add-project";
import { useClient } from "./context";
import { Icon, type IconName } from "./icons";
import { RunsTab } from "./list";
import { type NodeData, useNodeData } from "./node-data";
import { NodeSwitch } from "./node-switch";
import { pairCodeOf } from "./pair-link";
import { groupRuns, isWaiting } from "./projects";
import { PLAIN_TEXT } from "./prompt";
import { nameOf, RunScreen, StepScreen } from "./run";
import { TaskScreen, TasksTab } from "./tasks";
import { Modal, Toast } from "./ui";
import { useWide, Workspace } from "./workspace";

type TabName = "runs" | "pipelines" | "tasks" | "stats";
type Route =
  | { kind: "tab"; tab: TabName }
  | { kind: "run"; id: string }
  | { kind: "step"; id: string; index: number | "journal" }
  | { kind: "task"; key: string }
  | { kind: "pair"; code: string };

const TABS: { tab: TabName; label: string; icon: IconName }[] = [
  { tab: "runs", label: "Runs", icon: "inbox" },
  { tab: "pipelines", label: "Pipelines", icon: "route" },
  { tab: "tasks", label: "Tasks", icon: "tasks" },
  { tab: "stats", label: "Stats", icon: "chart" },
];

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

function routeOf(hash: string): Route {
  const pair = pairCodeOf(hash);
  if (pair) return { kind: "pair", code: pair };
  const step = /^#\/run\/([^/]+)\/(?:step\/(\d+)|(journal))$/.exec(hash);
  if (step?.[1]) {
    return {
      kind: "step",
      id: decodeURIComponent(step[1]),
      index: step[3] ? "journal" : Number(step[2]),
    };
  }
  const task = /^#\/task\/([^/?]+)(?:\?project=[^&]*)?$/.exec(hash);
  if (task?.[1]) return { kind: "task", key: decodeURIComponent(task[1]) };
  const run = /^#\/run\/([^/]+)$/.exec(hash);
  if (run?.[1]) return { kind: "run", id: decodeURIComponent(run[1]) };
  const tab = TABS.find((t) => hash === `#/${t.tab}`);
  return { kind: "tab", tab: tab?.tab ?? "runs" };
}

function TabBar(props: { current: TabName; waiting: number }) {
  return (
    <nav class="tabbar">
      {TABS.map((t) => (
        <a key={t.tab} href={`#/${t.tab}`} class={t.tab === props.current ? "on" : ""}>
          <span class="tab-icon">
            <Icon name={t.icon} />
            {t.tab === "runs" && props.waiting > 0 ? (
              <span class="badge">{props.waiting}</span>
            ) : null}
          </span>
          {t.label}
        </a>
      ))}
    </nav>
  );
}

function Soon(props: { title: string }) {
  return (
    <div class="screen">
      <header class="bar">
        <div class="bar-title">
          <h1>{props.title}</h1>
        </div>
      </header>
      <p class="empty">Coming next.</p>
    </div>
  );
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

/** A screen by the place it is at: where the list was scrolled is kept per screen. */
const routeKey = (r: Route) =>
  r.kind === "tab"
    ? r.tab
    : r.kind === "run"
      ? `run:${r.id}`
      : r.kind === "step"
        ? `step:${r.id}:${r.index}`
        : r.kind === "task"
          ? `task:${r.key}`
          : "pair";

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
  const [got, setGot] = useState<Got | undefined>();
  const data = props.notice === undefined && got?.node === props.node ? got?.data : undefined;
  return (
    <>
      {props.notice === undefined ? (
        <NodeSource key={props.node ?? ""} node={props.node} onData={setGot} />
      ) : null}
      <Screens node={props.node} data={data} notice={props.notice} />
    </>
  );
}

/** The middle while the node is asked: it shows only when the wait lasts. */
const LOADING = <p class="empty ws-late">Loading…</p>;

function Screens(props: {
  node: string | undefined;
  data: NodeData | undefined;
  notice: ComponentChildren | undefined;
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
  if (me === undefined && noProject && wide) {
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
    if (noProject) {
      return (
        <div class="ws-solo ws-ap-place" id="no-project" data-tauri-drag-region>
          <NodeSwitch live={data.live} />
          <AddProject />
          <p class="ws-faint ws-solo-foot">
            Or run <code>kodel project add</code> in a project on the node's computer.
          </p>
        </div>
      );
    }
    return wide && framed ? <Workspace node={node} pending={LOADING} /> : LOADING;
  }
  if (me === null) return <PairScreen onPaired={whoami} />;
  if (wide) return <Workspace node={node} data={{ ...data, me }} />;
  return <Narrow key={node ?? ""} data={{ ...data, me }} />;
}

/** The tabs of a narrow screen. */
function Narrow(props: { data: NodeData & { me: Me } }) {
  const { me, projects, project, runs, inbox, live, now, toast, choose, notify } = props.data;
  const [route, setRoute] = useState<Route>(routeOf(location.hash));
  const scrolls = useRef(new Map<string, number>());
  const shown = useRef(routeKey(route));
  const [more, setMore] = useState(false);

  useEffect(() => {
    history.scrollRestoration = "manual";
    const onHash = () => {
      // Where the screen being left was scrolled, so that coming back finds the same place.
      scrolls.current.set(shown.current, window.scrollY);
      setRoute(routeOf(location.hash));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useLayoutEffect(() => {
    const key = routeKey(route);
    shown.current = key;
    window.scrollTo(0, scrolls.current.get(key) ?? 0);
  }, [route]);

  const sessions = project === undefined ? undefined : runs.get(project)?.sessions;
  const waiting = inbox.filter(isWaiting).length;
  const tab: TabName = route.kind === "tab" ? route.tab : route.kind === "task" ? "tasks" : "runs";
  document.title = waiting > 0 ? `(${waiting}) Kodel` : "Kodel";

  return (
    <div class="app">
      {route.kind === "task" ? (
        <TaskScreen
          taskKey={route.key}
          sessions={sessions}
          me={me}
          now={now}
          notify={notify}
          nameOf={nameOf}
        />
      ) : route.kind === "step" ? (
        <StepScreen
          id={route.id}
          index={route.index}
          title={nameOf(sessions?.find((s) => s.id === route.id))}
        />
      ) : route.kind === "run" ? (
        <RunScreen
          id={route.id}
          session={sessions?.find((s) => s.id === route.id)}
          me={me}
          now={now}
          notify={notify}
        />
      ) : (
        <>
          {tab === "runs" ? (
            <RunsTab
              groups={groupRuns(projects, runs)}
              current={me.project}
              inbox={inbox}
              now={now}
              live={live}
              onProject={choose}
              onMore={() => setMore(true)}
            />
          ) : tab === "tasks" ? (
            <TasksTab me={me} onMore={() => setMore(true)} notify={notify} />
          ) : (
            <Soon title={TABS.find((t) => t.tab === tab)?.label ?? ""} />
          )}
          <TabBar current={tab} waiting={waiting} />
        </>
      )}
      {more ? (
        <Modal
          title={me.project}
          onClose={() => setMore(false)}
          actions={
            <button type="button" class="btn" onClick={() => setMore(false)}>
              Close
            </button>
          }
        >
          <div class="sheet-row">
            <span>Connection</span>
            <span class="muted">{live ? "live" : "offline"}</span>
          </div>
          <div class="sheet-row">
            <span>This device</span>
            <span class="muted">{me.device.name}</span>
          </div>
          {me.source === "demo" ? (
            <div class="sheet-row">
              <span>Data</span>
              <span class="muted">sample runs</span>
            </div>
          ) : null}
          <div class="sheet-row">
            <span>Unpair</span>
            <span class="muted">
              <code>kodel web revoke {me.device.id}</code> on the computer
            </span>
          </div>
        </Modal>
      ) : null}
      {toast ? <Toast text={toast.text} ok={toast.ok} /> : null}
    </div>
  );
}
