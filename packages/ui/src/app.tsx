/** @jsxImportSource preact */
/** The screens of one node: pairing, the list of runs (kept current by the node's event stream) and a run. */

import type { Me } from "@kodel-ai/node-client";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { AddProject, BrokenProjects } from "./add-project";
import { useClient } from "./context";
import { Icon, type IconName } from "./icons";
import { RunsTab } from "./list";
import { useNodeData } from "./node-data";
import { NodeSwitch } from "./node-switch";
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

function routeOf(hash: string): Route {
  const pair = /^#pair=([A-Za-z0-9_-]+)$/.exec(hash);
  if (pair?.[1]) return { kind: "pair", code: pair[1] };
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
  canCancel: false,
  canStartTask: false,
  canStopAgent: false,
  canChat: false,
};

export function App() {
  const data = useNodeData();
  const { me, projects, project, runs, inbox, live, now, unreachable, noProject, toast } = data;
  const { choose, whoami, notify } = data;
  const wide = useWide();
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

  if (route.kind === "pair" && !me) {
    return <PairScreen code={route.code} onPaired={whoami} />;
  }
  if (me === undefined && noProject && wide) {
    return <Workspace data={{ ...data, me: NO_PROJECT_ME }} empty />;
  }
  if (me === undefined) {
    return unreachable ? (
      <div class="pair">
        <h1>Can't reach Kodel</h1>
        <p class="muted">
          Is <code>kodel daemon</code> running? Trying again…
        </p>
      </div>
    ) : noProject ? (
      <div class="ws-solo ws-ap-place" id="no-project" data-tauri-drag-region>
        <NodeSwitch live={live} />
        <BrokenProjects projects={projects} />
        <AddProject />
        <p class="ws-faint ws-solo-foot">
          Or run <code>kodel project add</code> in a project on the node's computer.
        </p>
      </div>
    ) : (
      <p class="empty ws-late">Loading…</p>
    );
  }
  if (me === null) return <PairScreen onPaired={whoami} />;
  if (wide) return <Workspace data={{ ...data, me }} />;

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
