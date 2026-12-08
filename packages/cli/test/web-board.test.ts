import { describe, expect, test } from "bun:test";
import {
  type AutostartView,
  type Session,
  type TaskRow,
  waitsForPerson,
} from "@kodel-ai/node-client";
import {
  BOARD_COLUMN,
  boardOf,
  type Card,
  cardError,
  cardNote,
  cardNoteHint,
  cardTitle,
  cardTone,
  DONE_SHOWN,
  pauseLine,
  queueHead,
  taskOfCard,
  whenText,
} from "@kodel-ai/ui/board-model";

/** The node starts what it holds. */
const ON: AutostartView = { on: true, setting: true };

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
        autostart: ON,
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
    // T-7 is done with no run: a card of its own, after the run (its source said no time).
    expect(ids(board.done)).toEqual(["r-done", "T-7"]);
    // A task a run works on is its run's card; one whose run ended is open again.
    expect(ids(board.queue)).toEqual(["T-4"]);
    expect(ids(board.backlog)).toEqual(["T-3", "T-5", "T-6"]);
  });

  test("e2e_board_a_run_card_carries_its_tasks_title_and_a_canceled_task_is_one_card", () => {
    const board = boardOf([
      {
        id: "shop",
        sessions: [
          {
            ...run("r-gh", "running", 10, "GH-3"),
            title: "a-coupon-is-refused-on-its-last-valid-da",
          },
          run("r-cn1", "canceled", 5, "TASK-CNCC"),
          run("r-cn2", "canceled", 8, "TASK-CNCC"),
          run("r-old", "canceled", 3),
        ],
        tasks: [
          task("GH-3", "progress", { title: "A coupon is refused on its last valid day" }),
          task("TASK-CNCC", "todo", { waitsForApproval: true }),
        ],
      },
    ]);
    // The run of a tracker's task is headed by the task's title, not its branch's slug.
    const gh = board.running[0];
    expect(gh === undefined ? "" : cardTitle(gh)).toBe("A coupon is refused on its last valid day");
    // The task is open again after its canceled runs: one card, the task's, which says so.
    expect(ids(board.done)).toEqual(["r-old"]);
    expect(ids(board.backlog)).toEqual(["TASK-CNCC"]);
    const cncc = board.backlog[0];
    expect(cncc === undefined ? "" : cardNote(cncc)).toBe(
      "waits for your approval · last run canceled",
    );
  });

  test("board_a_node_that_says_nothing_of_autostart_queues_nothing", () => {
    const board = boardOf([{ id: "p", sessions: [], tasks: [task("T-1", "todo")] }]);
    expect(ids(board.queue)).toEqual([]);
    expect(ids(board.backlog)).toEqual(["T-1"]);
  });

  test("board_tasks_off_shows_only_runs", () => {
    const board = boardOf([{ id: "p", autostart: ON, sessions: [run("r", "running", 1)] }]);
    expect(ids(board.running)).toEqual(["r"]);
    expect(board.backlog).toEqual([]);
  });

  test("e2e_ux_11_a_task_done_in_its_tracker_with_no_run_is_in_done_and_the_column_stays_bounded", () => {
    const sessions = [run("r-1", "done", 50, "T-RUN"), run("r-2", "done", 10)];
    const closed = Array.from({ length: DONE_SHOWN }, (_, i) =>
      task(`C-${i}`, "done", { status: "closed", changedAt: 100 + i }),
    );
    const board = boardOf([
      {
        id: "p",
        sessions,
        tasks: [
          // A run of it stands for it: one card, the run's.
          task("T-RUN", "done", { changedAt: 999 }),
          task("T-OLD", "done", { changedAt: 1 }),
          ...closed,
        ],
      },
    ]);
    expect(board.done).toHaveLength(DONE_SHOWN);
    // Newest first, tasks by when they last changed and runs by when they started: the oldest fall off.
    expect(ids(board.done).slice(0, 2)).toEqual([`C-${DONE_SHOWN - 1}`, `C-${DONE_SHOWN - 2}`]);
    expect(ids(board.done)).not.toContain("T-RUN");
    expect(ids(board.done)).not.toContain("T-OLD");
    expect(ids(board.done)).not.toContain("r-2");
    const one = board.done[0];
    expect(one === undefined ? "" : cardNote(one)).toBe("closed · no run");
    expect(one === undefined ? "" : cardTone(one)).toBe("done");
  });

  test("board_done_is_the_newest_few", () => {
    const sessions = Array.from({ length: DONE_SHOWN + 5 }, (_, i) => run(`r${i}`, "done", i));
    const done = boardOf([{ id: "p", sessions }]).done;
    expect(done).toHaveLength(DONE_SHOWN);
    expect(ids(done)[0]).toBe(`r${DONE_SHOWN + 4}`);
  });

  test("board_cards_name_their_task_and_where_they_stand", () => {
    const board = boardOf([
      {
        id: "p",
        autostart: ON,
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
    expect(cardNote(approval)).toBe("waits for your approval");
    expect(cardNote(queued)).toBe("queued");
  });

  test("e2e_left_8_a_task_that_waits_for_approval_says_it_in_the_windows_words_and_how", () => {
    const board = boardOf([
      {
        id: "p",
        sessions: [],
        tasks: [task("T-2", "todo", { waitsForApproval: true }), task("T-3", "todo")],
      },
    ]);
    const [approval, other] = board.backlog;
    if (!approval || !other) throw new Error("missing cards");
    expect(cardNote(approval)).not.toContain("task approve");
    expect(cardNoteHint(approval)).toContain("kodel task approve T-2");
    expect(cardNoteHint(approval)).toContain("Start runs it now");
    expect(cardNoteHint(other)).toBeUndefined();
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
        autostart: ON,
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
    const failed = boardOf([{ id: "p", autostart: ON, sessions: [run("r-f", "failed", 1)] }])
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

describe("zdxq the queue says why it does not start", () => {
  const tasks = [task("T-1", "todo"), task("T-2", "todo")];

  test("zdxq_the_queue_is_the_node_s_and_a_ready_task_it_left_out_says_no_rule", () => {
    const board = boardOf([{ id: "p", autostart: { ...ON, queue: ["T-2"] }, sessions: [], tasks }]);
    expect(ids(board.queue)).toEqual(["T-2"]);
    const [left] = board.backlog;
    if (!left) throw new Error("no card");
    expect(cardNote(left)).toBe("no rule starts it");
  });

  test("zdxq_a_stopped_queue_marks_its_cards_short", () => {
    const pause = { by: "laptop", at: 1 };
    const note = (autostart: AutostartView) => {
      const [card] = boardOf([{ id: "p", autostart, sessions: [], tasks }]).queue;
      return card === undefined ? undefined : cardNote(card);
    };
    expect(note({ on: false, setting: true, paused: pause, why: "paused" })).toBe("paused");
    expect(note({ on: false, setting: true, node_paused: pause, why: "paused" })).toBe("paused");
    expect(note({ on: false, setting: false, why: "off" })).toBe("autostart off");
    const full = { workers: 2, max_workers: 2, runs: 1, max_runs: 3 };
    expect(note({ ...ON, full })).toBe("waits for a place");
    expect(note({ on: false, setting: true, why: "no pipeline loads: dev.yaml: bad" })).toBe(
      "stopped",
    );
  });

  test("zdxq_the_head_of_the_queue_says_who_paused_it_and_what_start_resumes", () => {
    const pause = { by: "laptop", at: 1 };
    const one = (autostart: AutostartView) =>
      queueHead([{ id: "p", autostart, sessions: [] }], false);
    // The project's own pause: Start resumes the project.
    expect(one({ on: false, setting: true, paused: pause, why: "x" })).toEqual({
      target: { scope: "project", project: "p" },
      paused: true,
      pause,
    });
    // The node's pause holds every project: Start resumes the node, on the board of one project too.
    expect(one({ on: false, setting: true, node_paused: pause, why: "x" })).toMatchObject({
      target: { scope: "node" },
      paused: true,
      pause,
    });
    // The setting is the node's file: no button, the line says where.
    expect(one({ on: false, setting: false, why: "x" })).toMatchObject({
      paused: true,
      line: "autostart is off in the node's settings",
    });
    expect(one({ on: false, setting: false, why: "x" }).target).toBeUndefined();
    // Dead workers: Start lifts it as it lifts a pause.
    const dead = "3 workers in a row ended outside a wait; the node starts nothing more";
    expect(one({ on: false, setting: true, why: dead })).toMatchObject({
      paused: true,
      line: dead,
    });
    // The limits.
    expect(one({ ...ON, full: { workers: 2, max_workers: 2, runs: 1, max_runs: 3 } }).line).toBe(
      "limit reached: 2 of 2 agents at work",
    );
    // Every project: the node's button, and the projects that do not start, by name.
    const all = queueHead(
      [
        { id: "a", autostart: { on: false, setting: true, paused: pause, why: "x" }, sessions: [] },
        { id: "b", autostart: ON, sessions: [] },
      ],
      true,
    );
    expect(all).toMatchObject({
      target: { scope: "node" },
      paused: false,
      line: "a: paused",
    });
  });

  test("e2e_ux_20_a_pause_is_not_named_by_who_made_it", () => {
    const pause = { by: "e2e playwright", at: Date.UTC(2026, 11, 7, 20, 37) };
    const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
    expect(pauseLine(false, pause, clock)).toBe("Paused · 20:37");
    expect(pauseLine(true, pause, clock)).toBe("Node paused · 20:37");
    // Every project's board: a paused project says only that.
    const all = queueHead(
      [
        { id: "a", autostart: { on: false, setting: true, paused: pause, why: "x" }, sessions: [] },
        {
          id: "b",
          autostart: { on: false, setting: true, why: "no pipeline loads" },
          sessions: [],
        },
      ],
      true,
    );
    expect(all.detail).toBe("a: paused\nb: no pipeline loads");
    expect(JSON.stringify(all)).not.toContain("e2e playwright");
  });

  test("e2e_board_every_project_lists_why_each_queue_waits_and_which_one_start_lifts", () => {
    const pause = { by: "laptop", at: 1 };
    const all = queueHead(
      [
        { id: "a", autostart: { on: false, setting: true, paused: pause, why: "x" }, sessions: [] },
        {
          id: "b",
          autostart: { on: false, setting: true, why: "no pipeline loads" },
          sessions: [],
        },
        { id: "c", autostart: ON, sessions: [] },
      ],
      true,
    );
    // The node's button pauses every project; the paused one is listed with its own Start.
    expect(all).toMatchObject({
      target: { scope: "node" },
      paused: false,
      line: "2 projects do not start",
      projects: [
        { id: "a", why: "paused", paused: true },
        { id: "b", why: "no pipeline loads", paused: false },
      ],
    });
  });
});

describe("the queue's reasons", () => {
  test("e2e_left_6_reason_lines_wrap_instead_of_being_cut", async () => {
    const css = await Bun.file(new URL("../../ui/src/app.css", import.meta.url)).text();
    for (const sel of [".ws-qhead > span", ".ws-qmore", ".ws-qlist li > span"]) {
      const at = css.indexOf(`${sel} {`);
      const rule = css.slice(at, css.indexOf("}", at));
      expect(at).toBeGreaterThan(-1);
      expect(rule).not.toContain("nowrap");
      expect(rule).not.toContain("ellipsis");
    }
  });
});

describe("runs of one task", () => {
  test("e2e_left_9_cards_of_runs_of_one_task_say_when_each_ran", () => {
    const t1 = new Date(2026, 11, 6, 9, 5).getTime();
    const t2 = new Date(2026, 11, 7, 21, 4).getTime();
    const board = boardOf([
      {
        id: "p",
        sessions: [
          run("a", "canceled", t1, "GH-2"),
          run("b", "canceled", t2, "GH-2"),
          run("c", "done", t2, "T-9"),
        ],
        tasks: [task("GH-2", "done"), task("T-9", "done")],
      },
    ]);
    const notes = board.done.map((c) => cardNote(c));
    expect(notes).toHaveLength(3);
    const [b, , a] = board.done.map((c) => cardNote(c));
    expect(a).toMatch(/^canceled · Dec 6, 09:05$/);
    expect(b).toMatch(/^canceled · (Dec 7, )?21:04$/);
    // A run alone on the board for its task says no time.
    expect(notes).toContain("done");
    expect(whenText(t2, t2 + 60_000)).toBe("21:04");
  });
});

describe("the board beside the run's window", () => {
  const rule = (css: string, sel: string) => {
    const at = css.indexOf(`${sel} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };

  test("e2e_left_5_columns_narrow_with_the_room_and_nothing_paints_over_a_neighbour", async () => {
    const css = await Bun.file(new URL("../../ui/src/app.css", import.meta.url)).text();
    expect(BOARD_COLUMN).toBe("minmax(112px, 260px)");
    expect(rule(css, ".ws-board")).not.toContain("max-content");
    expect(rule(css, ".ws-board")).toContain("minmax(112px, 260px)");
    expect(rule(css, ".ws-col")).toContain("min-width: 0");
    expect(rule(css, ".ws-col > *")).toContain("max-width: 100%");
    expect(rule(css, ".ws-cacts")).toContain("flex-wrap: wrap");
    expect(rule(css, ".ws-cfoot")).toContain("flex-wrap: wrap");
  });
});
