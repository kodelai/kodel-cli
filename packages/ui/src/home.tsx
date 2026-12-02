/** @jsxImportSource preact */
/**
 * The home of the workspace: the board of the projects (`board-model.ts`) and, below it, the input of a new session.
 * A task card opens the task's window on the right; a run card opens the run in the centre.
 */
import type { TaskRow } from "@kodel-ai/node-client";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type BoardProject,
  boardOf,
  type Card,
  COLUMNS,
  cardNote,
  taskFromText,
  taskOfCard,
} from "./board-model";
import { useClient } from "./context";
import type { NodeData } from "./node-data";
import { isServed } from "./projects";
import { type ProjectFilter, taskHash } from "./workspace-model";

/** How long the board waits after a change of the runs before it reads the tasks again. */
const TASKS_SETTLE_MS = 1_500;

/** The tasks of every project the filter lets through, read again when the runs change. `undefined`: tasks off. */
function useTasks(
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
  return [
    tasks,
    () => {
      read.current = false;
      setAsked((n) => n + 1);
    },
  ];
}

function CardView(props: { card: Card }) {
  const { card } = props;
  const task = taskOfCard(card);
  const title = card.kind === "task" ? card.task.title : card.run.title;
  // A card about a task opens the task beside the board; a run of no task opens the run.
  const href =
    task !== undefined
      ? taskHash(task, card.project)
      : `#/run/${encodeURIComponent(card.kind === "run" ? card.run.id : "")}`;
  const id = card.kind === "task" ? card.task.key : card.run.id;
  return (
    <a class={`ws-card c-${card.column}`} href={href} data-card={id} data-project={card.project}>
      <span class="ws-k">
        {task ? <span class="ws-mono">{task}</span> : null}
        <span class="ws-faint">{card.project}</span>
      </span>
      <span class="ws-ct">{title}</span>
      <span class="ws-foot">
        <span class={`ws-pill p-${card.column}`}>{cardNote(card)}</span>
      </span>
    </a>
  );
}

function Board(props: {
  data: NodeData;
  filter: ProjectFilter;
  tasks: ReadonlyMap<string, TaskRow[] | undefined>;
}) {
  const { data, filter, tasks } = props;
  const board = useMemo(() => {
    const projects: BoardProject[] = data.projects
      .filter((p) => filter.all || p.id === filter.project)
      .map((p) => {
        const rows = tasks.get(p.id);
        return {
          id: p.id,
          serve: p.serve === true,
          sessions: data.runs.get(p.id)?.sessions ?? [],
          ...(rows === undefined ? {} : { tasks: rows }),
        };
      });
    return boardOf(projects);
  }, [data.projects, data.runs, filter, tasks]);
  return (
    <div class="ws-board" id="ws-board">
      {COLUMNS.map((c) => (
        <section key={c.id} class="ws-col" data-column={c.id}>
          <h4>
            <span>{c.title}</span>
            <span class="ws-faint">{board[c.id].length}</span>
          </h4>
          {board[c.id].map((card) => (
            <CardView
              key={`${card.project}:${card.kind}:${card.kind === "task" ? card.task.key : card.run.id}`}
              card={card}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

type Mode = "manager" | "worker";

function Composer(props: {
  data: NodeData;
  filter: ProjectFilter;
  onCreated: (project: string, key: string) => void;
}) {
  const api = useClient();
  const { data, filter } = props;
  const [mode, setMode] = useState<Mode>("manager");
  const served = data.projects.filter(isServed);
  const [project, setProject] = useState(filter.all ? "" : filter.project);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // A project picked on the left is the one a new session is about, until the person picks another here.
  useEffect(() => {
    if (!filter.all) setProject(filter.project);
  }, [filter]);

  const worker = mode === "worker";
  const task = taskFromText(text);
  const canSend = worker && task !== undefined && project !== "" && !busy;
  const hint = worker
    ? project === ""
      ? "Pick a project for the worker."
      : `Makes a task in ${project} from what you write: the first line is its title. Starting it from here comes next.`
    : "The manager of the node is not here yet: write to a worker, or open a task on the board.";

  const send = async () => {
    if (!canSend || task === undefined) return;
    setBusy(true);
    try {
      const key = await api.createTask(task, project);
      setText("");
      data.notify(`Created ${key} in ${project}`, true);
      props.onCreated(project, key);
    } catch (e) {
      data.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="ws-composer">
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
          <select
            id="ws-new-project"
            class="ws-opt"
            value={project}
            aria-label="Project"
            onInput={(e) => setProject((e.target as HTMLSelectElement).value)}
          >
            <option value="">{worker ? "Pick a project…" : "All projects"}</option>
            {served.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id}
              </option>
            ))}
          </select>
        </div>
        <div class={`ws-cbox m-${mode}`}>
          <textarea
            ref={field}
            id="ws-new-text"
            rows={2}
            value={text}
            placeholder={worker ? "What should the worker do?" : "Ask the manager…"}
            aria-label={worker ? "Task for a worker" : "Message to the manager"}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div class="ws-cbar">
            <span class="ws-hint" id="ws-new-hint">
              {hint}
            </span>
            <button
              type="button"
              id="ws-new-send"
              class="ws-send"
              aria-label={worker ? "Create the task" : "Send"}
              disabled={!canSend}
              onClick={() => void send()}
            >
              ↑
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Home(props: { data: NodeData; filter: ProjectFilter }) {
  const { data, filter } = props;
  const projects = data.projects
    .filter((p) => isServed(p) && (filter.all || p.id === filter.project))
    .map((p) => p.id);
  const [tasks, reread] = useTasks(data, projects);
  return (
    <div class="ws-view ws-home" id="ws-home">
      <header class="ws-head" data-tauri-drag-region>
        <h1>New session</h1>
        <span class="ws-faint">{filter.all ? "all projects" : filter.project}</span>
      </header>
      <div class="ws-homebody">
        <Board data={data} filter={filter} tasks={tasks} />
      </div>
      <Composer
        data={data}
        filter={filter}
        onCreated={(project, key) => {
          reread();
          location.hash = taskHash(key, project);
        }}
      />
    </div>
  );
}
