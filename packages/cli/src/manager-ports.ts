/**
 * The manager's reads that live in the CLI (decision 5M9D): what `kodel serve` is doing, from its
 * record, and the background agents with their output, from the session adapter behind `kodel agent ls`
 * and `kodel agent logs`. They only read. On Windows, where no daemon and no agents run, they answer
 * "off" or an empty list with the reason instead of failing.
 */
import { readServeStatus, resolveBase, servePlace } from "@kodel-ai/local";
import type {
  Caller,
  ManagerHost,
  SessionActData,
  SessionStartData,
  StartTaskData,
  StopAgentData,
  TaskService,
} from "@kodel-ai/pipeline-core";
import { pipesAdapter, stateLabel } from "./agent-commands";
import {
  type ManualServe,
  type ManualStartHost,
  type ManualTask,
  startManual,
} from "./manual-start";
import { type ManualStopHost, stopRunAgent } from "./manual-stop";
import { type CardSlot, loadTask } from "./tui/tasks-load";
import { manualTaskOf } from "./tui/worker-start";
import type { WorkerAct, WorkerSessions } from "./web/workers";
import { type WorkerLauncher, workerRunOf } from "./worker-launcher";

export interface ManagerPortsInput {
  root: string;
  environment: Record<string, string | undefined>;
  /** How this program is started: the adapter needs it to be built, and starts nothing for a read. */
  launcher: { exec: string; args: string[] };
  platform: string;
  now?: () => number;
  /** What the manager's acting tools stand on; without it they answer `not_ready`. */
  acting?: ActingPorts;
}

/** The parts of the project that `manager_start_task` and `manager_stop_agent` act through. */
export interface ActingPorts {
  /** `LocalPipelineHost` fits both. */
  host: ManualStartHost & ManualStopHost;
  /** Opened at the first call: a manager that never acts opens nothing. */
  launcher(): Promise<
    Pick<WorkerLauncher, "preflight" | "start" | "statuses" | "stop" | "restart">
  >;
  /** The tracker; absent when tasks are off. */
  tasks?: TaskService;
  /** The `serve` block as it is now. */
  serve(): Promise<ManualServe>;
  dialog(): Promise<boolean>;
  root: string;
  worktreesDir?(): Promise<string | undefined>;
  version: string;
}

const WINDOWS = "agents do not run on Windows yet: kodel daemon starts none there";

/** How many bytes of an agent's output are read for the lines asked for. */
const LOG_BYTES_PER_LINE = 512;

const notReadyStart = (reason: string): StartTaskData => ({
  status: "refused",
  why: "not_ready",
  reason,
});

/** The task as a start stands on it, read from the tracker each time; a missing one is told apart. */
export async function readManualTask(tasks: TaskService, key: string): Promise<ManualTask> {
  let missing = false;
  const slot: CardSlot = await loadTask(
    {
      status: "on",
      source: {
        list: (i) => tasks.list(i),
        async get(i) {
          const answer = await tasks.get(i);
          if (!answer.ok && answer.code === "TASK_NOT_FOUND") missing = true;
          return answer;
        },
      },
    },
    key,
  );
  return missing ? { status: "missing" } : manualTaskOf(slot);
}

