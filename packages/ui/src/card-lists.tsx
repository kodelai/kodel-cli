/** @jsxImportSource preact */
/**
 * The list cards (`ui://kodel/inbox`, `ui://kodel/tasks`): the rows the snapshot keeps, oldest first and grouped by
 * project, the first five drawn and the rest opened in place, page by page, or on the full screen. A row opens in
 * place into its full card, one at a time; hover and keyboard focus show its actions in place of its age. The card
 * follows the node and marks a row whose thing was decided or is gone, dimmed, with what happened; no row is ever
 * taken away, and the header says what it counted when shown and what stands now.
 */
import { ApiError, type TaskRow } from "@kodel-ai/node-client";
import {
  CARD_LIMITS,
  type CardSnapshot,
  type InboxCardRow,
  type TaskCardRow,
} from "@kodel-ai/pipeline-core/cards";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { cannotDecideOf, GateBody, useProjectMe } from "./card-gate";
import { RunBody, TaskBody } from "./card-items";
import type { CardProps } from "./cards";
import {
  type DecidedHere,
  type GateLive,
  gateLiveOf,
  gateSnapshotOfRow,
  inboxKindOf,
  inboxOpensAs,
  inboxRowMark,
  inboxSubOf,
  type ListMore,
  type ListRow,
  type ListView,
  type LiveInboxEntry,
  type LiveTask,
  listCountText,
  listMoreOf,
  listViewOf,
  queryChipsOf,
  type RowMark,
  stillWaits,
  taskRowMark,
  taskRunStateOf,
  waitedText,
} from "./cards-model";
import { useClient } from "./context";
import type { GateDecision } from "./gate-comments";
import type { NodeData } from "./node-data";
import { taskHash, workHash } from "./workspace-model";

/** The full screen of what waits and of the tasks: the board of the workspace's home, which marks what waits. */
const HOME_HASH = "#/";

/** A row opened in place, and the decision its own button asked for. */
type Opened = { key: string; start?: GateDecision } | undefined;

