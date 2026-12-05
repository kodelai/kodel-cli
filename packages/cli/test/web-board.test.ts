import { describe, expect, test } from "bun:test";
import type { Session, TaskRow } from "@kodel-ai/node-client";
import {
  boardOf,
  type Card,
  cardNote,
  cardTone,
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
        sessions: [
          {
            ...run("r", "waiting", 1, "T-1"),
            need: "approve",
            step: "approve",
            decisions: [{ kind: "gate", node: "review", prompt: "", command: "" }],
          },
        ],
        tasks: [task("T-2", "todo", { waitsForApproval: true }), task("T-3", "todo")],
      },
    ]);
    const [gate] = board.waiting;
    const [approval] = board.backlog;
    const [queued] = board.queue;
    if (!gate || !approval || !queued) throw new Error("missing cards");
    expect(taskOfCard(gate)).toBe("T-1");
    expect(cardNote(gate)).toBe("waiting for you · review");
    expect(cardNote(approval)).toBe("needs approval");
    expect(cardNote(queued)).toBe("queued");
  });

  test("run_feed_a_waiting_run_says_it_waits_for_you_at_its_step_not_the_need_twice", () => {
    const card = (over: Partial<Session>): Card => ({
      kind: "run",
      project: "p",
      run: { ...run("r", "waiting", 1), ...over },
      column: "waiting",
    });
    // The engine's word for a gate is the session's `step`; the gate's slug comes from what waits.
    const gate = card({
      need: "approve",
      step: "approve",
      headline: "Step «plan-approval» waits for your decision",
    });
    expect(cardNote(gate)).toBe("waiting for you · plan-approval");
    expect(cardNote(card({ need: "approve", step: "approve" }))).toBe("waiting for you");
    expect(
      cardNote(
        card({
          need: "paused",
          step: "paused",
          decisions: [{ kind: "pause", node: "impl", prompt: "", command: "" }],
        }),
      ),
    ).toBe("paused · impl");
    expect(cardNote(card({ need: "pipeline_edit", step: "pipeline edit" }))).toBe(
      "pipeline change",
    );
  });

  test("run_feed_green_is_only_for_a_run_that_passed", () => {
    const board = boardOf([
      {
        id: "p",
        serve: false,
        sessions: [
          run("r-done", "done", 3),
          { ...run("r-cancel", "canceled", 2), step: "canceled" },
          run("r-fail", "failed", 1),
        ],
      },
    ]);
    const tone = (id: string) => {
      const c = [...board.done, ...board.waiting].find((x) => x.kind === "run" && x.run.id === id);
      if (!c) throw new Error(id);
      return cardTone(c);
    };
    expect([tone("r-done"), tone("r-cancel"), tone("r-fail")]).toEqual([
      "done",
      "canceled",
      "failed",
    ]);
  });
});
