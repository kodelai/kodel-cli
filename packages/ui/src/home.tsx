/** @jsxImportSource preact */
/**
 * The home of the workspace: the board of the projects (`board-model.ts`) and, below it, the input of a new session.
 * A task card opens the task's window on the right; a run card opens the run in the centre.
 */

import type {
  ManagerEngine,
  ManagerRef,
  TaskRow,
  WorkerEngine,
  WorkerView,
} from "@kodel-ai/node-client";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { TASKS_CHANGED_EVENT } from "./approve";
import {
  BOARD_COLUMN,
  type BoardProject,
  boardOf,
  type Card,
  COLUMNS,
  type Column,
  cardError,
  cardNote,
  cardNoteHint,
  cardTitle,
  cardTone,
  pauseLine,
  type QueueHead,
  queueHead,
  taskOfCard,
} from "./board-model";
import { useClient } from "./context";
import { useDraft } from "./draft";
import { Icon } from "./icons";
import {
  effortsOf,
  keepChoice,
  type ManagerChoice,
  needsModel,
  readChoice,
  resolveChoice,
  startOptions,
} from "./manager-choice";
import { ManagerOptions } from "./manager-options";
import { TitleText } from "./md";
import type { NodeData } from "./node-data";
import { Picker } from "./picker";
import { type PluginBanner, pluginBanner } from "./plugins-model";
import { isServed } from "./projects";
import { PromptBox } from "./prompt-box";
import { RestartButton, SessionButton, StartButton, sessionText, useOpenSession } from "./start";
import { clock } from "./ui";
import { MicButton, VOICE_NEW, VoicePanel } from "./voice";
import { useWide } from "./wide";
import {
  type ProjectFilter,
  runWindowHash,
  settingsHash,
  taskHash,
  workerHash,
  workHash,
} from "./workspace-model";

/** How long the board waits after a change of the runs before it reads the tasks again. */
const TASKS_SETTLE_MS = 1_500;

/** The tasks of every project the filter lets through, read again when the runs change. `undefined`: tasks off. */
export function useTasks(
  data: NodeData,
  projects: string[],
): [ReadonlyMap<string, TaskRow[] | undefined>, () => void] {
  const api = useClient();
  const [tasks, setTasks] = useState<ReadonlyMap<string, TaskRow[] | undefined>>(new Map());
  const [asked, setAsked] = useState(0);
  const read = useRef(false);
  const key = projects.join("\n");
  useEffect(() => {
    let live = true;
    const t = setTimeout(
      () => {
        for (const id of projects) {
          api
            .tasks(id)
            .then((load) => {
              if (!live) return;
              const rows = load.status === "ready" ? load.rows : undefined;
              setTasks((old) => new Map(old).set(id, rows));
            })
            .catch(() => undefined);
        }
      },
      // The first read at once; after that a burst of run events is read once, when it settles.
      read.current ? TASKS_SETTLE_MS : 0,
    );
    read.current = true;
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key, data.runs, asked]);
  // A task changed here (an approval): read at once.
  useEffect(() => {
    const again = () => {
      read.current = false;
      setAsked((n) => n + 1);
    };
    window.addEventListener(TASKS_CHANGED_EVENT, again);
    return () => window.removeEventListener(TASKS_CHANGED_EVENT, again);
  }, []);
  return [
    tasks,
    () => {
      read.current = false;
      setAsked((n) => n + 1);
    },
  ];
}

/** Whether a task of a project is among `refs`. */
const hasRef = (refs: readonly ManagerRef[], project: string, task: string) =>
  refs.some((r) => r.project === project && r.task === task);

