/**
 * Opens the tasks for the TUI, and builds the part of its options that reads them. The readers (`list`, `get`) cannot
 * write; the two writes are the comment writer, which calls only `update({key, comment})` and is reached only from the
 * confirmed comment input, and the creator, which calls only `create` and is reached only from the confirmed form of
 * a new task.
 */
import { openTaskService } from "@kodel-ai/local";
import { demoTaskCard, demoTasks } from "./demo-tasks";
import type { TuiOptions } from "./run";
import {
  type Answer,
  type CardSlot,
  createdKey,
  failure,
  loadTask,
  loadTasks,
  messageOf,
  type NewTaskInput,
  type TaskComment,
  type TaskPublisher,
  type TasksHandle,
  type TasksLoad,
  type TasksSource,
} from "./tasks-load";

/** The part of a `TaskService` the TUI uses: two reads, an update that is only ever given a comment, and `create`. */
type Service = TasksSource & {
  update(input: { key: string; comment: string }): Promise<Answer>;
  create(input: NewTaskInput): Promise<Answer>;
  /** A person's approval (`kodel task approve`); absent in a test's service, which then offers none. */
  approve?(input: { key: string; seen: string }): Promise<Answer>;
  /** A person's publish; absent in a test's service, which then offers none. */
  publish?(input: { key: string; to: string }): Promise<Answer>;
  sourceInfo?(): { name: string; create: string; capabilities: { moves?: boolean } }[];
};

/** The part of `openTaskService` the TUI uses; given in tests. */
type Open = (options: {
  storeRoot: string;
  env?: Record<string, string | undefined>;
}) => Promise<{ service: Service }>;

/**
 * The tasks of the project, or why they cannot be read. The service is opened once, so changed settings
 * are read when the TUI is started again.
 */
export async function openTasksForTui(
  storeRoot: string,
  open: Open = openTaskService,
  env?: Record<string, string | undefined>,
): Promise<TasksHandle> {
  try {
    const opened = await open({ storeRoot, ...(env === undefined ? {} : { env }) });
    const { service } = opened;
    return {
      status: "on",
      source: { list: (i) => service.list(i), get: (i) => service.get(i) },
      comment: async (key, text) => {
        const answer = await service.update({ key, comment: text });
        if (!answer.ok) throw failure(answer, "the comment could not be saved");
      },
      create: async (input) => {
        const answer = await service.create(input);
        if (!answer.ok) throw failure(answer, "the task could not be created");
        const key = createdKey(answer);
        if (key === undefined) throw new Error("the tracker answered a task without a key");
        return { key };
      },
      ...(service.approve === undefined
        ? {}
        : {
            approve: async (key: string, seen: string) => {
              const answer = await (service as Required<Pick<Service, "approve">>).approve({
                key,
                seen,
              });
              if (!answer.ok) throw failure(answer, "the task could not be approved");
            },
          }),
      ...(service.publish === undefined || service.sourceInfo === undefined
        ? {}
        : { publish: publisher(service as Required<Service>) }),
    };
  } catch (error) {
    return { status: "error", message: messageOf(error) };
  }
}

/** The person's publish of a task, and where a task may go: another source whose `create` is not `off`. */
function publisher(service: Required<Service>): TaskPublisher {
  return {
    async publish(key, to) {
      const answer: Record<string, unknown> = await service.publish({ key, to });
      if (!answer.ok) throw failure(answer as Answer, "the task could not be published");
      const key2 = createdKey(answer as Answer);
      if (key2 === undefined) throw new Error("the tracker answered a task without a key");
      const list = (value: unknown) =>
        Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
      return {
        key: key2,
        runs: list(answer.runs),
        left: list(answer.left),
        problems: list(answer.problems),
      };
    },
    targets(task) {
      if (task.state === "done" || task.moved_to !== undefined) return [];
      const sources = service.sourceInfo();
      const own = sources.find((s) => s.name === task.source);
      if (own === undefined || own.capabilities.moves !== true) return [];
      return sources.filter((s) => s !== own && s.create !== "off").map((s) => s.name);
    },
  };
}

/** The readers of tasks for `TuiOptions`: the sample ones for `--demo`, else the project's. */
export function tuiTaskOptions(
  from: "demo" | TasksHandle,
  now: number = Date.now(),
): Pick<
  TuiOptions,
  "loadTasks" | "loadTask" | "addTaskComment" | "createTask" | "publishTask" | "approveTask"
> {
  if (from === "demo") {
    // The sample comments live as long as this call: nothing is written anywhere.
    const added = new Map<string, TaskComment[]>();
    return {
      loadTasks: async (): Promise<TasksLoad> => demoTasks(),
      loadTask: async (key): Promise<CardSlot> => demoTaskCard(key, now, added.get(key)),
      addTaskComment: async (key, text) => {
        added.set(key, [
          ...(added.get(key) ?? []),
          { text, at: new Date(Date.now()).toISOString(), by: "you" },
        ]);
      },
    };
  }
  const comment = from.status === "on" ? from.comment : undefined;
  const create = from.status === "on" ? from.create : undefined;
  const publish = from.status === "on" ? from.publish : undefined;
  const approve = from.status === "on" ? from.approve : undefined;
  return {
    loadTasks: () => loadTasks(from),
    loadTask: (key) => loadTask(from, key),
    ...(comment === undefined ? {} : { addTaskComment: comment }),
    ...(create === undefined ? {} : { createTask: create }),
    ...(publish === undefined ? {} : { publishTask: (key, to) => publish.publish(key, to) }),
    ...(approve === undefined ? {} : { approveTask: approve }),
  };
}