export function managerPorts(
  input: ManagerPortsInput,
): Pick<ManagerHost, "serveStatus" | "agents" | "agentLog" | "startTask" | "stopAgent"> {
  const windows = input.platform === "win32";
  const adapter = () =>
    pipesAdapter({ root: input.root, environment: input.environment, launcher: input.launcher });
  const caller: Caller = { name: "kodel-manager", version: input.acting?.version ?? "0" };
  return {
    async startTask(request) {
      const acting = input.acting;
      if (windows) return notReadyStart(WINDOWS);
      if (acting === undefined) return notReadyStart("this server cannot start a task here");
      const { tasks } = acting;
      if (tasks === undefined) return notReadyStart("tasks are off in this project");
      let launcher: Awaited<ReturnType<ActingPorts["launcher"]>>;
      let dialog: boolean;
      let worktreesDir: string | undefined;
      try {
        launcher = await acting.launcher();
        dialog = await acting.dialog();
        worktreesDir = await acting.worktreesDir?.();
      } catch (error) {
        return notReadyStart(error instanceof Error ? error.message : String(error));
      }
      // `by` and `via` are the path's: an agent through the manager, whatever the arguments say.
      const result = await startManual(
        {
          host: acting.host,
          launcher,
          readTask: (key) => readManualTask(tasks, key),
          serve: acting.serve,
          caller,
          dialog,
          root: acting.root,
          ...(worktreesDir === undefined ? {} : { worktreesDir }),
          ...(input.now === undefined ? {} : { now: input.now }),
        },
        {
          key: request.key,
          ...(request.pipeline === undefined ? {} : { pipeline: request.pipeline }),
          by: "agent",
          via: "manager",
          ...(request.parent === undefined ? {} : { parent: request.parent }),
          ...(request.instruction === undefined ? {} : { agentInstruction: request.instruction }),
          force: request.force,
        },
      );
      if (result.status === "started") {
        const { status: _s, ...rest } = result;
        return { status: "started", ...rest };
      }
      const { status: _s, ...rest } = result;
      return { status: "refused", ...rest };
    },

    async stopAgent(request): Promise<StopAgentData> {
      const acting = input.acting;
      const refused = (reason: string): StopAgentData => ({
        status: "refused",
        why: "not_ready",
        reason,
        run_id: request.run_id,
      });
      if (windows) return refused(WINDOWS);
      if (acting === undefined) return refused("this server cannot stop an agent here");
      let launcher: Awaited<ReturnType<ActingPorts["launcher"]>>;
      try {
        launcher = await acting.launcher();
      } catch (error) {
        return refused(error instanceof Error ? error.message : String(error));
      }
      const result = await stopRunAgent(
        { host: acting.host, launcher },
        {
          runId: request.run_id,
          by: "agent",
          ...(request.instruction === undefined ? {} : { instruction: request.instruction }),
        },
      );
      if (result.status === "stopped") {
        const { status: _s, ...rest } = result;
        return { status: "stopped", ...rest };
      }
      const { status: _s, ...rest } = result;
      return { status: "refused", ...rest };
    },

    async serveStatus() {
      if (windows) return { state: "off", reason: WINDOWS };
      let place: ReturnType<typeof servePlace>;
      try {
        place = servePlace({ base: resolveBase(input.environment), root: input.root });
      } catch (error) {
        return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
      }
      const status = await readServeStatus(place, (input.now ?? Date.now)());
      if (status.kind === "off" || status.kind === "unknown") {
        return { state: status.kind, reason: status.why };
      }
      const { record } = status;
      return {
        state: status.kind,
        pid: record.pid,
        started: new Date(record.started).toISOString(),
        ...(record.cycle_at === undefined
          ? {}
          : { last_cycle: new Date(record.cycle_at).toISOString() }),
        ...(record.reason === undefined ? {} : { reason: record.reason }),
      };
    },

    async agents() {
      if (windows) return { agents: [], reason: WINDOWS };
      const rows = await adapter().list();
      return {
        agents: rows.map((row) => {
          const worker = row.name === undefined ? undefined : workerRunOf(row.name);
          return {
            id: row.id,
            ...(row.name === undefined ? {} : { name: row.name }),
            state: stateLabel(row),
            ...(worker === undefined ? {} : { run_id: worker.runId }),
            ...(row.command === undefined ? {} : { command: row.command }),
          };
        }),
      };
    },

    async agentLog(id, lines) {
      if (windows) return { id, lines: [] };
      const sessions = adapter();
      const known = (await sessions.list()).find((row) => row.id === id || row.name === id);
      if (known === undefined) return undefined;
      const tail = await sessions.tail(known.id, lines * LOG_BYTES_PER_LINE, "both");
      const all = tail.text.replace(/\r/g, "").split("\n");
      if (all.at(-1) === "") all.pop();
      return {
        id: known.id,
        lines: all.slice(-lines),
        ...(tail.complete && all.length <= lines ? {} : { truncated: true }),
      };
    },
  };
}

export interface SessionPortsInput {
  platform: string;
  /** The sessions started by hand in this project (`web/workers.ts`); opened at the first call. Absent: none here. */
  workers?: () => Promise<WorkerSessions>;
  /** The tracker; absent when tasks are off. */
  tasks?: TaskService;
}

/** The first message of a session opened on a task, as the window writes it (`sessionText` of the page). */
export function taskSessionText(key: string, task: { text: string }): string {
  return `Work on task ${key}: ${task.text}`;
}