function CardView(props: {
  card: Card;
  notify: (text: string, ok: boolean) => void;
  /** A session the person opened on the card's task. */
  onOpened: (project: string, worker: WorkerView) => void;
  /** A row of the list instead of a card of the board. */
  row?: boolean;
  /** The tasks put into the manager's context, and how to put this card's in or take it out; absent: no ○. */
  pick?: { refs: readonly ManagerRef[]; toggle: (ref: ManagerRef) => void };
  /** The node starts the agent of a run again (`canRestartAgent`): a run whose agent ended gets the button. */
  restartable?: boolean;
}) {
  const { card, pick } = props;
  const err = cardError(card) ? " err" : "";
  const task = taskOfCard(card);
  const title = cardTitle(card);
  // A card about a task opens the task beside the board; a run of no task opens the run.
  const href =
    task !== undefined
      ? taskHash(task, card.project)
      : `#/run/${encodeURIComponent(card.kind === "run" ? card.run.id : "")}`;
  const id = card.kind === "task" ? card.task.key : card.run.id;
  const picked = pick !== undefined && task !== undefined && hasRef(pick.refs, card.project, task);
  const start =
    card.kind === "task" && card.column !== "done" ? (
      <span class="ws-cacts">
        {card.task.waitsForApproval ? (
          // The approval is made on the task's own card, beside the board, where the task is read in full.
          <a
            class="ws-btn"
            href={href}
            data-approve-open={card.task.key}
            title="Read the task beside the board and approve it there"
          >
            Approve…
          </a>
        ) : null}
        <SessionButton
          taskKey={card.task.key}
          project={card.project}
          text={sessionText(card.task.key, card.task.title)}
          notify={props.notify}
          onOpened={(w) => props.onOpened(card.project, w)}
          label="Session"
        />
        <StartButton
          taskKey={card.task.key}
          project={card.project}
          notify={props.notify}
          label={card.column === "queue" ? "Start now" : "Start"}
        />
      </span>
    ) : card.kind === "run" &&
      props.restartable === true &&
      card.run.status === "running" &&
      card.run.agentExited !== undefined ? (
      <span class="ws-cacts">
        <RestartButton runId={card.run.id} project={card.project} notify={props.notify} />
      </span>
    ) : null;
  // A run opens on its task screen, its feed in the centre; its status opens its panel beside the board.
  const open =
    card.kind === "run" ? (
      <a
        class="ws-btn"
        href={workHash(card.project, card.run.id)}
        data-open={card.run.id}
        title="Follow the run: its feed and its steps"
      >
        Open
      </a>
    ) : null;
  if (props.row) {
    return (
      <div class="ws-lrow" data-card={id} data-project={card.project}>
        <span class={`ws-dot d-${cardTone(card)}`} />
        <a class="ws-cmain" href={href}>
          {task ? <span class="ws-mono ws-faint">{task}</span> : null}
          <span class="ws-ct">
            <TitleText text={title} />
          </span>
          <span class="ws-faint">{card.project}</span>
        </a>
        <span class={`ws-pill p-${cardTone(card)}${err}`} title={cardNoteHint(card)}>
          {cardNote(card)}
        </span>
        {start ?? (open ? <span class="ws-cacts">{open}</span> : <span />)}
      </div>
    );
  }
  return (
    <div
      class={`ws-card c-${card.column}${err}${picked ? " picked" : ""}`}
      data-card={id}
      data-project={card.project}
    >
      <a class="ws-cmain" href={href}>
        <span class="ws-k">
          {task ? <span class="ws-mono">{task}</span> : null}
          <span class="ws-faint">{card.project}</span>
        </span>
        <span class="ws-ct">
          <TitleText text={title} />
        </span>
        {card.kind === "task" ? (
          <span class="ws-foot">
            <span class={`ws-pill p-${cardTone(card)}${err}`} title={cardNoteHint(card)}>
              {cardNote(card)}
            </span>
          </span>
        ) : null}
      </a>
      {card.kind === "run" ? (
        <div class="ws-cfoot">
          <a
            class={`ws-pill ws-cstat p-${cardTone(card)}`}
            href={runWindowHash(card.project, card.run.id)}
            data-status-of={card.run.id}
            title="The run's window beside the board: its steps, changes and time"
          >
            {cardNote(card)}
          </a>
          {open}
        </div>
      ) : null}
      {start}
      {pick !== undefined && task !== undefined ? (
        <button
          type="button"
          class="ws-pk"
          aria-pressed={picked}
          title={
            picked ? "Take it out of the manager's context" : "Put it into the manager's context"
          }
          onClick={() => pick.toggle({ project: card.project, task })}
        >
          {picked ? "✓" : ""}
        </button>
      ) : null}
    </div>
  );
}

