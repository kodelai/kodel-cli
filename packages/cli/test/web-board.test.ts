import { describe, expect, test } from "bun:test";
import { type Session, type TaskRow, waitsForPerson } from "@kodel-ai/node-client";
import {
  boardOf,
  type Card,
  cardError,
  cardNote,
  DONE_SHOWN,
  taskOfCard,
} from "@kodel-ai/ui/board-model";

const run = (id: string, status: Session["status"], since: number, taskKey?: string): Session => ({
  id,
  title: id,
  pipeline: "dev",
  status,
  step: "impl",
  since,
  steps: [],
  log: [],
  ...(taskKey === undefined ? {} : { taskKey }),
});

const task = (key: string, state: TaskRow["state"], extra: Partial<TaskRow> = {}): TaskRow => ({
  key,
  title: key,
  state,
  status: state,
  runCount: 0,
  ...extra,
});

const ids = (cards: Card[]) => cards.map((c) => (c.kind === "task" ? c.task.key : c.run.id));

describe("board the columns of the home", () => {
  test("board_tasks_and_runs_land_in_their_columns", () => {
    const board = boardOf([
      {
        id: "etude",
        serve: true,
        sessions: [
          run("r-run", "running", 10, "T-1"),
          run("r-gate", "waiting", 20, "T-2"),
          run("r-fail", "failed", 5),
          run("r-done", "done", 30, "T-3"),
        ],
        tasks: [
          task("T-1", "progress"),
          task("T-2", "progress"),
          task("T-3", "progress"),
          task("T-4", "todo"),
          task("T-5", "todo", { waitsForApproval: true }),
          task("T-6", "todo", { blockedBy: ["T-4"] }),
          task("T-7", "done"),
        ],
      },
    ]);
    expect(ids(board.running)).toEqual(["r-run"]);
    // What waits the longest first.
    expect(ids(board.waiting)).toEqual(["r-fail", "r-gate"]);
    expect(ids(board.done)).toEqual(["r-done"]);
    // A task a run works on is its run's card; one whose run ended is open again.
    expect(ids(board.queue)).toEqual(["T-4"]);
    expect(ids(board.backlog)).toEqual(["T-3", "T-5", "T-6"]);
  });

  test("board_without_serve_nothing_is_queued", () => {
    const board = boardOf([{ id: "p", serve: false, sessions: [], tasks: [task("T-1", "todo")] }]);
    expect(ids(board.queue)).toEqual([]);
    expect(ids(board.backlog)).toEqual(["T-1"]);
  });

  test("board_tasks_off_shows_only_runs", () => {
    const board = boardOf([{ id: "p", serve: true, sessions: [run("r", "running", 1)] }]);
    expect(ids(board.running)).toEqual(["r"]);
    expect(board.backlog).toEqual([]);
  });

  test("board_done_is_the_newest_few", () => {
    const sessions = Array.from({ length: DONE_SHOWN + 5 }, (_, i) => run(`r${i}`, "done", i));
    const done = boardOf([{ id: "p", serve: false, sessions }]).done;
    expect(done).toHaveLength(DONE_SHOWN);
    expect(ids(done)[0]).toBe(`r${DONE_SHOWN + 4}`);
  });

  test("board_cards_name_their_task_and_where_they_stand", () => {
    const board = boardOf([
      {
        id: "p",
        serve: true,
        sessions: [{ ...run("r", "waiting", 1, "T-1"), need: "approve", step: "review" }],
        tasks: [task("T-2", "todo", { waitsForApproval: true }), task("T-3", "todo")],
      },
    ]);
    const [gate] = board.waiting;
    const [approval] = board.backlog;
    const [queued] = board.queue;
    if (!gate || !approval || !queued) throw new Error("missing cards");
    expect(taskOfCard(gate)).toBe("T-1");
    expect(cardNote(gate)).toBe("approve · review");
    expect(cardNote(approval)).toBe("needs approval");
    expect(cardNote(queued)).toBe("queued");
  });

  test("task_zdxq_a_run_whose_agent_exited_waits_for_me_as_an_error", () => {
    const dead: Session = {
      ...run("r-dead", "running", 3, "T-1"),
      step: "plan",
      agentExited: {
        agent: "kw-r-dead",
        label: "exited (1)",
        code: 1,
        line: "claude said: error: unknown option '--permission-prompts'",
      },
    };
    const board = boardOf([
      {
        id: "p",
        serve: false,
        sessions: [dead, run("r-run", "running", 4, "T-2"), run("r-gate", "waiting", 5)],
        tasks: [task("T-1", "progress"), task("T-2", "progress")],
      },
    ]);
    expect(ids(board.running)).toEqual(["r-run"]);
    expect(ids(board.waiting)).toEqual(["r-dead", "r-gate"]);
    // Its task is its run's card, not open again in the backlog.
    expect(ids(board.backlog)).toEqual([]);
    const [card, gate] = board.waiting;
    if (!card || !gate) throw new Error("missing cards");
    expect(cardNote(card)).toBe(
      "agent exited (1): claude said: error: unknown option '--permission-prompts'",
    );
    expect(cardError(card)).toBe(true);
    expect(cardError(gate)).toBe(false);
    const lost: Card = {
      kind: "run",
      project: "p",
      column: "waiting",
      run: { ...dead, agentExited: { agent: "a", label: "lost" } },
    };
    expect(cardNote(lost)).toBe("agent lost");
    // A failed run is drawn as an error too; a run at work is not.
    const failed = boardOf([{ id: "p", serve: false, sessions: [run("r-f", "failed", 1)] }])
      .waiting[0];
    if (!failed) throw new Error("missing card");
    expect(cardError(failed)).toBe(true);
    // It counts as waiting for the person, as a gate does.
    expect(
      [dead, run("r-run", "running", 4), run("r-gate", "waiting", 5)]
        .filter(waitsForPerson)
        .map((s) => s.id),
    ).toEqual(["r-dead", "r-gate"]);
  });
});