/**
 * The manager's tools of the sessions started by hand (the Worker mode): through the same functions as the page's
 * routes, so a session a manager opens is one like any other. Who started it is the path's (an agent, through the
 * manager), never an argument; and nothing here confirms engine settings that differ from the commit.
 */
export function managerSessionPorts(
  input: SessionPortsInput,
): Pick<ManagerHost, "sessions" | "sessionFeed" | "sessionStart" | "sessionSend" | "sessionStop"> {
  const off =
    input.platform === "win32"
      ? WINDOWS
      : input.workers === undefined
        ? "this server cannot reach the sessions of this project"
        : undefined;
  const open = async (): Promise<WorkerSessions | string> => {
    if (off !== undefined || input.workers === undefined) return off ?? "no sessions here";
    try {
      return await input.workers();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const notReady = (wid: string, reason: string): SessionActData => ({
    status: "refused",
    why: "not_ready",
    reason,
    wid,
  });
  const actOf = (wid: string, done: WorkerAct): SessionActData =>
    done.ok
      ? { status: "done", wid }
      : { status: "refused", why: done.code, reason: done.reason, wid };
  return {
    async sessions(request) {
      const workers = await open();
      if (typeof workers === "string") return { sessions: [], reason: workers };
      return {
        sessions: (await workers.records()).map(({ view, parent }) => ({
          wid: view.wid,
          name: view.name,
          ...(view.task === undefined ? {} : { task: view.task }),
          ...(view.engine === undefined ? {} : { engine: view.engine }),
          state: view.state,
          title: view.title,
          branch: view.branch,
          ...(view.shared ? { shared: true } : {}),
          started_at: new Date(view.started_at).toISOString(),
          last_at: new Date(view.last_at).toISOString(),
          ...(request.parent !== undefined && parent === request.parent ? { yours: true } : {}),
        })),
      };
    },

    async sessionFeed(wid) {
      const workers = await open();
      if (typeof workers === "string") return undefined;
      const found = await workers.feed(wid);
      if (found === undefined) return undefined;
      return { wid, name: found.view.name, state: found.view.state, events: found.events };
    },

    async sessionStart(request): Promise<SessionStartData> {
      const refused = (why: string, reason: string): SessionStartData => ({
        status: "refused",
        why,
        reason,
      });
      const workers = await open();
      if (typeof workers === "string") return refused("not_ready", workers);
      let text = request.text;
      if (text === undefined) {
        const key = request.task;
        if (key === undefined) return refused("bad_request", "give a task or a text");
        if (input.tasks === undefined) return refused("refused", "this project keeps no tasks");
        const task = await readManualTask(input.tasks, key);
        if (task.status === "missing") return refused("not_found", `there is no task ${key}`);
        if (task.status === "failed") return refused("not_ready", task.message);
        text = taskSessionText(key, task);
      }
      const asked = {
        text,
        ...(request.task === undefined ? {} : { task: request.task }),
        ...(request.engine === undefined ? {} : { engine: request.engine }),
        branch: request.branch,
        ...(request.parent === undefined ? {} : { parent: request.parent }),
        startedBy: { by: "agent" as const, via: "manager" as const },
      };
      const checked = await workers.check(asked);
      if (!checked.ok) return refused(checked.code, checked.message);
      // What the page asks a person to confirm is never confirmed by an agent: the start is refused instead.
      if (checked.diffs.length > 0) {
        return {
          status: "refused",
          why: "confirm",
          reason: `the settings of ${checked.engine} in the engines block of the working copy are not the committed ones; a person confirms them by opening the session from the window, or commits them. An agent never confirms them, and never edits the config to get past this`,
          diffs: checked.diffs.map((diff) => ({ ...diff })),
        };
      }
      const result = await workers.start(asked, checked);
      if (!result.ok) return refused(result.code, result.message);
      const { worker } = result;
      return {
        status: "started",
        wid: worker.wid,
        name: worker.name,
        ...(worker.engine === undefined ? {} : { engine: worker.engine }),
        branch: worker.branch,
        ...(worker.task === undefined ? {} : { task: worker.task }),
        title: worker.title,
      };
    },

    async sessionSend(request) {
      const workers = await open();
      if (typeof workers === "string") return notReady(request.wid, workers);
      return actOf(request.wid, await workers.send(request.wid, request.text));
    },

    async sessionStop(request) {
      const workers = await open();
      if (typeof workers === "string") return notReady(request.wid, workers);
      return actOf(request.wid, await workers.stop(request.wid, "manager"));
    },
  };
}
