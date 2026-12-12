/** @jsxImportSource preact */
/**
 * The pipelines of the node's projects (`docs/pipelines.md`, "The window"): their list, one pipeline as a diagram of
 * its steps with the window of a step on the right, its text and its versions, the person's draft (changed in the
 * form or as YAML, checked by the engine as it is typed) and its save, an agent's proposal with what it changes, and
 * a new pipeline from a template or designed by the agent. The person decides: the agent only proposes.
 */
import {
  ApiError,
  type Me,
  type PipelineEdit,
  type PipelineListView,
  type PipelineNodeSpec,
  type PipelineNodeStats,
  type PipelineProposalView,
  type PipelineSpecView,
  type PipelineSummaryView,
} from "@kodel-ai/node-client";
import { type ComponentChildren, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { useDraft } from "./draft";
import type { NodeData } from "./node-data";
import {
  changeDraft,
  draftChanged,
  draftOf,
  dropDraft,
  loadPipeline,
  type PipelineSession,
  REDACTED_EDIT,
  selectStep,
  sessionOf,
  startDraft,
  updateSession,
  usePipelineSession,
} from "./pipeline-session";
import {
  askToChange,
  askToDesign,
  backMark,
  checkWords,
  diffCounts,
  emptyPipeline,
  failRate,
  failWhenAll,
  holderOf,
  hunks,
  type Layout,
  layoutPipeline,
  lineDiff,
  PIPELINE_NAME,
  placeText,
  renamed,
  shortDuration,
  TEMPLATES,
  unchangedSteps,
  workOf,
} from "./pipelines-model";
import { PLAIN_TEXT } from "./prompt";
import {
  type ProjectFilter,
  pipelineHash,
  proposalHash,
  stepWinId,
  workerHash,
} from "./workspace-model";

type Data = NodeData & { me: Me };

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A step's window opens on the right: the workspace listens for it, as for a file's. */
export const STEP_WINDOW_EVENT = "kodel:step-window";
export interface StepWindowDetail {
  project: string;
  id: string;
}
function openStepWindow(project: string, pipeline: string, slug: string) {
  window.dispatchEvent(
    new CustomEvent<StepWindowDetail>(STEP_WINDOW_EVENT, {
      detail: { project, id: stepWinId(pipeline, slug) },
    }),
  );
}

/** The projects a list of pipelines covers: the one the filter names, else every one the node serves. */
function projectsOf(data: Data, filter: ProjectFilter): string[] {
  if (!filter.all) return [filter.project];
  return data.projects.filter((p) => p.state === "active" || p.state === "idle").map((p) => p.id);
}

/** How many proposals of pipelines wait in the projects the filter shows. */
export function proposalsWaiting(data: NodeData, filter: ProjectFilter): number {
  let n = 0;
  for (const [project, runs] of data.runs) {
    if (filter.all || filter.project === project) n += runs.proposals;
  }
  return n;
}

// ── the strip of a card ──────────────────────────────────────────────────────

function Strip(props: { strip: PipelineSummaryView["strip"] }) {
  return (
    <span class="pl-strip" aria-hidden="true">
      {props.strip.map((s, i) =>
        Array.isArray(s) ? (
          <span class="pl-sfork" key={i}>
            <i class={`k-${s[0]}`} />
            <i class={`k-${s[1]}`} />
          </span>
        ) : (
          <i key={i} class={`k-${s}`} />
        ),
      )}
    </span>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function facts(p: { steps: number; gates: number; forks: number }): string {
  return [
    plural(p.steps, "step"),
    plural(p.gates, "gate"),
    ...(p.forks > 0 ? [plural(p.forks, "fork")] : []),
  ].join(" · ");
}

// ── the list ─────────────────────────────────────────────────────────────────

export function PipelinesScreen(props: { data: Data; filter: ProjectFilter }) {
  const api = useClient();
  const { data, filter } = props;
  const projects = projectsOf(data, filter);
  const [lists, setLists] = useState<Map<string, PipelineListView | string>>(new Map());
  const waiting = proposalsWaiting(data, filter);
  const key = projects.join("\u0000");
  useEffect(() => {
    let live = true;
    for (const project of projects) {
      api.pipelines(project).then(
        (view) => live && setLists((old) => new Map(old).set(project, view)),
        (e) =>
          live &&
          setLists((old) =>
            new Map(old).set(
              project,
              e instanceof ApiError && e.status === 404
                ? "This node does not serve pipelines yet: it runs an older kodel."
                : messageOf(e),
            ),
          ),
      );
    }
    return () => {
      live = false;
    };
  }, [key, waiting]);

  const one = projects.length === 1 ? projects[0] : undefined;
  const firstList = one === undefined ? undefined : lists.get(one);
  return (
    <div class="ws-view pl-place" id="ws-pipelines">
      <header class="ws-head" data-tauri-drag-region>
        <h1>Pipelines</h1>
        <span class="ws-faint">
          {one === undefined
            ? "all projects"
            : typeof firstList === "object"
              ? `${one} · ${firstList.place.store === "home" ? "on this machine" : "in the project"}`
              : one}
        </span>
        <span class="ws-sp" />
        <a
          class="ws-btn primary pl-hbtn"
          id="pl-new"
          href={one === undefined ? "#/pipeline-new" : `#/pipeline-new/${encodeURIComponent(one)}`}
        >
          + New pipeline
        </a>
      </header>
      <div class="pl-scroll">
        <div class="pl-col">
          {projects.length === 0 ? <p class="ws-faint">No project is served here.</p> : null}
          {projects.map((project) => {
            const list = lists.get(project);
            return (
              <ProjectPipelines
                key={project}
                project={project}
                list={list}
                caption={projects.length > 1}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ProjectPipelines(props: {
  project: string;
  list: PipelineListView | string | undefined;
  caption: boolean;
}) {
  const { project, list } = props;
  if (list === undefined) return <p class="ws-faint pl-loading">Reading the pipelines…</p>;
  if (typeof list === "string") {
    return (
      <section class="pl-proj" data-project={project}>
        {props.caption ? <h2 class="pl-h">{project}</h2> : null}
        <p class="ws-bad">{list}</p>
      </section>
    );
  }
  const empty = list.pipelines.length === 0 && list.problems.length === 0;
  return (
    <section class="pl-proj" data-project={project}>
      {list.proposals.length > 0 ? (
        <>
          <h2 class="pl-h">Waiting for you{props.caption ? ` · ${project}` : ""}</h2>
          {list.proposals.map((p) => (
            <a
              key={p.name}
              class="pl-wait"
              href={proposalHash(project, p.name)}
              data-proposal={p.name}
            >
              <span class="tf-st waiting">!</span>
              <span class="pl-wtext">
                <b>{p.name}</b> · {p.kind === "new" ? "new pipeline" : "change"} proposed by the
                agent
                <br />
                <span class="ws-faint">{p.summary}</span>
              </span>
              <span class="ws-btn">Review</span>
            </a>
          ))}
        </>
      ) : null}
      <h2 class="pl-h">
        {props.caption ? project : "In this project"}{" "}
        <span class="ws-faint">{list.pipelines.length}</span>
      </h2>
      {empty ? (
        <div class="pl-none">
          <p class="ws-faint">
            No pipeline yet. A run needs one: start from a template, or let the agent design one.
          </p>
          <a class="ws-btn" href={`#/pipeline-new/${encodeURIComponent(project)}`}>
            + New pipeline
          </a>
        </div>
      ) : null}
      {list.pipelines.map((p) => (
        <a key={p.name} class="pl-card" href={pipelineHash(project, p.name)} data-pipeline={p.name}>
          <div class="pl-ctop">
            <span class="pl-cname">{p.name}</span>
            {p.proposal ? <span class="pl-badge wait">proposal</span> : null}
            <span class="ws-sp" />
            <span class="pl-cstats">
              {p.going > 0 ? (
                <span class="pl-going">
                  <span class="ws-dot d-run" />
                  {plural(p.going, "run")} going
                </span>
              ) : null}
              <span>{p.runs === 0 ? "not run yet" : plural(p.runs, "run")}</span>
            </span>
          </div>
          {p.description ? <p class="pl-cdesc">{p.description}</p> : null}
          <div class="pl-cbot">
            <Strip strip={p.strip} />
            <span class="ws-faint pl-cfacts">{facts(p)}</span>
          </div>
        </a>
      ))}
      {list.problems.map((p) => (
        <div key={p.file} class="pl-card bad" data-problem={p.file}>
          <div class="pl-ctop">
            <span class="pl-cname">{p.file.replace(/\.ya?ml$/, "")}</span>
            <span class="pl-badge bad">cannot be read</span>
          </div>
          <p class="pl-cerr">
            <span class="mono">{p.file}</span> {p.message.replace(/^pipeline is invalid: /, "")}. No
            run can start on it until it is fixed.
          </p>
        </div>
      ))}
      <p class="pl-foot ws-faint">
        {placeText(list.place.store)} Folder: <span class="mono">{list.place.folder}</span> ·{" "}
        <a class="pl-link" href={`#/settings/${encodeURIComponent(project)}`}>
          change in the settings
        </a>
      </p>
    </section>
  );
}

// ── the diagram ──────────────────────────────────────────────────────────────

const COLS = [272, 192, 192, 192];
const COL_GAP = 22;
const PITCH = 52;
const H = 34;
const PADL = 40;
const PADT = 12;

const colX = (c: number) =>
  PADL +
  COLS.slice(0, c).reduce((a, w) => a + w + COL_GAP, 0) +
  (c >= COLS.length ? (c - COLS.length + 1) * 214 : 0);
const colW = (c: number) => COLS[c] ?? 192;
const rowY = (r: number) => PADT + r * PITCH;

type Changes = Map<string, string[]>;

function Graph(props: {
  spec: PipelineSpecView;
  layout: Layout;
  stats: Map<string, PipelineNodeStats>;
  showStats: boolean;
  selected: string | undefined;
  changes: Changes;
  bad: Set<string>;
  onSelect: (slug: string) => void;
}) {
  const { spec, layout, stats, showStats, selected, changes, bad } = props;
  const at = new Map(layout.nodes.map((n) => [n.slug, n]));
  const kinds = new Map(spec.nodes.map((n) => [n.slug, n]));
  const width = colX(layout.cols - 1) + colW(layout.cols - 1) + 8;
  const height = rowY(layout.rows - 1) + H + 12;
  const paths: ComponentChildren[] = [];
  const labels: ComponentChildren[] = [];
  // Two ways between the same steps are one line: the way on success, if one of them is.
  const drawn = new Set<string>();
  const pairs = new Set(layout.edges.filter((e) => e.main).map((e) => `${e.from}>${e.to}`));
  layout.edges.forEach((e, i) => {
    const a = at.get(e.from);
    const b = at.get(e.to);
    if (!a || !b) return;
    const pair = `${e.from}>${e.to}`;
    if (e.way !== "back") {
      if (drawn.has(pair) || (!e.main && pairs.has(pair))) return;
      drawn.add(pair);
    }
    const hot = e.way === "back" && e.from === selected;
    if (e.way === "back" && !hot) return;
    const cls = `pl-e${e.main ? "" : " dash"}${hot ? " hot" : ""}`;
    const key = `${e.from}>${e.to}>${e.when}>${i}`;
    if (e.way === "back") {
      const gx = PADL - 18;
      const y1 = rowY(a.row) + H / 2;
      const y2 = rowY(b.row) + H / 2;
      paths.push(
        <path
          key={key}
          class={cls}
          d={`M${colX(a.col)} ${y1} H${gx + 8} Q${gx} ${y1} ${gx} ${y1 - 8} V${y2 + 8} Q${gx} ${y2} ${gx + 8} ${y2} H${colX(b.col) - 2}`}
          marker-end="url(#pl-ahh)"
        />,
      );
      labels.push(
        <span
          key={key}
          class="pl-elabel hot vert"
          style={{ left: `${gx - 7}px`, top: `${(y1 + y2) / 2}px` }}
        >
          {e.when}
        </span>,
      );
      return;
    }
    if (e.way === "side") {
      const right = b.col > a.col;
      const sx = right ? colX(a.col) + colW(a.col) : colX(a.col);
      const ex = right ? colX(b.col) - 1 : colX(b.col) + colW(b.col) + 1;
      const y = rowY(a.row) + H / 2;
      paths.push(<path key={key} class={cls} d={`M${sx} ${y} H${ex}`} marker-end="url(#pl-ah)" />);
      return;
    }
    if (a.col === b.col) {
      const x = colX(a.col) + colW(a.col) / 2;
      paths.push(
        <path
          key={key}
          class={cls}
          d={`M${x} ${rowY(a.row) + H} V${rowY(b.row) - 1}`}
          marker-end="url(#pl-ah)"
        />,
      );
      if (!e.main) {
        labels.push(
          <span
            key={key}
            class="pl-elabel"
            style={{ left: `${x + 6}px`, top: `${rowY(a.row) + H + 1}px` }}
          >
            {e.when}
          </span>,
        );
      }
      return;
    }
    const sy = rowY(a.row) + H;
    const ey = rowY(b.row) - 1;
    const sx = b.col > a.col ? colX(a.col) + colW(a.col) - 30 : colX(a.col) + 30;
    const ex = b.col > a.col ? colX(b.col) + 30 : colX(b.col) + colW(b.col) - 30;
    const my =
      sy + Math.min(PITCH - H, ey - sy) / 2 + (ey - sy > PITCH ? (ey - sy - PITCH + H) / 2 : 0);
    paths.push(
      <path
        key={key}
        class={cls}
        d={`M${sx} ${sy} C${sx} ${my} ${ex} ${my} ${ex} ${ey}`}
        marker-end="url(#pl-ah)"
      />,
    );
    if (!e.main) {
      labels.push(
        <span key={key} class="pl-elabel" style={{ left: `${ex + 7}px`, top: `${ey - 15}px` }}>
          {e.when}
        </span>,
      );
    }
  });
  return (
    <div class="pl-graph" style={{ width: `${width}px`, height: `${height}px` }} id="pl-graph">
      <svg class="pl-svg" width={width} height={height} aria-hidden="true">
        <defs>
          <marker
            id="pl-ah"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0 L8 4 L0 8 z" class="pl-ahead" />
          </marker>
          <marker
            id="pl-ahh"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0 L8 4 L0 8 z" class="pl-ahead hot" />
          </marker>
        </defs>
        {paths}
      </svg>
      {labels}
      {layout.nodes.map((n) => {
        const node = kinds.get(n.slug);
        const s = stats.get(n.slug);
        const rate = failRate(s);
        const back = backMark(n.slug, layout);
        const change = changes.get(n.slug);
        const tags = [
          ...(node?.join ? ["join"] : []),
          ...(layout.forks.has(n.slug) ? ["fork"] : []),
          ...(typeof node?.params.model === "string" ? [node.params.model] : []),
        ];
        const median =
          showStats && s !== undefined && s.median_s > 0 ? shortDuration(s.median_s) : "";
        return (
          <button
            key={n.slug}
            type="button"
            class={`pl-node k-${n.kind}${selected === n.slug ? " sel" : ""}${change?.includes("added") ? " d-new" : ""}${bad.has(n.slug) ? " bad" : ""}`}
            style={{
              left: `${colX(n.col)}px`,
              top: `${rowY(n.row)}px`,
              width: `${colW(n.col)}px`,
              height: `${H}px`,
            }}
            data-step={n.slug}
            aria-pressed={selected === n.slug}
            title={`${n.slug} · ${holderOf(n.kind)}`}
            onClick={() => props.onSelect(n.slug)}
          >
            <span class="pl-nname">{n.slug}</span>
            {tags.map((t) => (
              <span key={t} class="pl-tag">
                {t}
              </span>
            ))}
            {change && !change.includes("added") ? (
              <span class="pl-diff changed">changed</span>
            ) : null}
            {change?.includes("added") ? <span class="pl-diff new">new</span> : null}
            <span class="ws-sp" />
            {back ? (
              <span class="pl-back" title="Where it goes back on a failure, and how often it fails">
                {back}
                {showStats && rate !== undefined && rate > 0 ? ` ${rate}%` : ""}
              </span>
            ) : null}
            {median ? <span class="pl-stat">{median}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function Legend() {
  return (
    <div class="pl-legend">
      <span class="k-agent">agent</span>
      <span class="k-command">command</span>
      <span class="k-human">you decide</span>
      <span class="pl-lgdash">only on that outcome</span>
      <span>↺ goes back · how often it fails</span>
      <span>time: median</span>
    </div>
  );
}

// ── one pipeline ─────────────────────────────────────────────────────────────

type View = "steps" | "yaml" | "history" | "review";

/** The text's issues, by the step each is about (`nodes.<i>`), so the diagram marks the step. */
function badSteps(s: PipelineSession): Set<string> {
  const out = new Set<string>();
  const spec = s.spec;
  if (!spec || !s.check || s.check.ok) return out;
  for (const issue of s.check.issues) {
    if (issue.path[0] === "nodes" && typeof issue.path[1] === "number") {
      const slug = spec.nodes[issue.path[1]]?.slug;
      if (slug) out.add(slug);
    }
    const m = /node "([^"]+)"/.exec(issue.message);
    if (m?.[1]) out.add(m[1]);
  }
  return out;
}

export function PipelineScreen(props: {
  project: string;
  name: string;
  data: Data;
  fresh?: boolean;
}) {
  const api = useClient();
  const { project, name, data } = props;
  const s = usePipelineSession(project, name);
  const [view, setView] = useState<View>("steps");
  const [showStats, setShowStats] = useState(true);
  const editing = s.draft !== undefined;

  useEffect(() => {
    // A new pipeline that was not saved yet has nothing on the node to read.
    if (s.draft !== undefined && s.draft.base === undefined) return;
    void loadPipeline(api, project, name);
  }, [project, name]);
  // A draft read back from the page's storage is checked again.
  useEffect(() => {
    if (s.draft !== undefined && s.check === undefined) {
      void changeDraft(api, project, name, s.draft.text);
    }
  }, [project, name, s.draft !== undefined]);

  const spec = (editing ? s.spec : s.view?.spec) ?? s.view?.spec;
  const layout = useMemo(() => (spec ? layoutPipeline(spec) : undefined), [spec]);
  const stats = useMemo(
    () => new Map((s.view?.stats.nodes ?? []).map((n) => [n.node, n])),
    [s.view?.stats],
  );
  const changes: Changes = useMemo(
    () => new Map((editing ? (s.check?.changes ?? []) : []).map((c) => [c.slug, c.changes])),
    [editing, s.check?.changes],
  );
  const fresh = props.fresh === true || (editing && s.draft?.base === undefined);
  const bad = badSteps(s);
  const select = (slug: string) => {
    selectStep(project, name, slug);
    openStepWindow(project, name, slug);
  };
  const edit = () => {
    if (!s.view) return;
    startDraft(project, name, draftOf(s.view));
    void changeDraft(api, project, name, s.view.yaml);
  };
  const discard = () => {
    dropDraft(project, name);
    setView("steps");
    if (fresh) location.hash = "#/pipelines";
  };

  if (s.error !== undefined && !editing) {
    return (
      <div class="ws-view pl-place">
        <header class="ws-head" data-tauri-drag-region>
          <h1>{name}</h1>
        </header>
        <div class="pl-col">
          <p class="ws-bad" id="pl-error">
            {s.error}
          </p>
          <a class="ws-btn" href="#/pipelines">
            Back to the pipelines
          </a>
        </div>
      </div>
    );
  }
  if (!editing && s.view === undefined) {
    return (
      <p class="ws-faint ws-pad">
        {props.fresh ? "Nothing to edit: start a new pipeline again." : "Reading the pipeline…"}
      </p>
    );
  }

  const place = s.view?.place;
  const lastVersion = s.view?.versions.at(-1)?.n;
  return (
    <div
      class={`ws-view pl-place${editing ? " editing" : ""}`}
      id="ws-pipeline"
      data-pipeline={name}
      data-editing={editing ? "" : undefined}
    >
      <header class="ws-head" data-tauri-drag-region>
        <h1>{name}</h1>
        {editing ? (
          <span class="pl-badge mine">{fresh ? "new · not saved" : "editing"}</span>
        ) : place ? (
          <span class="ws-faint pl-file">
            {place.store === "home" ? "on this machine" : s.view?.file}
            {lastVersion !== undefined ? ` · v${lastVersion}` : ""}
          </span>
        ) : null}
        <span class="ws-sp" />
        {view !== "review" ? (
          <fieldset class="ws-chips" aria-label="View of the pipeline">
            {(["steps", "yaml", ...(fresh ? [] : ["history"])] as View[]).map((v) => (
              <button
                key={v}
                type="button"
                class="ws-chip"
                id={`pl-view-${v}`}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {v === "steps" ? "Steps" : v === "yaml" ? "YAML" : "History"}
              </button>
            ))}
          </fieldset>
        ) : null}
        {editing ? null : s.view?.redacted ? (
          <span
            class="ws-faint"
            title="The text has something that looks like a secret: change it in the file"
          >
            read only
          </span>
        ) : (
          <button type="button" class="ws-btn pl-hbtn" id="pl-edit" onClick={edit}>
            Edit
          </button>
        )}
      </header>
      <div class="pl-scroll" id="pl-scroll">
        {view === "steps" ? (
          <>
            <div class="pl-sub">
              <span>{spec?.description ?? ""}</span>
              <span class="ws-sp" />
              {s.view && s.view.going > 0 ? (
                <span class="pl-going">
                  <span class="ws-dot d-run" />
                  {plural(s.view.going, "run")} going
                </span>
              ) : null}
              {s.view && s.view.stats.runs > 0 ? (
                <button
                  type="button"
                  class="ws-chip"
                  id="pl-stats"
                  aria-pressed={showStats}
                  onClick={() => setShowStats(!showStats)}
                  title={`Over ${plural(s.view.stats.runs, "run")} of this version`}
                >
                  History on steps
                </button>
              ) : null}
            </div>
            {editing ? (
              <div class="pl-sub">
                <span class="ws-faint">
                  Choose a step to change it in its window; the engine checks the draft as you go.
                </span>
              </div>
            ) : (
              <Legend />
            )}
            {spec && layout ? (
              <div class="pl-gwrap">
                <Graph
                  spec={spec}
                  layout={layout}
                  stats={stats}
                  showStats={showStats && !editing}
                  selected={s.selected}
                  changes={changes}
                  bad={bad}
                  onSelect={select}
                />
              </div>
            ) : (
              <p class="ws-faint ws-pad">
                The engine cannot read the draft: see the problems in YAML.
              </p>
            )}
          </>
        ) : view === "yaml" ? (
          <YamlView project={project} name={name} s={s} />
        ) : view === "history" ? (
          <HistoryView project={project} name={name} s={s} />
        ) : (
          <ReviewView
            project={project}
            name={name}
            s={s}
            data={data}
            fresh={fresh}
            onBack={() => setView("steps")}
          />
        )}
      </div>
      {view === "review" ? null : (
        <Dock
          project={project}
          name={name}
          s={s}
          data={data}
          fresh={fresh}
          onDiscard={discard}
          onReview={() => setView("review")}
        />
      )}
    </div>
  );
}

/** The bottom of the screen: the draft's bar, and a message to the agent. */
function Dock(props: {
  project: string;
  name: string;
  s: PipelineSession;
  data: Data;
  fresh: boolean;
  onDiscard: () => void;
  onReview: () => void;
}) {
  const { s } = props;
  const editing = s.draft !== undefined;
  const problems = s.check && !s.check.ok ? s.check.issues.length : 0;
  const changedSteps = s.check?.changes?.length ?? 0;
  const changed = draftChanged(s);
  return (
    <div class="ws-composer tf-dock pl-dock">
      <div class="ws-comp">
        {editing ? (
          <div class={`tf-pin pl-draft${problems ? " bad" : ""}`} id="pl-draft">
            <div class="tf-pin-bar">
              {s.checking ? (
                <span class="tf-st running">…</span>
              ) : problems ? (
                <span class="tf-st failed">✕</span>
              ) : (
                <span class="tf-st passed">✓</span>
              )}
              <span class="tf-pin-name">
                {props.fresh ? "New pipeline " : "Your draft of "}
                <b>{props.name}</b>
                {props.fresh
                  ? ""
                  : ` · ${changed ? (changedSteps > 0 ? `${plural(changedSteps, "step")} changed` : "changed") : "no change yet"}`}
                {problems ? <span class="t-bad"> · {plural(problems, "problem")}</span> : null}
              </span>
              <span class="tf-pin-acts">
                <button type="button" class="ws-btn" id="pl-discard" onClick={props.onDiscard}>
                  Discard
                </button>
                <button
                  type="button"
                  class="ws-btn primary"
                  id="pl-review"
                  disabled={problems > 0 || s.checking || (!props.fresh && !changed)}
                  onClick={props.onReview}
                >
                  Review and save
                </button>
              </span>
            </div>
          </div>
        ) : null}
        {props.fresh ? null : (
          <AskAgent
            project={props.project}
            data={props.data}
            placeholder={`Ask the agent to change ${props.name}…`}
            hint="It writes a proposal: nothing changes until you accept it."
            prompt={(words) => askToChange(props.name, words)}
          />
        )}
      </div>
    </div>
  );
}

/** A message that starts a session of the agent in the project, with the words of the person. */
function AskAgent(props: {
  project: string;
  data: Data;
  placeholder: string;
  hint: string;
  prompt: (words: string) => string;
  id?: string;
}) {
  const api = useClient();
  const [text, setText] = useDraft(
    `pipeline-ask.${props.project}.${props.id ?? props.placeholder}`,
    "",
    (v) => v === "",
  );
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const words = text.trim();
    if (words === "" || busy) return;
    setBusy(true);
    try {
      const answer = await api.startWorker(
        { text: props.prompt(words), request_id: `pl-${Date.now()}` },
        props.project,
      );
      if ("worker" in answer) {
        props.data.refreshWorkers(props.project);
        props.data.notify("The agent is on it: its proposal will wait for you here.", true);
        setText("");
        location.hash = workerHash(props.project, answer.worker.wid);
      } else {
        props.data.notify(
          "The engine settings differ from the commit: start the session from the board to confirm them.",
          false,
        );
      }
    } catch (e) {
      props.data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="ws-cbox tf-cbox" id={props.id}>
      <textarea
        rows={1}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        value={text}
        {...PLAIN_TEXT}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div class="ws-cbar">
        <span class="ws-hint">{props.hint}</span>
        <button
          type="button"
          class="ws-send"
          aria-label="Send"
          disabled={busy || text.trim() === ""}
          onClick={() => void send()}
        >
          ↑
        </button>
      </div>
    </div>
  );
}

// ── YAML ─────────────────────────────────────────────────────────────────────

function YamlView(props: { project: string; name: string; s: PipelineSession }) {
  const api = useClient();
  const { project, name, s } = props;
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const [local, setLocal] = useState<string | undefined>(undefined);
  const editing = s.draft !== undefined;
  const text = editing ? (local ?? s.draft?.text ?? "") : (s.view?.yaml ?? "");
  useEffect(() => {
    // The form changed the draft: the text here follows it.
    if (
      local !== undefined &&
      s.draft?.text !== undefined &&
      !s.checking &&
      local !== s.draft.text
    ) {
      setLocal(undefined);
    }
  }, [s.draft?.text]);
  const lines = text.split("\n");
  const issueLines = new Set(
    (s.check?.issues ?? []).map((i) => i.line).filter((n): n is number => n !== undefined),
  );
  const goTo = (line: number) => {
    const el = area.current;
    if (!el) return;
    const at = lines.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    el.focus();
    el.setSelectionRange(at, at + (lines[line - 1]?.length ?? 0));
    el.scrollTop = Math.max(0, (line - 4) * 20);
  };
  if (!editing) {
    return (
      <div class="pl-yaml" id="pl-yaml">
        {lines.map((line, i) => (
          <div class="y-row" key={i}>
            <span class="y-n">{i + 1}</span>
            <span class="y-t">{line || " "}</span>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div class="pl-yedit">
      {s.check && !s.check.ok ? (
        <div class="pl-issues" id="pl-issues">
          {s.check.issues.map((issue, i) => (
            <div class="pl-issue" key={i}>
              <span class="tf-st failed">✕</span>
              <span>
                {issue.line !== undefined ? (
                  <button type="button" class="pl-linelink" onClick={() => goTo(issue.line ?? 1)}>
                    line {issue.line}
                  </button>
                ) : null}
                {issue.message}
              </span>
            </div>
          ))}
          <p class="ws-faint pl-pnote">
            Checked by the engine's own validator, the one a run starts with: what passes here
            starts.
          </p>
        </div>
      ) : null}
      <div class="pl-ybox">
        <div class="pl-ygutter" ref={gutter} aria-hidden="true">
          {lines.map((_, i) => (
            <div key={i} class={issueLines.has(i + 1) ? "bad" : undefined}>
              {i + 1}
            </div>
          ))}
        </div>
        <textarea
          ref={area}
          class="pl-ytext"
          id="pl-ytext"
          wrap="off"
          aria-label="The pipeline as YAML"
          value={text}
          {...PLAIN_TEXT}
          onScroll={(e) => {
            if (gutter.current)
              gutter.current.scrollTop = (e.target as HTMLTextAreaElement).scrollTop;
          }}
          onInput={(e) => {
            const value = (e.target as HTMLTextAreaElement).value;
            setLocal(value);
            updateSession(project, name, (old) => ({
              draft: { ...(old.draft ?? { text: value }), text: value },
              checking: true,
            }));
            clearTimeout(timer.current);
            timer.current = setTimeout(() => void changeDraft(api, project, name, value), 350);
          }}
        />
      </div>
    </div>
  );
}

// ── history ──────────────────────────────────────────────────────────────────

const BY: Record<string, string> = {
  person: "you",
  agent: "the agent, accepted by you",
  before: "as it was before",
};

function when(at: number): string {
  const d = new Date(at);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function HistoryView(props: { project: string; name: string; s: PipelineSession }) {
  const api = useClient();
  const { project, name, s } = props;
  const versions = [...(s.view?.versions ?? [])].reverse();
  const [open, setOpen] = useState<{ n: number; text: string } | undefined>();
  const [error, setError] = useState<string>();
  const show = (n: number) => {
    setError(undefined);
    api.pipelineVersion(name, n, project).then(
      (text) => setOpen({ n, text }),
      (e) => setError(messageOf(e)),
    );
  };
  if (versions.length === 0) {
    return (
      <div class="pl-col">
        <p class="ws-faint" id="pl-no-versions">
          No version is kept yet. The node keeps one each time you save this pipeline here or accept
          an agent's proposal of it
          {s.view?.place.store === "project" ? "; the repository's history has the commits" : ""}.
        </p>
      </div>
    );
  }
  const current = s.view?.yaml ?? "";
  // What restoring the version would change in the pipeline as it is now.
  const diff = open ? lineDiff(current, open.text) : [];
  const counts = diffCounts(diff);
  const same = counts.add === 0 && counts.del === 0;
  return (
    <div class="pl-col">
      <div class="pl-vers" id="pl-versions">
        {versions.map((v, i) => (
          <button
            key={v.n}
            type="button"
            class={`pl-ver${open?.n === v.n ? " cur" : ""}`}
            onClick={() => show(v.n)}
          >
            <span class={`ws-dot ${i === 0 ? "d-done" : "d-off"}`} />
            <span class="pl-vt">
              <b>
                {v.summary ??
                  (v.by === "before" ? "The text before kodel kept versions" : `Version ${v.n}`)}
              </b>
              <span class="ws-faint">
                v{v.n} · {BY[v.by] ?? v.by} · {when(v.at)}
                {i === 0 ? " · now" : ""}
              </span>
            </span>
          </button>
        ))}
      </div>
      {error ? <p class="ws-bad">{error}</p> : null}
      {open ? (
        <section class="pl-vopen">
          <div class="pl-vhead">
            <b>v{open.n}</b>
            <span class="ws-faint">
              {same
                ? " · the pipeline as it is now"
                : ` · restoring it changes +${counts.add} −${counts.del}`}
            </span>
            <span class="ws-sp" />
            {s.view?.redacted || same ? null : (
              <button
                type="button"
                class="ws-btn"
                id="pl-restore"
                onClick={() => {
                  if (!s.view) return;
                  startDraft(project, name, { ...draftOf(s.view), text: open.text });
                  void changeDraft(api, project, name, open.text);
                }}
              >
                Restore as a draft
              </button>
            )}
          </div>
          {same ? null : <DiffBox lines={diff} />}
        </section>
      ) : null}
    </div>
  );
}

function DiffBox(props: { lines: ReturnType<typeof lineDiff> }) {
  const parts = hunks(props.lines);
  if (!props.lines.some((l) => l.kind !== "same")) return <p class="ws-faint">The same text.</p>;
  return (
    <div class="pl-diffbox diff">
      {parts.map((p, i) =>
        "fold" in p ? (
          <div class="d-hunk" key={i}>
            ⋯ {plural(p.fold, "line")} the same
          </div>
        ) : (
          <div
            key={i}
            class={`d-row ${p.kind === "add" ? "d-add" : p.kind === "del" ? "d-del" : ""}`}
          >
            <span class="d-num">{p.n}</span>
            <span class="d-sign">{p.kind === "add" ? "+" : p.kind === "del" ? "−" : ""}</span>
            <span class="d-code">{p.text}</span>
          </div>
        ),
      )}
    </div>
  );
}

const CHANGE_WORDS: Record<string, string> = {
  added: "new",
  removed: "removed",
  work: "work",
  checks: "checks",
  routing: "ways on",
};

function ChangesList(props: { changes: { slug: string; changes: string[] }[]; total: number }) {
  const same = unchangedSteps(props.changes, props.total);
  return (
    <div class="pl-changes" id="pl-changes">
      {props.changes.map((c) => (
        <div class="pl-chg" key={c.slug}>
          <span class="pl-cslug">{c.slug}</span>
          {c.changes.map((k) => (
            <span
              key={k}
              class={`pl-diff ${k === "added" ? "new" : k === "removed" ? "gone" : "changed"}`}
            >
              {CHANGE_WORDS[k] ?? k}
            </span>
          ))}
        </div>
      ))}
      {same > 0 ? (
        <div class="pl-chg none">
          <span class="ws-faint">
            {plural(same, "other step")} and their ways stay as they are.
          </span>
        </div>
      ) : null}
    </div>
  );
}

// ── review and save ──────────────────────────────────────────────────────────

function ReviewView(props: {
  project: string;
  name: string;
  s: PipelineSession;
  data: Data;
  fresh: boolean;
  onBack: () => void;
}) {
  const api = useClient();
  const { project, name, s, data } = props;
  const [summary, setSummary] = useDraft(
    `pipeline-summary.${project}.${name}`,
    "",
    (v) => v === "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const text = s.draft?.text ?? "";
  const diff = lineDiff(s.draft?.baseText ?? "", text);
  const counts = diffCounts(diff);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.savePipeline(
        {
          yaml: text,
          ...(s.draft?.base === undefined ? {} : { base_hash: s.draft.base }),
          ...(summary.trim() === "" ? {} : { summary: summary.trim() }),
        },
        project,
      );
      if (!saved.ok) {
        setError(saved.message);
        return;
      }
      dropDraft(project, name);
      setSummary("");
      data.notify(`${saved.name} is saved.`, true);
      await loadPipeline(api, project, saved.name);
      if (saved.name !== name) location.hash = pipelineHash(project, saved.name);
      else props.onBack();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const going = s.view?.going ?? 0;
  return (
    <div class="pl-col" id="pl-review-view">
      <h2 class="pl-h">{props.fresh ? "The new pipeline" : "What changes"}</h2>
      {props.fresh ? (
        <p class="ws-faint">
          {plural(s.spec?.nodes.length ?? 0, "step")}, kept{" "}
          {s.view?.place.store === "project" ? "in the project" : "on this machine"} once you save
          it.
        </p>
      ) : (
        <ChangesList changes={s.check?.changes ?? []} total={s.spec?.nodes.length ?? 0} />
      )}
      {going > 0 ? (
        <div class="pl-runsnote">
          <span class="ws-dot d-run" />
          <span>
            {plural(going, "run")} going on <b>{name}</b> keep the version they started with. New
            runs take this one.
          </span>
        </div>
      ) : null}
      <h2 class="pl-h">
        YAML{" "}
        <span class="ws-faint">
          +{counts.add} −{counts.del}
        </span>
      </h2>
      <DiffBox lines={diff} />
      <div class="pl-savebar">
        <input
          class="ws-ap-input pl-summary"
          id="pl-summary"
          placeholder="What changed, in a few words (kept with the version)"
          aria-label="What changed"
          maxLength={300}
          value={summary}
          {...PLAIN_TEXT}
          onInput={(e) => setSummary((e.target as HTMLInputElement).value)}
        />
        <button type="button" class="ws-btn" onClick={props.onBack}>
          Back to the draft
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="pl-save"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {error ? (
        <p class="ws-bad" id="pl-save-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// ── a proposal ───────────────────────────────────────────────────────────────

export function ProposalScreen(props: { project: string; name: string; data: Data }) {
  const api = useClient();
  const { project, name, data } = props;
  const [p, setP] = useState<PipelineProposalView | string | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.pipelineProposal(name, project).then(
      (v) => live && setP(v),
      (e) => live && setP(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [project, name]);
  if (p === undefined) return <p class="ws-faint ws-pad">Reading the proposal…</p>;
  if (typeof p === "string") {
    return (
      <div class="ws-view pl-place">
        <header class="ws-head" data-tauri-drag-region>
          <h1>Proposal for {name}</h1>
        </header>
        <div class="pl-col">
          <p class="ws-bad">{p}</p>
          <a class="ws-btn" href="#/pipelines">
            Back to the pipelines
          </a>
        </div>
      </div>
    );
  }
  const accept = async () => {
    // Part of the text is hidden: what would be accepted is not what the person read.
    if (p.redacted) return;
    setBusy(true);
    try {
      await api.acceptProposal(name, p.hash, project);
      data.notify(`${name} is accepted.`, true);
      location.hash = pipelineHash(project, name);
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    setBusy(true);
    try {
      await api.discardProposal(name, project);
      data.notify("The proposal is dropped.", true);
      location.hash = "#/pipelines";
    } catch (e) {
      data.notify(messageOf(e), false);
    } finally {
      setBusy(false);
    }
  };
  const editFirst = () => {
    if (p.kind === "new") {
      startDraft(project, name, { text: p.yaml });
    } else {
      startDraft(project, name, {
        text: p.yaml,
        ...(p.base_yaml === undefined ? {} : { baseText: p.base_yaml }),
      });
      // The base is the pipeline as the node has it now: read before the draft is saved over it.
      void api.pipeline(name, project).then((v) => {
        updateSession(project, name, (old) => ({
          view: v,
          ...(old.draft ? { draft: { ...old.draft, base: v.hash, baseText: v.yaml } } : {}),
        }));
      });
    }
    location.hash = pipelineHash(project, name);
  };
  const diff = lineDiff(p.base_yaml ?? "", p.yaml);
  const counts = diffCounts(diff);
  const fresh = p.commands.filter((c) => c.is_new);
  return (
    <div class="ws-view pl-place" id="ws-proposal" data-proposal={name}>
      <header class="ws-head" data-tauri-drag-region>
        <h1>
          {p.kind === "new" ? "New pipeline" : "Proposal for"} {name}
        </h1>
        <span class="ws-faint">by the agent · {when(p.at)}</span>
      </header>
      <div class="pl-scroll">
        <div class="pl-col">
          <div class="pl-agent">
            <span class="pl-who">Agent</span>
            {p.summary}
          </div>
          {p.refused ? (
            <p class="ws-bad" id="pl-refused">
              {p.refused}
            </p>
          ) : null}
          {p.redacted ? (
            <p class="ws-bad" id="pl-redacted">
              {REDACTED_ACCEPT}: <code>kodel pipeline proposals apply {name}</code>
            </p>
          ) : null}
          <h2 class="pl-h">What changes</h2>
          {p.kind === "new" ? (
            <p class="ws-faint">
              A new pipeline: {plural(p.spec?.nodes.length ?? 0, "step")},{" "}
              {plural(p.spec?.nodes.filter((n) => n.kind === "human").length ?? 0, "gate")}.
            </p>
          ) : (
            <ChangesList changes={p.changes ?? []} total={p.spec?.nodes.length ?? 0} />
          )}
          {fresh.length > 0 ? (
            <>
              <h2 class="pl-h">Commands it would run that are new</h2>
              <div class="pl-cmds">
                {fresh.map((c) => (
                  <div key={`${c.where}:${c.command}`} class="pl-cmd">
                    <span class="ws-faint">{c.where}</span>
                    <code>{c.command}</code>
                  </div>
                ))}
              </div>
            </>
          ) : null}
          <h2 class="pl-h">
            YAML{" "}
            <span class="ws-faint">
              +{counts.add} −{counts.del}
            </span>
          </h2>
          <DiffBox lines={diff} />
        </div>
      </div>
      <div class="ws-composer tf-dock pl-dock">
        <div class="ws-comp">
          <div class="tf-pin gate" id="pl-proposal-pin">
            <div class="tf-pin-bar">
              <span class="tf-st waiting">!</span>
              <span class="tf-pin-name">
                Waiting for you:{" "}
                <b>{p.kind === "new" ? `the new pipeline ${name}` : `the change of ${name}`}</b>
              </span>
              <span class="tf-pin-acts">
                <button
                  type="button"
                  class="ws-btn"
                  id="pl-discard-proposal"
                  disabled={busy}
                  onClick={() => void discard()}
                >
                  Discard
                </button>
                {p.redacted ? null : (
                  <button
                    type="button"
                    class="ws-btn"
                    id="pl-edit-proposal"
                    disabled={busy}
                    onClick={editFirst}
                  >
                    Edit first
                  </button>
                )}
                <button
                  type="button"
                  class="ws-btn primary"
                  id="pl-accept"
                  disabled={busy || p.refused !== undefined || p.redacted === true}
                  title={p.redacted ? REDACTED_ACCEPT : undefined}
                  onClick={() => void accept()}
                >
                  Accept
                </button>
              </span>
            </div>
          </div>
          <AskAgent
            project={project}
            data={data}
            placeholder="Ask the agent for another version…"
            hint="Its new proposal replaces this one."
            prompt={(words) =>
              askToChange(name, `${words} (this replaces the proposal that waits)`)
            }
          />
        </div>
      </div>
    </div>
  );
}

/** Why a proposal with a part hidden by the redaction is not accepted in the window. */
const REDACTED_ACCEPT =
  "Part of this text looks like a secret and is hidden here, so it is accepted at a terminal in the project's folder, where it is shown whole";

// ── a new pipeline ───────────────────────────────────────────────────────────

export function NewPipelineScreen(props: { project?: string; data: Data; filter: ProjectFilter }) {
  const api = useClient();
  const { data } = props;
  const projects = projectsOf(data, props.filter);
  const [project, setProject] = useState(props.project ?? data.project ?? projects[0] ?? "");
  const [list, setList] = useState<PipelineListView | undefined>();
  const [name, setName] = useState("");
  useEffect(() => {
    if (project === "") return;
    let live = true;
    setList(undefined);
    api.pipelines(project).then(
      (v) => live && setList(v),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [project]);
  const taken = new Set(list?.pipelines.map((p) => p.name) ?? []);
  // A new pipeline not saved yet is a draft of the page under its name: a template never starts over it.
  const drafted = (n: string) => sessionOf(project, n).draft !== undefined;
  const problem =
    name === ""
      ? undefined
      : !PIPELINE_NAME.test(name)
        ? "Lowercase letters, digits and dashes: it is also the file's name."
        : taken.has(name)
          ? `There is a pipeline named ${name} already.`
          : drafted(name)
            ? `There is a draft named ${name} not saved yet: open it, or pick another name.`
            : undefined;
  const draftOpen = problem !== undefined && PIPELINE_NAME.test(name) && !taken.has(name);
  const begin = (yaml: string, suggested: string) => {
    const chosen = name !== "" && problem === undefined ? name : suggested;
    let final = chosen;
    for (let n = 2; taken.has(final) || drafted(final); n++) final = `${chosen}-${n}`;
    const text = renamed(yaml, final);
    startDraft(project, final, { text });
    void changeDraft(api, project, final, text);
    location.hash = `${pipelineHash(project, final)}`;
  };
  const empty = list !== undefined && list.pipelines.length === 0;
  return (
    <div class="ws-view pl-place" id="ws-pipeline-new">
      <header class="ws-head" data-tauri-drag-region>
        <h1>New pipeline</h1>
        {projects.length > 1 ? (
          <select
            class="pl-select"
            aria-label="Project"
            value={project}
            onChange={(e) => setProject((e.target as HTMLSelectElement).value)}
          >
            {projects.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        ) : (
          <span class="ws-faint">{project}</span>
        )}
      </header>
      <div class="pl-scroll">
        <div class="pl-col narrow">
          {empty ? (
            <div class="pl-empty">
              <div class="pl-eicon">
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <rect x="8" y="3" width="8" height="5" rx="1.5" />
                  <rect x="3" y="16" width="8" height="5" rx="1.5" />
                  <rect x="13" y="16" width="8" height="5" rx="1.5" />
                  <path d="M12 8v4M7 16v-2h10v2" />
                </svg>
              </div>
              <h2>{project} has no pipeline yet</h2>
              <p class="ws-faint">
                A pipeline is the way a task goes in this project: the steps the agent does, the
                checks the engine runs on its work, and where you decide. A run cannot start without
                one.
              </p>
            </div>
          ) : null}
          <div class="pl-design">
            <div class="pl-dtitle">
              <b>Design it with the agent</b>
              <span class="ws-faint"> · /kodel-design</span>
            </div>
            <p class="ws-faint">
              The agent reads the project (its language, its tests, its CI) and proposes a pipeline.
              It waits for you in Pipelines, as a diagram and a diff, until you accept it.
            </p>
            <AskAgent
              id="pl-design"
              project={project}
              data={data}
              placeholder="Anything it should know: “a Python service; the e2e tests are slow; I want to look at every plan”…"
              hint={`Starts a session of the agent in ${project}.`}
              prompt={askToDesign}
            />
          </div>
          <div class="pl-namerow">
            <span class="ws-faint">Name</span>
            <input
              class="ws-ap-input"
              id="pl-new-name"
              placeholder="taken from the template"
              aria-label="Name of the new pipeline"
              value={name}
              {...PLAIN_TEXT}
              onInput={(e) => setName((e.target as HTMLInputElement).value.trim().toLowerCase())}
            />
            {problem ? <span class="ws-bad pl-nameerr">{problem}</span> : null}
            {draftOpen ? (
              <a class="ws-btn pl-hbtn" id="pl-new-draft" href={pipelineHash(project, name)}>
                Open the draft
              </a>
            ) : null}
          </div>
          <h2 class="pl-h">Or start from a template</h2>
          <div class="pl-tpls">
            {TEMPLATES.map((t) => (
              <button
                key={t.name}
                type="button"
                class="pl-tpl"
                data-template={t.name}
                disabled={problem !== undefined}
                onClick={() => begin(t.yaml, t.name)}
              >
                <span class="pl-tname">{t.title}</span>
                <span class="pl-tdesc ws-faint">{t.text}</span>
              </button>
            ))}
          </div>
          {(list?.pipelines ?? []).length > 0 ? (
            <>
              <h2 class="pl-h">Or copy one of {project}</h2>
              <div class="pl-tpls">
                {(list?.pipelines ?? []).map((p) => (
                  <CopyCard
                    key={p.name}
                    project={project}
                    summary={p}
                    disabled={problem !== undefined}
                    onCopy={(yaml) => begin(yaml, `${p.name}-copy`)}
                  />
                ))}
              </div>
            </>
          ) : null}
          <button
            type="button"
            class="pl-add wide"
            id="pl-empty"
            disabled={problem !== undefined}
            onClick={() => begin(emptyPipeline(name || "pipeline"), name || "pipeline")}
          >
            Empty pipeline <span class="ws-faint">· write it yourself, in the form or as YAML</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function CopyCard(props: {
  project: string;
  summary: PipelineSummaryView;
  disabled: boolean;
  onCopy: (yaml: string) => void;
}) {
  const api = useClient();
  const p = props.summary;
  return (
    <button
      type="button"
      class="pl-tpl"
      data-copy={p.name}
      disabled={props.disabled}
      onClick={() => void api.pipeline(p.name, props.project).then((v) => props.onCopy(v.yaml))}
    >
      <span class="pl-tname">{p.name}</span>
      <span class="pl-tdesc ws-faint">A copy of this project's {p.name}.</span>
      <span class="pl-tbot">
        <Strip strip={p.strip} />
      </span>
      <span class="ws-faint pl-cfacts">{facts(p)}</span>
    </button>
  );
}

// ── the window of a step ─────────────────────────────────────────────────────

export function StepWindow(props: { project: string; pipeline: string; slug: string }) {
  const api = useClient();
  const { project, pipeline, slug } = props;
  const s = usePipelineSession(project, pipeline);
  const editing = s.draft !== undefined;
  const spec = (editing ? s.spec : s.view?.spec) ?? s.view?.spec;
  const index = spec?.nodes.findIndex((n) => n.slug === slug) ?? -1;
  const node = index >= 0 ? spec?.nodes[index] : undefined;
  if (!spec || !node) {
    return (
      <p class="ws-faint">
        {spec
          ? "This step is not in the pipeline any more."
          : "Open the pipeline to see its steps."}
      </p>
    );
  }
  // A step is edited by its place in the steps the engine last read. While the text does not read, those are of an
  // older text, and a place in them may be another step's in the text: the form waits for the YAML to be fixed.
  const unread = editing && s.check?.ok === false;
  const edit = (edits: PipelineEdit[]) => {
    if (unread) return;
    const text = s.draft?.text ?? s.view?.yaml;
    if (text === undefined) return;
    if (!editing && s.view) startDraft(project, pipeline, draftOf(s.view));
    void changeDraft(api, project, pipeline, text, edits);
  };
  const set = (path: (string | number)[], value: unknown) =>
    edit([
      { op: "set", path: ["nodes", index, ...path], ...(value === undefined ? {} : { value }) },
    ]);
  return (
    <div class="pl-step" data-step={slug}>
      {unread ? (
        <p class="ws-faint pl-small" id="pl-step-unread">
          {s.check?.issues[0]?.message === REDACTED_EDIT
            ? `${REDACTED_EDIT}.`
            : "The YAML does not read: fix it there first."}{" "}
          This is the step as it last read.
        </p>
      ) : null}
      <StepBody
        spec={spec}
        node={node}
        index={index}
        s={s}
        editing={editing && !s.view?.redacted && !unread}
        set={set}
        edit={edit}
        project={project}
        pipeline={pipeline}
      />
    </div>
  );
}

function StepBody(props: {
  spec: PipelineSpecView;
  node: PipelineNodeSpec;
  index: number;
  s: PipelineSession;
  editing: boolean;
  set: (path: (string | number)[], value: unknown) => void;
  edit: (edits: PipelineEdit[]) => void;
  project: string;
  pipeline: string;
}) {
  const { spec, node, s, editing, set, edit } = props;
  const work = workOf(node);
  const ways = spec.edges.map((e, i) => ({ ...e, i })).filter((e) => e.from === node.slug);
  const stats = s.view?.stats.nodes.find((n) => n.node === node.slug);
  const rate = failRate(stats);
  const model = typeof node.params.model === "string" ? node.params.model : undefined;
  const engine = typeof node.params.engine === "string" ? node.params.engine : undefined;
  const fresh = node.params.fresh_context === true;
  const others = spec.nodes.map((n) => n.slug).filter((x) => x !== node.slug);
  const issues = (s.check?.issues ?? []).filter(
    (i) =>
      (i.path[0] === "nodes" && i.path[1] === props.index) || i.message.includes(`"${node.slug}"`),
  );
  return (
    <>
      <div class="pl-shead">
        <span class={`pl-holder big${node.kind === "human" ? " you" : ""}`}>
          {holderOf(node.kind)}
        </span>
        {fresh ? <span class="pl-tag">fresh context</span> : null}
        {node.join ? <span class="pl-tag">join: all</span> : null}
        <span class="ws-sp" />
        {node.kind === "agent" ? (
          <span class="ws-faint">
            {engine ? `runs as ${engine}` : "the run's agent"}
            {model ? ` · ${model}` : " · its choice of model"}
          </span>
        ) : null}
      </div>
      {issues.length > 0 ? (
        <div class="pl-err" id="pl-step-issues">
          {issues.map((i, k) => (
            <p key={k}>{i.message}</p>
          ))}
        </div>
      ) : null}
      {work ? (
        <section class="tf-sec">
          <h3>
            {work.field === "prompt"
              ? node.kind === "human"
                ? "The question"
                : "Prompt"
              : work.field === "command"
                ? "Command"
                : "Instructions"}
          </h3>
          {editing ? (
            <Field
              key={`${node.slug}:${work.field}`}
              id="pl-step-work"
              value={work.text}
              mono={work.field === "command"}
              onCommit={(v) => set([work.field], v)}
            />
          ) : (
            <div class={`pl-prompt${work.field === "command" ? " mono" : ""}`}>{work.text}</div>
          )}
        </section>
      ) : null}
      {node.kind === "human" &&
      typeof node.params.instructions === "string" &&
      work?.field !== "instructions" ? (
        <section class="tf-sec">
          <h3>Instructions to the agent</h3>
          {editing ? (
            <Field
              key={`${node.slug}:instructions`}
              value={node.params.instructions}
              onCommit={(v) => set(["instructions"], v)}
            />
          ) : (
            <div class="pl-prompt">{node.params.instructions}</div>
          )}
        </section>
      ) : null}
      {editing && node.kind === "agent" ? (
        <section class="tf-sec pl-form">
          <div class="pl-row">
            <div class="pl-rname">Context</div>
            <div class="pl-rval">
              <fieldset class="ws-seg" aria-label="Context of the step">
                <button
                  type="button"
                  aria-pressed={!fresh}
                  onClick={() => set(["fresh_context"], undefined)}
                >
                  Continues the run
                </button>
                <button
                  type="button"
                  aria-pressed={fresh}
                  id="pl-fresh"
                  onClick={() => set(["fresh_context"], true)}
                >
                  Fresh
                </button>
              </fieldset>
            </div>
          </div>
          <div class="pl-row">
            <div class="pl-rname">Model</div>
            <div class="pl-rval">
              <Field
                key={`${node.slug}:model`}
                id="pl-step-model"
                line
                value={model ?? ""}
                placeholder="the agent's choice"
                list="pl-models"
                onCommit={(v) => set(["model"], v.trim() === "" ? undefined : v.trim())}
              />
              <datalist id="pl-models">
                {["fable", "opus", "sonnet", "haiku"].map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
          </div>
        </section>
      ) : null}
      {node.checks.length > 0 || editing ? (
        <section class="tf-sec">
          <h3>Done when</h3>
          {node.checks.length === 0 ? (
            <p class="ws-faint pl-small">
              {node.kind === "human"
                ? "You decide."
                : node.kind === "command"
                  ? "The command ends with 0."
                  : "The agent hands it in: no check."}
            </p>
          ) : null}
          {node.checks.map((c, ci) => {
            const fws = failWhenAll(c);
            return (
              <div class="pl-check" key={ci}>
                <span class="pl-ck">{c.kind}</span>
                <span class="pl-cwords">
                  {c.kind === "command" && editing ? (
                    <Field
                      key={`${node.slug}:check:${ci}`}
                      value={String(c.params.command ?? "")}
                      mono
                      onCommit={(v) => set(["checks", ci, "command"], v)}
                    />
                  ) : (
                    <span class={c.kind === "command" ? "mono" : undefined}>{checkWords(c)}</span>
                  )}
                  {fws.length > 0 ? (
                    <span class="pl-fails">
                      {fws.map((fw, fi) => (
                        <Fragment key={fw.column}>
                          <span class="ws-faint">
                            {fi === 0 ? "fails on " : " or "}
                            {fws.length > 1 ? `${fw.column} ` : ""}
                          </span>
                          {(fw.values.length > 0 ? fw.values : fw.failing).map((v) => {
                            const on = fw.failing.includes(v);
                            return editing ? (
                              <button
                                key={v}
                                type="button"
                                class={`pl-pill${on ? " on" : ""}`}
                                aria-pressed={on}
                                onClick={() => {
                                  const next = on
                                    ? fw.failing.filter((x) => x !== v)
                                    : [...fw.failing, v];
                                  set(
                                    ["checks", ci, "fail_when", fw.column],
                                    next.length > 0 ? next : undefined,
                                  );
                                }}
                              >
                                {v}
                              </button>
                            ) : on ? (
                              <span key={v} class="pl-pill on">
                                {v}
                              </span>
                            ) : null;
                          })}
                        </Fragment>
                      ))}
                      {c.on_fail !== "failed" ? <span class="ws-faint"> → {c.on_fail}</span> : null}
                    </span>
                  ) : c.on_fail !== "failed" ? (
                    <span class="ws-faint"> → {c.on_fail}</span>
                  ) : null}
                </span>
              </div>
            );
          })}
          {editing ? <p class="ws-faint pl-small">Other changes of the checks: in YAML.</p> : null}
        </section>
      ) : null}
      <section class="tf-sec">
        <h3>Then</h3>
        {ways.length === 0 ? <p class="ws-faint pl-small">The run ends here.</p> : null}
        {ways.map((w) => {
          const good = node.emits.success.includes(w.when);
          const known = good || node.emits.failure.includes(w.when);
          return (
            <div class={`pl-route${known ? "" : " bad"}`} key={w.i}>
              <span class={`pl-when ${good ? "ok" : "bad"}`}>{w.when}</span>
              <span class="pl-arrow">→</span>
              {editing ? (
                <select
                  class="pl-select sm"
                  aria-label={`Where ${w.when} leads`}
                  value={w.to}
                  onChange={(e) =>
                    edit([
                      {
                        op: "set",
                        path: ["edges", w.i, "to"],
                        value: (e.target as HTMLSelectElement).value,
                      },
                    ])
                  }
                >
                  {others.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              ) : (
                <b>{w.to}</b>
              )}
            </div>
          );
        })}
      </section>
      <section class="tf-sec">
        <h3>Limits</h3>
        <div class="tf-kv">
          <span>Attempt</span>
          <span>{node.timeout !== undefined ? shortDuration(node.timeout) : "the default"}</span>
          <span>Failures in a row</span>
          <span>{node.max_consecutive_failures}, then the run pauses</span>
          <span>All attempts</span>
          <span>{node.max_attempts}</span>
        </div>
      </section>
      {stats && stats.attempts > 0 ? (
        <section class="tf-sec">
          <h3>
            History <span class="ws-faint pl-h3n">on this version</span>
          </h3>
          <div class="pl-bars">
            <div>
              <span>Fails</span>
              <i style={{ "--w": `${rate ?? 0}%`, "--c": "var(--ws-fail)" }} />
              <b>
                {stats.failed} of {stats.attempts}
              </b>
            </div>
            <div>
              <span>Median time</span>
              <i
                style={{
                  "--w": `${Math.min(100, (stats.median_s / Math.max(1, ...(s.view?.stats.nodes ?? []).map((n) => n.median_s))) * 100)}%`,
                  "--c": "var(--ws-run)",
                }}
              />
              <b>{shortDuration(stats.median_s) || "—"}</b>
            </div>
          </div>
          {stats.top_failure ? (
            <p class="pl-insight">
              Most often: <span class="ws-faint">{stats.top_failure}</span>
            </p>
          ) : null}
        </section>
      ) : null}
      {editing ? (
        <section class="tf-sec pl-stepacts">
          <AddStep
            slug={node.slug}
            taken={new Set(spec.nodes.map((n) => n.slug))}
            onAdd={(slug, kind) => edit([{ op: "add_step", after: node.slug, slug, kind }])}
          />
          <button
            type="button"
            class="ws-btn danger"
            id="pl-remove-step"
            disabled={spec.nodes.length < 2}
            onClick={() => edit([{ op: "remove_step", slug: node.slug }])}
          >
            Remove the step
          </button>
        </section>
      ) : null}
    </>
  );
}

function AddStep(props: {
  slug: string;
  taken: Set<string>;
  onAdd: (slug: string, kind: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState("");
  const [kind, setKind] = useState("agent");
  if (!open) {
    return (
      <button type="button" class="ws-btn" id="pl-add-step" onClick={() => setOpen(true)}>
        + Step after {props.slug}
      </button>
    );
  }
  const problem =
    slug === ""
      ? ""
      : !PIPELINE_NAME.test(slug)
        ? "lowercase letters, digits, dashes"
        : props.taken.has(slug)
          ? "taken"
          : "";
  return (
    <div class="pl-addstep">
      <input
        class="ws-ap-input"
        id="pl-new-step"
        placeholder="slug"
        aria-label="Slug of the new step"
        value={slug}
        {...PLAIN_TEXT}
        onInput={(e) => setSlug((e.target as HTMLInputElement).value.trim().toLowerCase())}
      />
      <select
        class="pl-select"
        aria-label="Kind of the new step"
        value={kind}
        onChange={(e) => setKind((e.target as HTMLSelectElement).value)}
      >
        <option value="agent">agent</option>
        <option value="command">command</option>
        <option value="human">you decide</option>
      </select>
      <button
        type="button"
        class="ws-btn primary"
        disabled={slug === "" || problem !== ""}
        onClick={() => {
          props.onAdd(slug, kind);
          setOpen(false);
          setSlug("");
        }}
      >
        Add
      </button>
      {problem ? <span class="ws-bad pl-small">{problem}</span> : null}
    </div>
  );
}

/** A text the person edits, sent as an edit when they leave it (or press ⌘↩). */
function Field(props: {
  value: string;
  onCommit: (value: string) => void;
  mono?: boolean;
  line?: boolean;
  id?: string;
  placeholder?: string;
  list?: string;
}) {
  const [text, setText] = useState(props.value);
  useEffect(() => setText(props.value), [props.value]);
  const commit = () => {
    if (text !== props.value) props.onCommit(text);
  };
  if (props.line) {
    return (
      <input
        class="ws-ap-input pl-line"
        id={props.id}
        value={text}
        placeholder={props.placeholder}
        list={props.list}
        {...PLAIN_TEXT}
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    );
  }
  return (
    <textarea
      class={`pl-ta${props.mono ? " mono" : ""}`}
      id={props.id}
      rows={Math.min(12, Math.max(3, text.split("\n").length + 1))}
      value={text}
      {...PLAIN_TEXT}
      onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) commit();
      }}
    />
  );
}
