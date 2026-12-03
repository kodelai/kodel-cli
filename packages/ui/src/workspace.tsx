/** @jsxImportSource preact */
/**
 * The workspace of a wide screen: the projects, the places and the sessions on the left, the place itself in the
 * centre, and the windows the person opened (tasks for now) on the right. A narrow screen keeps the tabs of `App`.
 */
import type { Me } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { AddProject } from "./add-project";
import { usePlatform } from "./context";
import { Home } from "./home";
import { ManagerScreen } from "./manager";
import type { NodeData } from "./node-data";
import { isWaiting } from "./projects";
import { nameOf, RunScreen, StepScreen } from "./run";
import { TaskPanel } from "./task-panel";
import { TasksTab } from "./tasks";
import { Toast } from "./ui";
import { WorkerScreen } from "./worker";
import {
  closeWindow,
  dotOf,
  hashOf,
  historyOf,
  historyWithManagers,
  openWindow,
  type ProjectFilter,
  projectOfRun,
  targetOf,
  toggleWindow,
  type Win,
  type WsRoute,
  workerHash,
} from "./workspace-model";

/** The widths of the side columns, as a person drags them; kept on this device. */
const WIDTHS_KEY = "kodel.workspace.widths";
const LEFT = { initial: 256, min: 180, max: 480 };
const RIGHT = { initial: 380, min: 260, max: 760 };
const clampTo = (limits: { min: number; max: number }, value: number) =>
  Math.round(Math.min(limits.max, Math.max(limits.min, value)));

function usePanelWidths(): [
  { left: number; right: number },
  (side: "left" | "right", width: number, keep: boolean) => void,
] {
  const [widths, setWidths] = useState(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? "{}") as {
        left?: unknown;
        right?: unknown;
      };
      return {
        left: typeof kept.left === "number" ? clampTo(LEFT, kept.left) : LEFT.initial,
        right: typeof kept.right === "number" ? clampTo(RIGHT, kept.right) : RIGHT.initial,
      };
    } catch {
      return { left: LEFT.initial, right: RIGHT.initial };
    }
  });
  const set = (side: "left" | "right", width: number, keep: boolean) => {
    setWidths((old) => {
      const next = { ...old, [side]: clampTo(side === "left" ? LEFT : RIGHT, width) };
      if (keep) {
        try {
          localStorage.setItem(WIDTHS_KEY, JSON.stringify(next));
        } catch {
          // Kept for this page only.
        }
      }
      return next;
    });
  };
  return [widths, set];
}