function Board(props: {
  data: NodeData;
  filter: ProjectFilter;
  tasks: ReadonlyMap<string, TaskRow[] | undefined>;
  pick?: { refs: readonly ManagerRef[]; toggle: (ref: ManagerRef) => void };
  view: BoardView;
}) {
  const { data, filter, tasks } = props;
  const [doneOpen, setDoneOpen] = useState(false);
  const restartable = data.me?.canRestartAgent === true;
  const opened = (project: string, worker: WorkerView) => {
    data.refreshWorkers(project);
    location.hash = workerHash(project, worker.wid);
  };
  const board = useMemo(() => {
    const projects: BoardProject[] = data.projects
      .filter((p) => filter.all || p.id === filter.project)
      .map((p) => {
        const rows = tasks.get(p.id);
        return {
          id: p.id,
          ...(p.autostart === undefined ? {} : { autostart: p.autostart }),
          sessions: data.runs.get(p.id)?.sessions ?? [],
          ...(rows === undefined ? {} : { tasks: rows }),
        };
      });
    return { cards: boardOf(projects), head: queueHead(projects, filter.all) };
  }, [data.projects, data.runs, filter, tasks]);
  const head = <QueueHeadView head={board.head} notify={data.notify} />;
  const key = (card: Card) =>
    `${card.project}:${card.kind}:${card.kind === "task" ? card.task.key : card.run.id}`;
  if (props.view === "list") {
    // What asks the person first, as the terminal UI orders it; Done folds.
    return (
      <div class="ws-list" id="ws-board" data-view="list">
        {LIST_ORDER.map((id) => {
          const c = COLUMNS.find((x) => x.id === id);
          const cards = board.cards[id];
          const folded = id === "done" && !doneOpen;
          return (
            <section key={id} data-column={id}>
              <button
                type="button"
                class="ws-lgrp ws-chip"
                aria-expanded={!folded}
                onClick={() => id === "done" && setDoneOpen(!doneOpen)}
              >
                {c?.title} <span class="ws-faint">{cards.length}</span>
              </button>
              {id === "queue" ? head : null}
              {folded
                ? null
                : cards.map((card) => (
                    <CardView
                      key={key(card)}
                      card={card}
                      notify={data.notify}
                      onOpened={opened}
                      restartable={restartable}
                      row
                    />
                  ))}
            </section>
          );
        })}
      </div>
    );
  }
  // The Queue keeps its width while its head says why it stops or offers Start/Stop.
  const narrow = (id: Column) =>
    board.cards[id].length === 0 &&
    !(id === "queue" && (board.head.line !== undefined || board.head.target !== undefined));
  return (
    <div
      class="ws-board"
      id="ws-board"
      data-view="kanban"
      // An empty column shrinks to a strip: the columns with cards get the room.
      style={{
        gridTemplateColumns: COLUMNS.map((c) => (narrow(c.id) ? "36px" : BOARD_COLUMN)).join(" "),
      }}
    >
      {COLUMNS.map((c) => (
        <section
          key={c.id}
          class={`ws-col${narrow(c.id) ? " empty" : ""}`}
          data-column={c.id}
          title={narrow(c.id) ? `${c.title}: nothing here` : undefined}
        >
          <h4>
            <span>{c.title}</span>
            <span class="ws-faint">{board.cards[c.id].length}</span>
          </h4>
          {c.id === "queue" ? head : null}
          {board.cards[c.id].map((card) => (
            <CardView
              key={`${card.project}:${card.kind}:${card.kind === "task" ? card.task.key : card.run.id}`}
              card={card}
              notify={data.notify}
              onOpened={opened}
              restartable={restartable}
              {...(props.pick ? { pick: props.pick } : {})}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

/**
 * Under the title of the Queue column: why it does not start what it holds, and Start/Stop of the queue of the node
 * (every project on the board) or of the project. Stop pauses only new starts: runs go on and resume after a decision.
 */
function QueueHeadView(props: { head: QueueHead; notify: (text: string, ok: boolean) => void }) {
  const api = useClient();
  const { head } = props;
  // What was asked, until the node's next look says it: the node reads the registry every 5 s.
  const [asked, setAsked] = useState<boolean | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const paused = asked ?? head.paused;
  useEffect(() => setAsked(undefined), [head.paused, head.pause?.at]);
  const target = head.target;
  const toggle = () => {
    if (target === undefined) return;
    const next = !paused;
    setAsked(next);
    api
      .pauseQueue(next, target.scope === "project" ? target.project : undefined)
      .catch((e: unknown) => {
        setAsked(undefined);
        props.notify(`The queue could not be ${next ? "paused" : "resumed"}: ${String(e)}`, false);
      });
  };
  const line =
    head.pause !== undefined ? pauseLine(target?.scope === "node", head.pause, clock) : head.line;
  const node = target?.scope === "node";
  const what = node ? "every project's queue" : "this project's queue";
  // Every project's board: the node's button acts on all of them, so it says so; a project held by its own pause
  // gets its own Start in the list of reasons.
  const word = paused ? (node ? "Start all" : "Start") : node ? "Stop all" : "Stop";
  const reasons = head.projects ?? [];
  return (
    <>
      <div class={`ws-qhead${paused ? " stopped" : ""}`} data-queue={paused ? "paused" : "on"}>
        {line === undefined ? (
          <span class="ws-faint">Starts on its own</span>
        ) : reasons.length > 1 ? (
          <button
            type="button"
            class="ws-qwhy ws-qmore"
            id="ws-qwhy"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {line} · {open ? "hide" : "see why"}
          </button>
        ) : (
          <span class="ws-qwhy" title={head.detail ?? line}>
            {line}
          </span>
        )}
        {reasons.length === 1 && reasons[0]?.paused ? (
          <ProjectStart project={reasons[0].id} notify={props.notify} />
        ) : null}
        {target === undefined ? null : (
          <button
            type="button"
            class="ws-chip ws-qbtn"
            title={
              paused
                ? `Resume ${what}: ready tasks start on their own`
                : `Pause ${what}: nothing new starts; runs go on`
            }
            onClick={toggle}
          >
            <Icon name={paused ? "play" : "pause"} size={13} />
            {word}
          </button>
        )}
      </div>
      {open && reasons.length > 1 ? (
        <ul class="ws-qlist" id="ws-qlist">
          {reasons.map((r) => (
            <li key={r.id} data-project={r.id}>
              <span>
                <b>{r.id}</b> <span class="ws-faint">{r.why}</span>
              </span>
              {r.paused ? <ProjectStart project={r.id} notify={props.notify} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** Start of one project's queue that its own pause holds, on the board of every project. */
function ProjectStart(props: { project: string; notify: (text: string, ok: boolean) => void }) {
  const api = useClient();
  const [asked, setAsked] = useState(false);
  return (
    <button
      type="button"
      class="ws-chip ws-qbtn"
      data-start={props.project}
      disabled={asked}
      title={`Resume the queue of ${props.project}: its ready tasks start on their own`}
      onClick={() => {
        setAsked(true);
        api.pauseQueue(false, props.project).catch((e: unknown) => {
          setAsked(false);
          props.notify(`The queue of ${props.project} could not be resumed: ${String(e)}`, false);
        });
      }}
    >
      <Icon name="play" size={13} />
      Start {props.project}
    </button>
  );
}

type Mode = "manager" | "worker";

export type BoardView = "kanban" | "list";
const LIST_ORDER: readonly Column[] = ["waiting", "running", "queue", "backlog", "done"];
const VIEW_KEY = "kodel.board.view";

function Composer(props: {
  data: NodeData;
  filter: ProjectFilter;
  mode: Mode;
  setMode: (m: Mode) => void;
  /** The tasks picked on the board for the manager's context. */
  refs: readonly ManagerRef[];
  onUnpick: (ref: ManagerRef) => void;
  /** The engines the node starts a manager with (empty: none; absent: not read yet), and what is picked. */
  engines: readonly ManagerEngine[] | undefined;
  choice: ManagerChoice;
  setChoice: (choice: ManagerChoice) => void;
  /** Starts the manager where this screen stands (`session-place.tsx`): the words, the tasks picked, the choice. */
  onStartManager: (text: string, refs: readonly ManagerRef[], choice: ManagerStart) => void;
  /** A worker's session was opened with these words. */
  onWorkerOpened: (project: string, wid: string, text: string) => void;
}) {
  const api = useClient();
  const { data, filter, mode, setMode, refs, engines, choice } = props;
  const served = data.projects.filter(isServed);
  const [project, setProject] = useState(filter.all ? "" : filter.project);
  // What was typed survives a node that drops and a reload (draft.ts); sending clears it.
  const [text, setText] = useDraft(COMPOSER_DRAFT, "", (t) => t.trim() === "");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // A project picked on the left is the one a new session is about, until the person picks another here.
  useEffect(() => {
    if (!filter.all) setProject(filter.project);
  }, [filter]);

  const worker = mode === "worker";
  const [workerEngines, workerEngine, setWorkerEngine] = useWorkerEngines(worker ? project : "");
  // A worker is a session of its own, in a worktree of its own: no task and no pipeline unless the person asks it.
  const session = useOpenSession(
    undefined,
    project,
    text.trim(),
    data.notify,
    (opened) => {
      const words = text.trim();
      setText("");
      data.refreshWorkers(project);
      props.onWorkerOpened(project, opened.wid, words);
    },
    workerEngine,
  );
  // An older node has no manager sessions (`null`): its input says so and sends nothing.
  const noEngine = engines !== undefined && engines.length === 0;
  const managers = data.managers !== null && !noEngine;
  const modelMissing = !worker && needsModel(engines ?? [], choice);
  const canSend =
    !busy &&
    !session.busy &&
    text.trim() !== "" &&
    (worker ? project !== "" : managers && !modelMissing);
  const hint = worker
    ? project === ""
      ? "Pick a project for the worker."
      : `Opens a session in ${project}, in a worktree of its own. It makes a task or runs a pipeline only if you ask it to.`
    : data.managers === null
      ? "This node has no manager sessions yet: update kodel, or write to a worker."
      : noEngine
        ? "This node has no engine to start a manager with."
        : modelMissing
          ? (engines?.find((e) => e.name === choice.engine)?.models ?? []).length > 0
            ? `Pick a model for ${choice.engine}: it starts with none of its own.`
            : `${choice.engine} starts with no model of its own and has not listed its models: check it in Settings → Manager.`
          : refs.length > 0
            ? "Starts a manager session about the picked tasks."
            : "Starts a manager session of the node. ○ on a card puts its task into the manager's context.";

  const send = () => {
    if (!canSend) return;
    // The words stay in the field's draft until the session exists: a start that fails gives them back.
    if (worker) session.open();
    else props.onStartManager(text.trim(), refs, startOptions(engines ?? [], choice));
  };

  return (
    <div class="ws-composer">
      {session.sheet}
      <div class="ws-comp">
        <div class="ws-newrow">
          <fieldset class="ws-chips" aria-label="Who the session is with">
            {(["manager", "worker"] as const).map((m) => (
              <button
                key={m}
                type="button"
                class="ws-chip"
                id={`ws-mode-${m}`}
                aria-pressed={mode === m}
                onClick={() => {
                  setMode(m);
                  field.current?.focus();
                }}
              >
                {m === "manager" ? "Manager" : "Worker"}
              </button>
            ))}
          </fieldset>
          {worker && workerEngines.length > 0 ? (
            <Picker
              id="ws-new-worker-engine"
              class="ws-opt"
              value={workerEngine}
              label="Engine of the session"
              title="The engine is chosen when the session starts; the model can be changed later"
              options={workerEngines.map((e) => ({ value: e.name, label: e.name }))}
              onChange={setWorkerEngine}
            />
          ) : null}
          <Picker
            id="ws-new-project"
            class="ws-opt"
            value={project}
            label="Project"
            options={[
              { value: "", label: worker ? "Pick a project…" : "All projects" },
              ...served.map((p) => ({ value: p.id, label: p.id })),
            ]}
            onChange={setProject}
          />
        </div>
        <PromptBox
          id="ws-new-text"
          sendId="ws-new-send"
          field={field}
          boxClass={`m-${mode}`}
          value={text}
          onInput={setText}
          onSend={send}
          canSend={canSend}
          placeholder={worker ? "What should the worker do?" : "Ask the manager…"}
          label={worker ? "Task for a worker" : "Message to the manager"}
          sendLabel={worker ? "Create the task" : "Start a manager session"}
          hintId="ws-new-hint"
          hint={hint}
          {...(worker || !managers ? {} : { tools: <MicButton manager={VOICE_NEW} /> })}
          {...(worker || !managers || engines === undefined
            ? {}
            : {
                options: (
                  <ManagerOptions
                    pre="ws-new"
                    engine={{
                      pick: engines.map((e) => ({ value: e.name, label: e.name })),
                      value: choice.engine,
                      // another engine starts from its own defaults
                      onChange: (name) => props.setChoice({ engine: name }),
                    }}
                    models={engineOf(engines, choice.engine)?.models ?? []}
                    {...(choice.model === undefined ? {} : { model: choice.model })}
                    onModel={(model) =>
                      props.setChoice({
                        ...choice,
                        model,
                        // an effort the new model does not take is dropped
                        ...(choice.effort !== undefined &&
                        !effortsOf(engineOf(engines, choice.engine), model).includes(choice.effort)
                          ? { effort: undefined }
                          : {}),
                      })
                    }
                    efforts={effortsOf(engineOf(engines, choice.engine), choice.model)}
                    {...(choice.effort === undefined ? {} : { effort: choice.effort })}
                    onEffort={(effort) =>
                      props.setChoice({
                        ...choice,
                        ...(effort === undefined ? { effort: undefined } : { effort }),
                      })
                    }
                  />
                ),
              })}
          above={
            !worker && refs.length > 0 ? (
              <div class="ws-ctxrow" id="ws-new-refs">
                {refs.map((r) => (
                  <span
                    key={`${r.project}:${r.task}`}
                    class="ws-ctxchip"
                    data-ref={`${r.project}/${r.task}`}
                  >
                    <span class="ws-mono">{r.task}</span>
                    <span class="ws-faint">{r.project}</span>
                    <button
                      type="button"
                      class="ws-x"
                      aria-label={`Take ${r.task} out of the context`}
                      onClick={() => props.onUnpick(r)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null
          }
        />
      </div>
    </div>
  );
}

/** The engine picked last for a worker session, kept on this device. */
const WORKER_ENGINE_KEY = "kodel.worker.engine";

/**
 * The engines a project starts a session by hand with (`worker: sdk`), and the one picked: the one picked last on this
 * device if the project offers it, else the project's default. Nothing for no project.
 */
function useWorkerEngines(
  project: string,
): [readonly WorkerEngine[], string | undefined, (name: string) => void] {
  const api = useClient();
  const [engines, setEngines] = useState<readonly WorkerEngine[]>([]);
  const [picked, setPicked] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem(WORKER_ENGINE_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  });
  useEffect(() => {
    if (project === "") {
      setEngines([]);
      return;
    }
    let live = true;
    api
      .workerEngines(project)
      .then((list) => live && setEngines(list))
      .catch(() => live && setEngines([]));
    return () => {
      live = false;
    };
  }, [project]);
  const engine = engines.some((e) => e.name === picked)
    ? picked
    : (engines.find((e) => e.default)?.name ?? engines[0]?.name);
  const pick = (name: string) => {
    setPicked(name);
    try {
      localStorage.setItem(WORKER_ENGINE_KEY, name);
    } catch {
      // Kept for this page only.
    }
  };
  return [engines, engine, pick];
}

/**
 * The engines the node starts a manager with (the ready ones), and the choice a new conversation starts with: the last
 * one on this device as long as the node still offers it (`manager-choice.ts`).
 */
function useManagerChoice(
  supported: boolean,
): [readonly ManagerEngine[] | undefined, ManagerChoice, (choice: ManagerChoice) => void] {
  const api = useClient();
  const [engines, setEngines] = useState<readonly ManagerEngine[] | undefined>();
  const [saved, setSaved] = useState<ManagerChoice>(readChoice);
  useEffect(() => {
    if (!supported) return;
    // the node lists every engine kodel knows; only a ready one starts a conversation
    api
      .managerEngines()
      .then((all) => setEngines(all.filter((e) => e.ready)))
      .catch(() => setEngines([]));
  }, [supported]);
  const choice = resolveChoice(engines ?? [], saved);
  const pick = (next: ManagerChoice) => {
    setSaved(next);
    keepChoice(next);
  };
  return [engines, choice, pick];
}

/** How often the board asks the node's doctor again: it starts each trusted plugin to ask its tracker. */
const PLUGIN_DOCTOR_MS = 5 * 60_000;

/**
 * A line above the board for each project with a plugin source that is broken, not trusted, short of a secret or of
 * the node's GitHub sign-in, or whose tracker says it is not set up (`kodel plugin doctor`); it links to the
 * project's plugin settings. A node of an older build has no doctor: nothing is shown.
 */
function PluginBanners(props: { projects: readonly string[] }) {
  const api = useClient();
  const [banners, setBanners] = useState<ReadonlyMap<string, PluginBanner>>(new Map());
  const key = props.projects.join("\n");
  useEffect(() => {
    let live = true;
    const read = async () => {
      const next = new Map<string, PluginBanner>();
      for (const id of props.projects) {
        const banner = await api
          .pluginDoctor(id)
          .then(pluginBanner)
          .catch(() => undefined);
        if (banner !== undefined) next.set(id, banner);
      }
      if (live) setBanners(next);
    };
    void read();
    const timer = setInterval(read, PLUGIN_DOCTOR_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key]);
  if (banners.size === 0) return null;
  return (
    <div class="ws-plugin-banners" id="ws-plugin-banners">
      {[...banners].map(([project, b]) => (
        <p class="ws-plugin-banner" key={project} data-project={project} data-plugin={b.plugin}>
          <span>
            {props.projects.length > 1 ? `${project}: ` : ""}
            {b.text}
          </span>
          <a href={settingsHash(project, "sources")}>Open its task sources</a>
        </p>
      ))}
    </div>
  );
}

/** What a new manager conversation starts with, as the node takes it. */
export type ManagerStart = ReturnType<typeof startOptions>;

const engineOf = (engines: readonly ManagerEngine[], name: string | undefined) =>
  engines.find((e) => e.name === name);

/** The draft of the field that starts a session. */
export const COMPOSER_DRAFT = "composer";

export function Home(props: {
  data: NodeData;
  filter: ProjectFilter;
  onStartManager: (text: string, refs: readonly ManagerRef[], choice: ManagerStart) => void;
  onWorkerOpened: (project: string, wid: string, text: string) => void;
}) {
  const { data, filter } = props;
  const projects = data.projects
    .filter((p) => isServed(p) && (filter.all || p.id === filter.project))
    .map((p) => p.id);
  const [tasks] = useTasks(data, projects);
  // A new task goes to the project the board is narrowed to, else to the open one.
  const target = filter.all ? data.project : filter.project;
  const canCreate = data.me?.canCreateTask === true && target !== undefined;
  const [mode, setMode] = useState<Mode>("manager");
  const [refs, setRefs] = useState<ManagerRef[]>([]);
  const [view, setViewState] = useState<BoardView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "kanban";
    } catch {
      return "kanban";
    }
  });
  const setView = (v: BoardView) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Kept for this page only.
    }
  };
  // A phone reads the board as a list, the same order the terminal UI keeps.
  const wide = useWide();
  const shown: BoardView = wide ? view : "list";
  const [engines, choice, setChoice] = useManagerChoice(data.managers !== null);
  const toggle = (ref: ManagerRef) =>
    setRefs((old) =>
      hasRef(old, ref.project, ref.task)
        ? old.filter((r) => !(r.project === ref.project && r.task === ref.task))
        : [...old, ref],
    );
  return (
    <div class="ws-view ws-home" id="ws-home">
      <header class="ws-head" data-tauri-drag-region>
        <h1>New session</h1>
        <span class="ws-faint">{filter.all ? "all projects" : filter.project}</span>
        <span class="ws-sp" />
        {canCreate ? (
          <button
            type="button"
            class="ws-btn ws-newtask"
            id="ws-new-task"
            onClick={() => {
              location.hash = `#/task-new/${encodeURIComponent(target ?? "")}`;
            }}
          >
            + New task
          </button>
        ) : null}
        {wide ? (
          <fieldset class="ws-chips" aria-label="View of the board">
            {(["kanban", "list"] as const).map((v) => (
              <button
                key={v}
                type="button"
                class="ws-chip"
                id={`ws-view-${v}`}
                aria-pressed={view === v}
                onClick={() => setView(v)}
              >
                {v === "kanban" ? "Kanban" : "List"}
              </button>
            ))}
          </fieldset>
        ) : null}
      </header>
      <div class="ws-homebody">
        <PluginBanners projects={projects} />
        <Board
          data={data}
          filter={filter}
          tasks={tasks}
          view={shown}
          {...(mode === "manager" && data.managers !== null ? { pick: { refs, toggle } } : {})}
        />
      </div>
      {mode === "manager" ? <VoicePanel manager={VOICE_NEW} /> : null}
      <Composer
        data={data}
        filter={filter}
        mode={mode}
        setMode={setMode}
        refs={refs}
        onUnpick={toggle}
        engines={engines}
        choice={choice}
        setChoice={setChoice}
        onStartManager={props.onStartManager}
        onWorkerOpened={props.onWorkerOpened}
      />
    </div>
  );
}
