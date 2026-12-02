import { describe, expect, test } from "bun:test";
import type { Session, TaskRow } from "@kodel-ai/node-client";
import {
  boardOf,
  type Card,
  cardNote,
  DONE_SHOWN,
  taskFromText,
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

const ids = (cards: Card[]) =>
  cards.map((c) => (c.kind === "task" ? c.task.key : c.run.id));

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

  test("board_text_of_a_new_session_makes_a_task", () => {
    expect(taskFromText("  ")).toBeUndefined();
    expect(taskFromText("Fix it")).toEqual({ title: "Fix it" });
    expect(taskFromText("Fix it\n\nThe login times out.\n")).toEqual({
      title: "Fix it",
      body: "The login times out.",
    });
  });
});