/** The edge of a side column a person drags to change its width; a double click gives it its first width back. */
function Resizer(props: {
  side: "left" | "right";
  onWidth: (width: number, keep: boolean) => void;
}) {
  const widthAt = (x: number) => (props.side === "left" ? x : window.innerWidth - x);
  return (
    <button
      type="button"
      class={`ws-resize ${props.side === "left" ? "l" : "r"}`}
      id={`ws-resize-${props.side}`}
      aria-label={props.side === "left" ? "Width of the left column" : "Width of the windows"}
      title="Drag to change the width; a double click resets it"
      onPointerDown={(e) => {
        e.preventDefault();
        const handle = e.currentTarget as HTMLElement;
        handle.setPointerCapture(e.pointerId);
        document.body.classList.add("ws-resizing");
        const move = (m: PointerEvent) => props.onWidth(widthAt(m.clientX), false);
        const up = (u: PointerEvent) => {
          props.onWidth(widthAt(u.clientX), true);
          document.body.classList.remove("ws-resizing");
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", up);
          handle.removeEventListener("pointercancel", up);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
      }}
      onDblClick={() => props.onWidth(props.side === "left" ? LEFT.initial : RIGHT.initial, true)}
      onKeyDown={(e) => {
        // Arrows move the edge by 16 px, as a drag would.
        const step = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
        if (step === 0) return;
        e.preventDefault();
        const edge = (e.currentTarget as HTMLElement).getBoundingClientRect();
        props.onWidth(widthAt(edge.left + edge.width / 2 + step), true);
      }}
    />
  );
}

/** The width from which a screen gets the workspace instead of the tabs. */
export const WIDE_QUERY = "(min-width: 760px)";

/** Whether the screen is wide enough for the workspace, kept current as the window is resized. */
export function useWide(): boolean {
  const query = typeof matchMedia === "function" ? matchMedia(WIDE_QUERY) : undefined;
  const [wide, setWide] = useState(query?.matches ?? false);
  useEffect(() => {
    if (query === undefined) return;
    const changed = () => setWide(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return wide;
}

function ProjectSwitch(props: {
  data: NodeData;
  filter: ProjectFilter;
  onFilter: (f: ProjectFilter) => void;
}) {
  const { data, filter } = props;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // A click anywhere else, or Escape, closes the menu.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const label = filter.all ? "All projects" : filter.project;
  const pick = (f: ProjectFilter) => {
    props.onFilter(f);
    setOpen(false);
  };
  return (
    <div class="ws-projsw" ref={box}>
      <button
        type="button"
        id="ws-project"
        class="ws-projbtn"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span class="ws-logo">K</span>
        <span class="ws-pt">
          <span class="ws-pn">{label}</span>
          <span class="ws-ps">
            {data.projects.length} {data.projects.length === 1 ? "project" : "projects"}
          </span>
        </span>
        <span class="ws-chev">▾</span>
      </button>
      {open ? (
        <div class="ws-projmenu" id="ws-project-menu">
          <button
            type="button"
            class="ws-projadd"
            id="ws-project-add"
            onClick={() => {
              setOpen(false);
              location.hash = "#/onboarding";
            }}
          >
            <span class="ws-lbl">+ Add project</span>
          </button>
          <button type="button" aria-current={filter.all} onClick={() => pick({ all: true })}>
            <span class="ws-lbl">All projects</span>
          </button>
          {data.projects.map((p) => (
            <button
              key={p.id}
              type="button"
              data-project={p.id}
              aria-current={!filter.all && filter.project === p.id}
              onClick={() => pick({ all: false, project: p.id })}
            >
              <span class="ws-lbl">{p.id}</span>
              {p.state === "error" || p.state === "missing" ? (
                <span class="ws-faint">{p.state}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function NavLink(props: {
  href: string;
  on: boolean;
  id: string;
  count?: number;
  children: ComponentChildren;
}) {
  return (
    <a class="ws-navlink" id={props.id} href={props.href} aria-current={props.on}>
      <span class="ws-lbl">{props.children}</span>
      {props.count ? <span class="ws-count">{props.count}</span> : null}
    </a>
  );
}

function Left(props: {
  data: NodeData;
  route: WsRoute;
  filter: ProjectFilter;
  onFilter: (f: ProjectFilter) => void;
}) {
  const { data, route, filter } = props;
  const history = useMemo(
    () => historyWithManagers(historyOf(data.runs, filter), data.managers, filter, data.workers),
    [data.runs, data.managers, filter],
  );
  const current =
    route.kind === "run" || route.kind === "step" || route.kind === "manager"
      ? route.id
      : route.kind === "worker"
        ? `${route.project}/${route.wid}`
        : undefined;
  const platform = usePlatform();
  return (
    <aside class="ws-left" aria-label="Sections and sessions">
      {platform.titleBarInset ? (
        <div
          class="ws-drag"
          data-tauri-drag-region
          style={{ height: `${platform.titleBarInset}px` }}
        />
      ) : null}
      <ProjectSwitch data={data} filter={filter} onFilter={props.onFilter} />
      <nav class="ws-nav">
        <NavLink id="ws-new" href="#/" on={route.kind === "home"}>
          New session · board
        </NavLink>
        <NavLink id="ws-tasks" href="#/tasks" on={route.kind === "tasks"}>
          Tasks
        </NavLink>
      </nav>
      <div class="ws-cap">Sessions</div>
      <div class="ws-hist" id="ws-sessions">
        {history.length === 0 ? <p class="ws-faint ws-pad">No sessions yet.</p> : null}
        {history.map((item) =>
          item.kind === "manager" ? (
            <a
              key={`m:${item.manager.id}`}
              class="ws-sess"
              href={`#/manager/${encodeURIComponent(item.manager.id)}`}
              data-manager={item.manager.id}
              aria-current={item.manager.id === current}
              title={`Manager · ${item.manager.title}`}
            >
              <span class={`ws-dot d-mgr${item.manager.state === "running" ? "" : " d-off"}`} />
              <span class="ws-t">{item.manager.title}</span>
              <span class="ws-a">manager</span>
            </a>
          ) : item.kind === "worker" ? (
            <a
              key={`w:${item.project}:${item.worker.wid}`}
              class="ws-sess"
              href={workerHash(item.project, item.worker.wid)}
              data-worker={item.worker.wid}
              data-project={item.project}
              aria-current={`${item.project}/${item.worker.wid}` === current}
              title={`${item.project} · ${item.worker.title}`}
            >
              <span class={`ws-dot d-run${item.worker.state === "running" ? "" : " d-off"}`} />
              <span class="ws-t">{item.worker.title}</span>
              <span class="ws-a">{filter.all ? `${item.project} · session` : "session"}</span>
            </a>
          ) : (
            <a
              key={item.session.id}
              class="ws-sess"
              href={`#/run/${encodeURIComponent(item.session.id)}`}
              data-run={item.session.id}
              data-project={item.project}
              aria-current={item.session.id === current}
              title={`${item.project} · ${item.session.title}`}
            >
              <span class={`ws-dot d-${dotOf(item.session)}`} />
              <span class="ws-t">{nameOf(item.session) ?? item.session.title}</span>
              {filter.all ? <span class="ws-a">{item.project}</span> : null}
            </a>
          ),
        )}
      </div>
      <div class="ws-nodes" id="ws-nodes">
        <div class="ws-node" data-live={data.live}>
          <span class={`ws-dot ${data.live ? "d-done" : "d-fail"}`} />
          <b>This node</b>
          <span class="ws-sp" />
          <span class="ws-faint">{data.live ? "live" : "offline"}</span>
        </div>
        {platform.sideFooter ? <div class="ws-footer">{platform.sideFooter}</div> : null}
      </div>
    </aside>
  );
}

/** A place that is not built yet: says what it will be, so the skeleton can be clicked through. */
function Soon(props: { id: string; title: string; children: ComponentChildren }) {
  return (
    <div class="ws-view" id={props.id}>
      <header class="ws-head" data-tauri-drag-region>
        <h1>{props.title}</h1>
      </header>
      <div class="ws-soon">{props.children}</div>
    </div>
  );
}

function Center(props: { data: NodeData & { me: Me }; route: WsRoute; filter: ProjectFilter }) {
  const { data, route } = props;
  const { me, runs, project, choose } = data;
  const runId = route.kind === "run" || route.kind === "step" ? route.id : undefined;
  const runProject = runId === undefined ? undefined : projectOfRun(runs, runId);
  // A run is read from its own project: the client's calls go there first.
  useEffect(() => {
    if (runProject !== undefined && runProject !== project) choose(runProject);
  }, [runProject, project]);

  switch (route.kind) {
    case "home":
      return <Home data={data} filter={props.filter} />;
    case "run":
    case "step": {
      if (runProject !== undefined && runProject !== project) {
        return <p class="ws-faint ws-pad">Opening…</p>;
      }
      const session = runs.get(project ?? "")?.sessions.find((s) => s.id === route.id);
      return (
        <div class="ws-view ws-embed" id="ws-run" data-run={route.id}>
          {route.kind === "step" ? (
            <StepScreen
              key={`${project}:${route.id}:${route.index}`}
              id={route.id}
              index={route.index}
              title={nameOf(session)}
            />
          ) : (
            <RunScreen
              key={`${project}:${route.id}`}
              id={route.id}
              session={session}
              me={me}
              now={data.now}
              notify={data.notify}
            />
          )}
        </div>
      );
    }
    case "manager":
      return <ManagerScreen key={route.id} id={route.id} data={data} />;
    case "worker":
      return (
        <WorkerScreen
          key={`${route.project}/${route.wid}`}
          project={route.project}
          wid={route.wid}
          data={data}
        />
      );
    case "tasks":
      return me.canTasks ? (
        <div class="ws-view ws-embed" id="ws-tasks-view">
          <TasksTab me={me} onMore={() => undefined} notify={data.notify} />
        </div>
      ) : (
        <Soon id="ws-tasks-view" title="Tasks">
          <p>
            Tasks are off in <code>{me.project}</code>.
          </p>
        </Soon>
      );
    case "onboarding":
      return (
        <div class="ws-view ws-ap-place" id="ws-onboarding" data-tauri-drag-region>
          <AddProject />
        </div>
      );
  }
}

function Windows(props: {
  data: NodeData;
  wins: Win[];
  onClose: (w: Win) => void;
  onToggle: (w: Win) => void;
}) {
  return (
    <aside class="ws-right" id="ws-windows" aria-label="Windows">
      {props.wins.map((w) => (
        <section
          key={`${w.kind}:${w.project ?? ""}:${w.id}`}
          class={`ws-win${w.folded ? " folded" : ""}`}
          data-window={`${w.kind}:${w.id}`}
          data-project={w.project}
        >
          <div class="ws-wbar">
            <button
              type="button"
              class="ws-wtog"
              aria-expanded={!w.folded}
              aria-label={w.folded ? "Unfold" : "Fold"}
              onClick={() => props.onToggle(w)}
            >
              {w.folded ? "▸" : "▾"}
            </button>
            <span class="ws-wk">Task</span>
            <span class="ws-wt">{w.id}</span>
            <button type="button" class="ws-wx" aria-label="Close" onClick={() => props.onClose(w)}>
              ×
            </button>
          </div>
          {w.folded ? null : (
            <div class="ws-wbody">
              <TaskPanel
                taskKey={w.id}
                project={w.project}
                sessions={props.data.runs.get(w.project ?? props.data.project ?? "")?.sessions}
                workers={props.data.workers.get(w.project ?? props.data.project ?? "")}
                onOpened={(worker) => {
                  const project = w.project ?? props.data.project;
                  if (project === undefined) return;
                  props.data.refreshWorkers(project);
                  location.hash = workerHash(project, worker.wid);
                }}
                now={props.data.now}
                notify={props.data.notify}
              />
            </div>
          )}
        </section>
      ))}
    </aside>
  );
}

export function Workspace(props: { data: NodeData & { me: Me } }) {
  const { data } = props;
  const start = targetOf(location.hash);
  const [route, setRoute] = useState<WsRoute>("route" in start ? start.route : { kind: "home" });
  const [wins, setWins] = useState<Win[]>(
    "task" in start
      ? openWindow([], {
          kind: "task",
          id: start.task,
          ...(start.project === undefined ? {} : { project: start.project }),
        })
      : [],
  );
  const [filter, setFilterState] = useState<ProjectFilter>({ all: true });
  const [widths, setWidth] = usePanelWidths();
  const routeRef = useRef(route);
  routeRef.current = route;

  useEffect(() => {
    const onHash = () => {
      const target = targetOf(location.hash);
      if ("route" in target) {
        setRoute(target.route);
        return;
      }
      // A task opens beside the place, which stays: the address goes back to it.
      setWins((old) =>
        openWindow(old, {
          kind: "task",
          id: target.task,
          ...(target.project === undefined ? {} : { project: target.project }),
        }),
      );
      history.replaceState(null, "", hashOf(routeRef.current));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const setFilter = (f: ProjectFilter) => {
    setFilterState(f);
    if (!f.all) data.choose(f.project);
  };

  const waiting = data.inbox.filter(isWaiting).length;
  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Kodel` : "Kodel";
  }, [waiting]);

  return (
    <div
      class={`ws${wins.length === 0 ? " no-right" : ""}`}
      data-route={route.kind}
      style={{ "--ws-left-w": `${widths.left}px`, "--ws-right-w": `${widths.right}px` }}
    >
      <Left data={data} route={route} filter={filter} onFilter={setFilter} />
      <Resizer side="left" onWidth={(w, keep) => setWidth("left", w, keep)} />
      {wins.length > 0 ? (
        <Resizer side="right" onWidth={(w, keep) => setWidth("right", w, keep)} />
      ) : null}
      <main class="ws-center" aria-label="Place">
        <Center data={data} route={route} filter={filter} />
      </main>
      {wins.length > 0 ? (
        <Windows
          data={data}
          wins={wins}
          onClose={(w) => setWins((old) => closeWindow(old, w))}
          onToggle={(w) => setWins((old) => toggleWindow(old, w))}
        />
      ) : null}
      {data.toast ? <Toast text={data.toast.text} ok={data.toast.ok} /> : null}
    </div>
  );
}