/** The frame of a list: its header, its groups, its foot. */
function ListShell<R>(props: {
  cls: string;
  uri: string;
  title: string;
  chips?: ComponentChildren;
  count: { text: string; changed: boolean };
  screen: string;
  view: ListView<R>;
  more: ListMore;
  onMore: () => void;
  problems?: { project: string; reason: string }[];
  empty: string;
  row: (r: ListRow<R>) => ComponentChildren;
}) {
  const { view, more } = props;
  return (
    <section class={`uc uc-list ${props.cls}`} data-ui={props.uri}>
      <div class="uc-head">
        <span class="uc-title">{props.title}</span>
        {props.chips}
        <span class={`uc-count${props.count.changed ? " changed" : ""}`}>{props.count.text}</span>
        <a
          class="uc-link"
          href={HOME_HASH}
          title={props.count.changed ? "What stands now" : undefined}
        >
          {props.count.changed ? "Show current" : props.screen} ↗
        </a>
      </div>
      {view.visible === 0 ? <div class="uc-empty">{props.empty}</div> : null}
      {view.groups.map((g) => (
        <div class="uc-group" key={g.project} data-project={g.project}>
          <div class="uc-ghead">
            <b>{g.project}</b>
            <span class="uc-count">{g.count}</span>
          </div>
          {g.rows.map((r) => props.row(r))}
        </div>
      ))}
      {more.kind === "none" ? null : (
        <div class="uc-foot">
          <span>and {more.left} more</span>
          {more.kind === "more" ? (
            <button type="button" class="ws-btn uc-more" onClick={props.onMore}>
              {more.all ? `Show all ${more.left + view.visible}` : `Show ${more.next} more`}
            </button>
          ) : (
            <a class="ws-btn uc-more" href={HOME_HASH}>
              {props.screen}
            </a>
          )}
        </div>
      )}
      {props.problems && props.problems.length > 0 ? (
        <div class="uc-problems">
          {props.problems.map((p) => (
            <div key={p.project}>
              {p.project} could not be read{p.reason === "" ? "" : `: ${p.reason}`}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/** The paging of a list: the first five, then 20 at a time. */
function usePaging(): { shown: number; first: boolean; more: (next: number) => void } {
  const [shown, setShown] = useState<number>(CARD_LIMITS.firstRows);
  return {
    shown,
    first: shown === CARD_LIMITS.firstRows,
    more: (next) => setShown((s) => s + next),
  };
}

/** A row's keys: Enter and Space open or close it, as a click does. */
const rowKeys = (toggle: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    toggle();
  }
};

const ageOf = (now: number, at: string | undefined): string | undefined => {
  const t = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(t) ? waitedText(now - t) : undefined;
};

/** The end of a row: its age, or what became of it; the actions show in place of the age on hover and focus. */
function RowEnd(props: {
  lead?: ComponentChildren;
  mark: RowMark;
  age: string | undefined;
  acts: ComponentChildren;
}) {
  const { mark } = props;
  return (
    <span class="uc-end">
      {props.lead}
      {mark.live ? (
        props.age === undefined ? null : (
          <span class="uc-age">{props.age}</span>
        )
      ) : (
        <span class={`uc-was ${mark.tone}`}>{mark.text}</span>
      )}
      <span class="uc-acts-hover">{props.acts}</span>
    </span>
  );
}

const stop = (e: Event) => e.stopPropagation();

// ── the inbox ───────────────────────────────────────────────────────────────

/**
 * The node's inbox now: read once when the card is drawn (a reload marks its rows at once), then the page's own,
 * which the node's stream keeps current.
 */
function useLiveInbox(data: NodeData): LiveInboxEntry[] | undefined {
  const api = useClient();
  const [live, setLive] = useState<LiveInboxEntry[] | undefined>();
  const first = useRef(data.inbox);
  useEffect(() => {
    let on = true;
    api
      .inbox()
      .then((entries) => on && setLive(entries))
      .catch(() => undefined);
    return () => {
      on = false;
    };
  }, []);
  useEffect(() => {
    if (data.inbox !== first.current) setLive(data.inbox);
  }, [data.inbox]);
  return live;
}

/** What the runs say of the gates a list drew that no longer wait: who decided them, or that the run is gone. */
function useGateOutcomes(
  rows: ListRow<InboxCardRow>[],
  data: NodeData,
): ReadonlyMap<string, GateLive> {
  const api = useClient();
  const [found, setFound] = useState<ReadonlyMap<string, GateLive>>(new Map());
  const ask = rows.filter((r) => !found.has(r.key));
  const asking = ask.map((r) => r.key).join("\n");
  useEffect(() => {
    let on = true;
    for (const r of ask) {
      const runId = r.row.run_id;
      if (runId === undefined) continue;
      const set = (live: GateLive) => on && setFound((old) => new Map(old).set(r.key, live));
      api
        .runFeed(runId, r.project)
        .then((a) =>
          set(
            gateLiveOf(
              {
                node_slug: r.row.node_slug ?? "",
                ...(r.row.attempt === undefined ? {} : { attempt: r.row.attempt }),
              },
              a.run,
              undefined,
              data.me?.device.name,
            ),
          ),
        )
        .catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 404) set({ state: "gone" });
        });
    }
    return () => {
      on = false;
    };
  }, [asking]);
  return found;
}

/** `ui://kodel/inbox`: what waited for the person when the agent showed it. */
export function InboxCard(props: CardProps) {
  const { data } = props;
  const snap = props.show.snapshot as CardSnapshot<"show_inbox">;
  const paging = usePaging();
  const view = useMemo(
    () => listViewOf(snap.groups, paging.shown, (r) => r.at),
    [snap, paging.shown],
  );
  const live = useLiveInbox(data);
  const [here, setHere] = useState<ReadonlyMap<string, DecidedHere>>(new Map());
  const [opened, setOpened] = useState<Opened>();
  const drawn = new Set(view.groups.flatMap((g) => g.rows.map((r) => r.key)));
  const gone =
    live === undefined
      ? []
      : view.all.filter(
          (r) =>
            drawn.has(r.key) &&
            r.row.kind === "gate" &&
            !here.has(r.key) &&
            !stillWaits(r.project, r.row, live),
        );
  const outcomes = useGateOutcomes(gone, data);
  const marks = new Map(
    view.all.map((r) => [
      r.key,
      inboxRowMark(r.project, r.row, live, here.get(r.key), outcomes.get(r.key)),
    ]),
  );
  const changed = [...marks.values()].filter((m) => !m.live).length;
  const decided = (key: string) => (h: DecidedHere) => setHere((old) => new Map(old).set(key, h));
  return (
    <ListShell
      cls="uc-inbox"
      uri={props.show.uri}
      title="Inbox"
      count={listCountText("inbox", snap.total, changed)}
      screen="Open inbox"
      view={view}
      more={listMoreOf(snap.total, view, paging.first)}
      onMore={() => {
        const more = listMoreOf(snap.total, view, paging.first);
        if (more.kind === "more") paging.more(more.next);
      }}
      {...(snap.problems === undefined ? {} : { problems: snap.problems })}
      empty="Nothing waited for you."
      row={(r) => (
        <InboxRow
          key={r.key}
          r={r}
          data={data}
          mark={marks.get(r.key) ?? { live: true }}
          opened={opened?.key === r.key ? opened : undefined}
          onOpen={(start) =>
            setOpened((o) =>
              o?.key === r.key && start === undefined
                ? undefined
                : { key: r.key, ...(start === undefined ? {} : { start }) },
            )
          }
          onDecided={decided(r.key)}
        />
      )}
    />
  );
}

function InboxRow(props: {
  r: ListRow<InboxCardRow>;
  data: NodeData;
  mark: RowMark;
  opened: Opened;
  onOpen: (start?: GateDecision) => void;
  onDecided: (h: DecidedHere) => void;
}) {
  const { r, data, mark, opened } = props;
  const { row, project } = r;
  const kind = inboxKindOf(row.kind, row.why);
  const opens = inboxOpensAs(row);
  const sub = inboxSubOf(row);
  const isGate = opens === "gate" && mark.live;
  const cannot = cannotDecideOf(useProjectMe(project, data));
  const link =
    row.run_id !== undefined
      ? workHash(project, row.run_id)
      : row.task_key !== undefined
        ? taskHash(row.task_key, project)
        : HOME_HASH;
  const sign = mark.live
    ? kind
    : { ...kind, tone: mark.tone === "started" ? "running" : mark.tone };
  const head = (
    // biome-ignore lint/a11y/useSemanticElements: a row holds buttons of its own, which a <button> cannot
    <div
      class={`uc-row${mark.live ? "" : " was"}${opens === undefined ? " flat" : ""}`}
      role="button"
      tabIndex={0}
      aria-expanded={opens === undefined ? undefined : opened !== undefined}
      data-kind={row.kind}
      data-row={r.key}
      onClick={() => opens !== undefined && props.onOpen()}
      onKeyDown={rowKeys(() => opens !== undefined && props.onOpen())}
    >
      <span class={`tf-st ${sign.tone}`}>{mark.live ? kind.mark : signOf(mark)}</span>
      <span class="uc-kind">{kind.label}</span>
      <span class="uc-main">
        {(row.task_key ?? row.run_id) ? (
          <span class="uc-key">{row.task_key ?? row.run_id}</span>
        ) : null}
        <span class="uc-name">{row.title ?? ""}</span>
        {sub === undefined ? null : <span class="uc-sub">{sub}</span>}
      </span>
      <RowEnd
        mark={mark}
        age={ageOf(data.now, row.at)}
        acts={
          isGate && opened === undefined ? (
            <>
              <button
                type="button"
                class="ws-btn uc-sendback"
                disabled={cannot !== undefined}
                title={cannot || "Send it back to the agent, with the comments"}
                onClick={(e) => {
                  stop(e);
                  props.onOpen("reject");
                }}
              >
                Send back
              </button>
              <button
                type="button"
                class="ws-btn primary uc-approve"
                disabled={cannot !== undefined}
                title={cannot || "Approve the gate"}
                onClick={(e) => {
                  stop(e);
                  props.onOpen("approve");
                }}
              >
                Approve
              </button>
            </>
          ) : (
            <a class="ws-btn" href={link} onClick={stop}>
              Open
            </a>
          )
        }
      />
    </div>
  );
  if (opened === undefined) return head;
  const snapshot = opens === "gate" ? gateSnapshotOfRow(project, row) : undefined;
  return (
    <div class={`uc-open ${mark.live ? kind.tone : ""}`} data-row={r.key}>
      {head}
      {snapshot !== undefined ? (
        <GateBody
          snap={snapshot}
          data={data}
          embedded
          {...(opened.start === undefined ? {} : { start: opened.start })}
          onDecided={props.onDecided}
        />
      ) : opens === "run" && row.run_id !== undefined ? (
        <RunBody project={project} runId={row.run_id} data={data} embedded />
      ) : opens === "task" && row.task_key !== undefined ? (
        <TaskBody project={project} taskKey={row.task_key} data={data} embedded />
      ) : null}
    </div>
  );
}

const signOf = (mark: Exclude<RowMark, { live: true }>): string =>
  mark.tone === "approved"
    ? "✓"
    : mark.tone === "rejected"
      ? "↩"
      : mark.tone === "started"
        ? "●"
        : "·";

// ── the tasks ───────────────────────────────────────────────────────────────

/**
 * The tasks of a project as its board has them now; `whole` when the board was read to its end, so a task it does
 * not have is gone (a board cut short says nothing of the tasks it did not read).
 */
interface LiveBoard {
  tasks: ReadonlyMap<string, LiveTask>;
  whole: boolean;
}

/** The boards of the projects a list names; a project not read yet has no entry. */
function useLiveTasks(projects: readonly string[], data: NodeData): ReadonlyMap<string, LiveBoard> {
  const api = useClient();
  const [found, setFound] = useState<ReadonlyMap<string, LiveBoard>>(new Map());
  // Read again when the node's stream says a project's runs changed: a start, a run that ended.
  const changed = projects
    .map((p) =>
      (data.runs.get(p)?.sessions ?? []).map((s) => `${s.id}:${s.status}:${s.step}`).join(","),
    )
    .join("\n");
  useEffect(() => {
    let on = true;
    for (const project of projects) {
      api
        .tasks(project)
        .then((load) => {
          if (!on || load.status !== "ready") return;
          const byKey = new Map<string, LiveTask>();
          const add = (t: TaskRow) =>
            byKey.set(t.key, {
              status: t.status,
              state: t.state,
              runCount: t.runCount,
              ...(t.waitsForApproval === undefined ? {} : { waitsForApproval: t.waitsForApproval }),
            });
          for (const t of load.todo) add(t);
          for (const t of load.rows) add(t);
          const whole = !load.more && !load.todoCut;
          setFound((old) => new Map(old).set(project, { tasks: byKey, whole }));
        })
        .catch(() => undefined);
    }
    return () => {
      on = false;
    };
  }, [projects.join("\n"), changed]);
  return found;
}

/** Priorities a row marks: the high ones. */
const HIGH = new Set(["high", "urgent", "critical", "highest", "blocker"]);

/** `ui://kodel/tasks`: the tasks the agent's query or keys found when it showed them. */
export function TasksCard(props: CardProps) {
  const { data } = props;
  const snap = props.show.snapshot as CardSnapshot<"show_tasks">;
  const paging = usePaging();
  const view = useMemo(
    () => listViewOf(snap.groups, paging.shown, (r) => r.created_at),
    [snap, paging.shown],
  );
  const live = useLiveTasks(
    snap.groups.map((g) => g.project),
    data,
  );
  const [opened, setOpened] = useState<Opened>();
  const markOf = (r: ListRow<TaskCardRow>): RowMark => {
    const board = live.get(r.project);
    if (board === undefined) return { live: true };
    const task = board.tasks.get(r.row.key);
    return taskRowMark(r.row, task ?? (board.whole ? null : undefined));
  };
  const marks = new Map(view.all.map((r) => [r.key, markOf(r)]));
  const changed = [...marks.values()].filter((m) => !m.live).length;
  const chips = (
    <span class="uc-q">
      {queryChipsOf(props.show.args).map((c) => (
        <span class="uc-qchip" key={`${c.name}:${c.value ?? ""}`}>
          {c.name}
          {c.value === undefined ? null : <b> {c.value}</b>}
        </span>
      ))}
    </span>
  );
  return (
    <ListShell
      cls="uc-tasks"
      uri={props.show.uri}
      title="Tasks"
      chips={chips}
      count={listCountText("tasks", snap.total, changed)}
      screen="Open board"
      view={view}
      more={listMoreOf(snap.total, view, paging.first)}
      onMore={() => {
        const more = listMoreOf(snap.total, view, paging.first);
        if (more.kind === "more") paging.more(more.next);
      }}
      {...(snap.problems === undefined ? {} : { problems: snap.problems })}
      empty="No task matched."
      row={(r) => {
        const mark = marks.get(r.key) ?? { live: true };
        const { row, project } = r;
        const isOpen = opened?.key === r.key;
        const toggle = () => setOpened((o) => (o?.key === r.key ? undefined : { key: r.key }));
        const run = taskRunStateOf(data.runs.get(project)?.sessions, row.key, row.run_count);
        const head = (
          // biome-ignore lint/a11y/useSemanticElements: a row holds a link of its own, which a <button> cannot
          <div
            key={r.key}
            class={`uc-row${mark.live ? "" : " was"}`}
            role="button"
            tabIndex={0}
            aria-expanded={isOpen}
            data-row={r.key}
            data-task={row.key}
            onClick={toggle}
            onKeyDown={rowKeys(toggle)}
          >
            <span class="uc-main">
              <span class="uc-key">{row.key}</span>
              <span class="uc-name">{row.title}</span>
            </span>
            <RowEnd
              lead={
                <>
                  {row.priority !== undefined && HIGH.has(row.priority.toLowerCase()) ? (
                    <span class="uc-tag high">{row.priority}</span>
                  ) : null}
                  {run ? <span class={`ws-pill ${run.cls}`}>{run.text}</span> : null}
                </>
              }
              mark={mark}
              age={ageOf(data.now, row.created_at)}
              acts={
                <a class="ws-btn" href={taskHash(row.key, project)} onClick={stop}>
                  Open
                </a>
              }
            />
          </div>
        );
        if (!isOpen) return head;
        return (
          <div class="uc-open" key={r.key} data-row={r.key}>
            {head}
            <TaskBody
              project={project}
              taskKey={row.key}
              snap={{
                project,
                key: row.key,
                title: row.title,
                status: row.status,
                ...(row.state === undefined ? {} : { state: row.state }),
                ...(row.priority === undefined ? {} : { priority: row.priority }),
                ...(row.source === undefined ? {} : { source: row.source }),
                ...(row.parent === undefined ? {} : { parent: row.parent }),
                runs: row.run_count ?? 0,
                ...(row.needs_approval === undefined ? {} : { needs_approval: true }),
              }}
              data={data}
              embedded
            />
          </div>
        );
      }}
    />
  );
}
