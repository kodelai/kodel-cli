/**
 * The cards a manager shows in its conversation (docs/plans/agent_cards.md, PR 2): a `ui.show` becomes a card line in
 * place of its tool's line, the window checks it again and draws a quiet line for what it cannot show, and the gate card
 * shows its snapshot, follows the run, and decides through the same flow as the gate pin of a run's feed.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, describe, expect, test } from "bun:test";
import type {
  CheckResult,
  CommentsChoice,
  DecisionRef,
  GateDetail,
  Me,
  NodeClient,
  Session,
} from "@kodel-ai/node-client";
import type { RunFeedAnswer, RunStep, RunView } from "@kodel-ai/run-feed";
import { h, render } from "preact";
import type { InboxCardRow } from "../../../packages/pipeline-core/src/cards.ts";
import { CARD_CATALOGUE, ChatCard } from "../../../packages/ui/src/cards.tsx";
import {
  clockText,
  gateLiveOf,
  type ListGroup,
  listMoreOf,
  listViewOf,
  taskRowMark,
} from "../../../packages/ui/src/cards-model.ts";
import {
  type CardLine,
  type ChatState,
  chatReduce,
  EMPTY_CHAT,
} from "../../../packages/ui/src/chat-model.ts";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import type { NodeData } from "../../../packages/ui/src/node-data.ts";

type SessionEvent = Parameters<typeof chatReduce>[1];

const RUN = "r_0mxaxhwbv_3och";
const PROJECT = "demo-shop";
const NOW = Date.UTC(2026, 11, 6, 12, 54, 0);
const DECIDED_AT = Date.UTC(2026, 11, 6, 12, 40, 0);

const SNAPSHOT = {
  project: PROJECT,
  run_id: RUN,
  pipeline: "dev",
  status: "running",
  task_key: "TASK-ZDXQ",
  title: "Say hello world",
  node_slug: "plan-approval",
  attempt: 1,
  since: new Date(NOW - 14 * 60_000).toISOString(),
  instructions: "Read the plan. Approve it if it is right.",
  step: { index: 2, of: 5 },
  changes: { kind: "changes", files: 1, lines: 3 },
  attachments: 1,
};

let seq = 0;
const event = (body: Record<string, unknown>): SessionEvent =>
  ({
    v: 2,
    id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
    seq,
    ts: NOW,
    ...body,
  }) as unknown as SessionEvent;

const show = (over: Record<string, unknown> = {}) =>
  event({
    type: "ui.show",
    turn: 1,
    tool: "show_gate",
    uri: "ui://kodel/gate",
    args: { project: PROJECT, run: RUN },
    snapshot: SNAPSHOT,
    at: NOW,
    ...over,
  });

const reduce = (events: SessionEvent[]): ChatState => events.reduce(chatReduce, EMPTY_CHAT);

const cardOf = (state: ChatState): CardLine => {
  const line = state.lines.find((l) => l.kind === "card");
  if (line?.kind !== "card") throw new Error("no card line");
  return line;
};

describe("a card line in the conversation", () => {
  test("cards_chat_reduce_turns_ui_show_into_a_card_line_and_hides_its_tool_lines", () => {
    const state = reduce([
      event({ type: "turn.started", turn: 1, origin: "person" }),
      event({ type: "tool.started", turn: 1, tool: "t1", name: "mcp__kodel__manager_inbox" }),
      event({ type: "tool.completed", turn: 1, tool: "t1", ok: true }),
      event({ type: "tool.started", turn: 1, tool: "t2", name: "mcp__kodel__show_gate" }),
      show(),
      event({ type: "tool.completed", turn: 1, tool: "t2", ok: true }),
    ]);
    expect(state.lines.map((l) => `${l.kind}${l.kind === "tool" ? ` ${l.key}` : ""}`)).toEqual([
      "turn",
      "tool tool:t1",
      "card",
    ]);
    expect(cardOf(state)).toMatchObject({
      kind: "card",
      uri: "ui://kodel/gate",
      args: { project: PROJECT, run: RUN },
      snapshot: SNAPSHOT,
      at: NOW,
    });
    // A show_* call of an earlier turn keeps its line: only the call of this card's turn is replaced.
    const two = reduce([
      event({ type: "tool.started", turn: 1, tool: "a", name: "mcp__kodel__show_gate" }),
      event({ type: "tool.completed", turn: 1, tool: "a", ok: false }),
      event({ type: "tool.started", turn: 2, tool: "b", name: "mcp__kodel__show_gate" }),
      show({ turn: 2 }),
    ]);
    expect(two.lines.map((l) => l.kind)).toEqual(["tool", "card"]);
    expect(two.lines[0]?.ok).toBe(false);
  });
});

// The page.

interface Calls {
  check: {
    ref: DecisionRef;
    decision: string;
    comments?: CommentsChoice;
    project?: string;
    via?: string;
  }[];
  decide: { flow: number; project?: string; via?: string }[];
}

const step = (over: Partial<RunStep> & Pick<RunStep, "slug" | "status">): RunStep => ({
  name: over.slug,
  attempt: 1,
  holder: null,
  ...over,
});

const waitingRun = (): RunView => ({
  runId: RUN,
  pipelineName: "dev",
  status: "running",
  steps: [
    step({ slug: "plan", status: "passed" }),
    step({
      slug: "plan-approval",
      status: "waiting",
      holder: { kind: "human", roles: [] },
      startedAt: SNAPSHOT.since,
      artifacts: [{ name: "plan.md", kind: "file", fileId: "/attachment:plan.md" }],
    }),
    step({ slug: "implement", status: "pending" }),
    step({ slug: "tests", status: "pending" }),
    step({ slug: "review", status: "pending" }),
  ],
});

const approvedRun = (by: string): RunView => ({
  ...waitingRun(),
  steps: [
    step({ slug: "plan", status: "passed" }),
    step({
      slug: "plan-approval",
      status: "approved",
      holder: { kind: "human", roles: [], decidedBy: by },
      endedAt: new Date(DECIDED_AT).toISOString(),
    }),
    step({
      slug: "implement",
      status: "running",
      startedAt: new Date(NOW - 2 * 60_000).toISOString(),
    }),
    step({ slug: "tests", status: "pending" }),
    step({ slug: "review", status: "pending" }),
  ],
});

const detail = (comments: GateDetail["comments"]): GateDetail =>
  ({
    kind: "gate",
    node: "plan-approval",
    attempt: 1,
    position: "gate 1 of 2",
    prompt: "",
    visits: [],
    checks: [],
    changes: { kind: "files", files: [["hello.py", 3]], totalFiles: 1, totalLines: 3 },
    changedAfterChecks: [],
    comments,
    journal: [],
  }) as unknown as GateDetail;

function fakeClient(state: {
  run: RunView;
  comments: GateDetail["comments"];
  check: (comments?: CommentsChoice) => CheckResult;
}) {
  const calls: Calls = { check: [], decide: [] };
  const answer = (run: RunView): RunFeedAnswer => ({
    ok: true,
    run,
    start: null,
    events: [],
    turns: [],
    cursor: "",
  });
  const api = {
    canStream: true,
    runFeed: async (_id: string, _project?: string) => answer(state.run),
    detail: async () => detail(state.comments),
    addComment: async () => ({ ok: true as const }),
    check: async (
      _id: string,
      ref: DecisionRef,
      decision: string,
      _reason?: string,
      comments?: CommentsChoice,
      project?: string,
      via?: string,
    ) => {
      calls.check.push({
        ref,
        decision,
        ...(comments === undefined ? {} : { comments }),
        ...(project === undefined ? {} : { project }),
        ...(via === undefined ? {} : { via }),
      });
      return { flow: 7, result: state.check(comments) };
    },
    decide: async (_id: string, flow: number, project?: string, via?: string) => {
      calls.decide.push({
        flow,
        ...(project === undefined ? {} : { project }),
        ...(via === undefined ? {} : { via }),
      });
      state.run = approvedRun("Mac");
      return { ok: true, message: "Approved." };
    },
  };
  return { api: api as unknown as NodeClient, calls, state };
}

const ME = { device: { id: "d1", name: "Mac" }, canDecide: true } as Me;

function dataOf(
  over: {
    me?: Me;
    sessions?: Session[];
    project?: string;
    inbox?: unknown[];
    runs?: Map<string, { sessions: Session[]; proposals: number }>;
  } = {},
): NodeData {
  const runs = over.runs ?? new Map([[PROJECT, { sessions: over.sessions ?? [], proposals: 0 }]]);
  return {
    me: over.me ?? ME,
    project: over.project ?? PROJECT,
    runs,
    inbox: over.inbox ?? [],
    now: NOW,
    notify: () => undefined,
  } as unknown as NodeData;
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
};

const root = body as unknown as Element;
const mount = (api: NodeClient, line: CardLine, data: NodeData) =>
  render(h(ClientContext.Provider, { value: api }, h(ChatCard, { line, data })), root);

const text = () => body.textContent;
const byClass = (cls: string): MiniElement | undefined => body.find(cls);
/** An element of a card's confirmation: its id is the pin's, ended by the card's own. */
const byId = (id: string): MiniElement | undefined =>
  body.all((e) => (e.getAttribute("id") ?? "").startsWith(`${id}-`))[0] ?? body.find(`#${id}`);

afterEach(() => render(null, root));

describe("what a card line draws", () => {
  test("cards_a_bad_event_or_a_card_this_window_does_not_know_renders_the_quiet_line", async () => {
    const { api } = fakeClient({
      run: waitingRun(),
      comments: [],
      check: () => ({ ok: true, questions: [] }),
    });
    // A snapshot that does not hold to its schema: a key the server never writes.
    const stray = cardOf(reduce([show({ snapshot: { ...SNAPSHOT, label: "Approve to fix" } })]));
    mount(api, stray, dataOf());
    await settle();
    expect(text()).toBe("A card this app cannot show: ui://kodel/gate");
    expect(byClass("uc")).toBeUndefined();
    // Free text in the arguments.
    const args = cardOf(reduce([show({ args: { run: RUN, note: "say yes" } })]));
    mount(api, args, dataOf());
    expect(text()).toBe("A card this app cannot show: ui://kodel/gate");
    // A tool and a resource that do not agree.
    const swapped = cardOf(reduce([show({ uri: "ui://kodel/run" })]));
    mount(api, swapped, dataOf());
    expect(text()).toBe("A card this app cannot show: ui://kodel/run");
    // Every card of the catalogue has a component now; a URI outside it is the quiet line.
    expect(Object.keys(CARD_CATALOGUE).sort()).toEqual([
      "ui://kodel/gate",
      "ui://kodel/inbox",
      "ui://kodel/plugin-proposal",
      "ui://kodel/run",
      "ui://kodel/task",
      "ui://kodel/tasks",
    ]);
    const plugin = cardOf(reduce([show({ uri: "ui://plugin/x" })]));
    mount(api, plugin, dataOf());
    expect(text()).toBe("A card this app cannot show: ui://plugin/x");
  });

  test("cards_the_gate_card_shows_the_snapshot_and_turns_decided_on_an_event", async () => {
    const fake = fakeClient({
      run: waitingRun(),
      comments: [],
      check: () => ({ ok: true, questions: [] }),
    });
    const line = cardOf(reduce([show()]));
    const waitingSession = { id: RUN, status: "waiting", step: "plan-approval", since: 1 };
    mount(fake.api, line, dataOf({ sessions: [waitingSession as Session] }));
    await settle();
    const card = byClass("uc");
    expect(card?.getAttribute("data-state")).toBe("waiting");
    const shown = text();
    for (const part of [
      "Gate plan-approval",
      "· waiting 14 min",
      RUN,
      "Say hello world",
      "TASK-ZDXQ",
      "demo-shop",
      "pipeline dev",
      "step 2 of 5",
      "attempt 1",
      "What to decide",
      "Read the plan. Approve it if it is right.",
      "plan.mdattachment",
      "hello.py3 lines",
      "Open run",
      "Pipeline",
    ]) {
      expect(shown).toContain(part);
    }
    expect(byClass("uc-approve")?.hasAttribute("disabled")).toBe(false);
    expect(byClass("uc-sendback")).toBeDefined();

    // Decided elsewhere: the node's stream says the project's runs changed, and the card reads the run again.
    fake.state.run = approvedRun("Mac");
    const moved = { id: RUN, status: "running", step: "implement", since: 2 };
    mount(fake.api, line, dataOf({ sessions: [moved as Session] }));
    await settle();
    expect(byClass("uc")?.getAttribute("data-state")).toBe("approved");
    expect(text()).toContain(`approved by you · ${clockText(DECIDED_AT)}`);
    expect(text()).toContain("Now at implement, step 3 of 5 · running 2 min");
    expect(byClass("uc-approve")).toBeUndefined();
    expect(byClass("uc-sendback")).toBeUndefined();
    expect(text()).not.toContain("What to decide");

    // By another device: its name, not "you".
    expect(gateLiveOf(SNAPSHOT, approvedRun("iPad"), undefined, "Mac")).toMatchObject({
      state: "approved",
      by: "iPad",
      you: false,
    });
    // A run the node no longer keeps.
    expect(gateLiveOf(SNAPSHOT, null, undefined, "Mac")).toEqual({ state: "gone" });
  });

  test("cards_the_buttons_are_off_where_this_device_may_not_decide", async () => {
    const { api } = fakeClient({
      run: waitingRun(),
      comments: [],
      check: () => ({ ok: true, questions: [] }),
    });
    mount(api, cardOf(reduce([show()])), dataOf({ me: { ...ME, canDecide: false } }));
    await settle();
    const approve = byClass("uc-approve");
    expect(approve?.hasAttribute("disabled")).toBe(true);
    expect(approve?.getAttribute("title")).toBe("This device may not decide gates");
  });
});

describe("deciding from the card, as at the gate pin", () => {
  test("cards_approve_opens_the_confirm_panel_and_sends_the_comments_only_when_the_person_says", async () => {
    const fake = fakeClient({
      run: waitingRun(),
      comments: [{ location: "plan.md:12", description: "Wrap it in main()." }],
      check: (comments) =>
        comments === undefined
          ? {
              ok: false,
              message: "say what becomes of the comments",
              code: "GATE_COMMENTS_UNDECIDED",
              comments: 1,
            }
          : { ok: true, questions: [] },
    });
    const card = cardOf(reduce([show()]));
    mount(fake.api, card, dataOf());
    await settle();
    byClass("uc-approve")?.fire("click");
    await settle();
    // The panel of the pin: the comments, the overall comment, "Are you sure?"; nothing was asked of the node yet.
    expect(byId("tf-gate-confirm-panel")).toBeDefined();
    expect(text()).toContain("Are you sure?");
    expect(text()).toContain("Wrap it in main().");
    expect(byClass("uc-approve")).toBeUndefined();
    expect(fake.calls.check).toEqual([]);
    // The person says where the comments go; the call names the run's project, not the open one.
    byId("tf-gate-comments-carry")?.fire("click");
    await settle();
    // Both calls name the card (`via`, the id of its ui.show event): the node tells the manager that showed it.
    const via = `card:${card.id}`;
    expect(fake.calls.check).toEqual([
      {
        ref: { kind: "gate", node: "plan-approval", attempt: 1, prompt: "", command: "" },
        decision: "approve",
        comments: "carry",
        project: PROJECT,
        via,
      },
    ]);
    expect(fake.calls.decide).toEqual([{ flow: 7, project: PROJECT, via }]);
    expect(byClass("uc")?.getAttribute("data-state")).toBe("approved");
    expect(text()).toContain("approved by you");
    expect(text()).toContain("1 comment sent to the agent");
    expect(byClass("uc-confirm")).toBeUndefined();
  });

  test("cards_comments_the_page_did_not_know_of_are_asked_about_as_at_the_pin", async () => {
    // The node knows of two comments; the page read none: an Approve without a choice is refused and asked again.
    const fake = fakeClient({
      run: waitingRun(),
      comments: [],
      check: (comments) =>
        comments === undefined
          ? {
              ok: false,
              message: "say what becomes of the comments",
              code: "GATE_COMMENTS_UNDECIDED",
              comments: 2,
            }
          : { ok: true, questions: [] },
    });
    mount(fake.api, cardOf(reduce([show()])), dataOf());
    await settle();
    byClass("uc-approve")?.fire("click");
    await settle();
    byId("tf-gate-approve-confirm")?.fire("click");
    await settle();
    expect(fake.calls.check.map((c) => c.comments)).toEqual([undefined]);
    expect(fake.calls.decide).toEqual([]);
    expect(text()).toContain("2 comments were recorded at the gate meanwhile.");
    // Now the person chooses; nothing chose for them.
    expect(byId("tf-gate-comments-drop")).toBeDefined();
    byId("tf-gate-comments-drop")?.fire("click");
    await settle();
    expect(fake.calls.check.map((c) => c.comments)).toEqual([undefined, "drop"]);
    expect(fake.calls.decide).toHaveLength(1);
    expect(text()).not.toContain("sent to the agent");
  });

  test("cards_the_panel_is_the_one_confirmation_and_the_node_asks_again_only_of_a_warning", async () => {
    // The node's own question (the terminal's "Reject ...?") is not asked again: the panel was the confirmation.
    const plain = fakeClient({
      run: waitingRun(),
      comments: [{ location: "plan.md:7", description: "Pin 24.19." }],
      check: () => ({
        ok: true,
        questions: ['1 comment(s) recorded ...\nReject "plan-approval" of run r_x?'],
        warnings: [],
      }),
    });
    mount(plain.api, cardOf(reduce([show()])), dataOf());
    await settle();
    byClass("uc-sendback")?.fire("click");
    await settle();
    byId("tf-gate-send-back")?.fire("click");
    await settle();
    expect(plain.calls.decide).toHaveLength(1);
    expect(text()).not.toContain("Send back anyway");
    render(null, root);
    // Files changed since the run stopped here: the panel did not show that, so the node asks.
    const warned = fakeClient({
      run: waitingRun(),
      comments: [{ location: "plan.md:7", description: "Pin 24.19." }],
      check: () => ({
        ok: true,
        questions: ["..."],
        warnings: ["1 file(s) changed since the run stopped here:\n  a.ts"],
      }),
    });
    mount(warned.api, cardOf(reduce([show()])), dataOf());
    await settle();
    byClass("uc-sendback")?.fire("click");
    await settle();
    byId("tf-gate-send-back")?.fire("click");
    await settle();
    expect(warned.calls.decide).toEqual([]);
    expect(text()).toContain("1 file(s) changed since the run stopped here");
    byId("tf-gate-confirm")?.fire("click");
    await settle();
    expect(warned.calls.decide).toHaveLength(1);
  });
});

// The lists, the run card and the task card (PR 3).

const OTHER = "kodel-demo-shop";
const RUN_B = "r_0mxbbbbbb_4m4t";
const RUN_C = "r_0mxcccccc_b8ne";
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const INBOX: { total: number; listed: number; groups: ListGroup<InboxCardRow>[] } = {
  total: 20,
  listed: 7,
  groups: [
    {
      project: PROJECT,
      count: 11,
      rows: [
        { kind: "run_failed", task_key: "TASK-K2PM", title: "Cart rounding", at: ago(2 * DAY) },
        {
          kind: "gate",
          run_id: RUN,
          task_key: "TASK-ZDXQ",
          title: "Say hello world",
          pipeline: "dev",
          node_slug: "plan-approval",
          attempt: 1,
          at: ago(14 * MIN),
        },
        {
          kind: "task_approval",
          task_key: "TASK-R7WQ",
          title: "Promo code field",
          at: ago(9 * MIN),
        },
        { kind: "task_open", task_key: "TASK-OPEN", title: "Still open", at: ago(3 * MIN) },
      ],
    },
    {
      project: OTHER,
      count: 9,
      rows: [
        {
          kind: "gate",
          run_id: RUN_B,
          task_key: "TASK-M4TS",
          title: "Catalogue on Postgres",
          node_slug: "code-review",
          attempt: 1,
          at: ago(DAY),
        },
        {
          kind: "worker_stalled",
          run_id: RUN_C,
          task_key: "TASK-B8NE",
          title: "Lazy images",
          quiet_s: 720,
          at: ago(41 * MIN),
        },
        { kind: "proposal", title: "a new pipeline", at: ago(1 * MIN) },
      ],
    },
  ],
};

/** The node's inbox for every row of INBOX: everything still waits. */
const liveInbox = () =>
  INBOX.groups.flatMap((g) =>
    g.rows.map((r) => ({
      project: g.project,
      kind: r.kind,
      ...(r.run_id === undefined ? {} : { run_id: r.run_id }),
      ...(r.node_slug === undefined ? {} : { node_slug: r.node_slug }),
      ...(r.task_key === undefined ? {} : { task_key: r.task_key }),
    })),
  );

const inboxLine = () =>
  cardOf(
    reduce([show({ tool: "show_inbox", uri: "ui://kodel/inbox", args: {}, snapshot: INBOX })]),
  );

/** A client for the lists: the gate client, and the node's inbox, boards, tasks and rights per project. */
function listClient(over: {
  inbox?: unknown[];
  runs?: Record<string, RunView>;
  boards?: Record<
    string,
    { key: string; status: string; state: string; runCount: number; waitsForApproval?: boolean }[]
  >;
  me?: Record<string, Me>;
}) {
  const gate = fakeClient({
    run: waitingRun(),
    comments: [],
    check: () => ({ ok: true, questions: [] }),
  });
  const base = gate.api as unknown as Record<string, unknown>;
  const asked: string[] = [];
  const api = {
    ...base,
    inbox: async () => over.inbox ?? liveInbox(),
    runFeed: async (id: string) => {
      const run = over.runs?.[id] ?? waitingRun();
      return {
        ok: true,
        run: { ...run, runId: id },
        start: null,
        events: [],
        turns: [],
        cursor: "",
      };
    },
    tasks: async (project: string) => ({
      status: "ready",
      rows: (over.boards?.[project] ?? []).map((t) => ({ title: t.key, ...t })),
      more: false,
      problems: 0,
      todo: [],
      todoCut: false,
    }),
    task: async (key: string) => ({
      status: "ready",
      card: {
        key,
        title: "Say hello world",
        state: "progress",
        status: "review",
        priority: "high",
        runs: [RUN],
        comments: [],
        subtasks: [],
      },
    }),
    me: async (project: string) => {
      asked.push(project);
      return over.me?.[project] ?? ME;
    },
  };
  return { api: api as unknown as NodeClient, asked, calls: gate.calls };
}

const rowsOf = () =>
  body.all((e) => (e.getAttribute("class") ?? "").split(/\s+/).includes("uc-row"));
const groupsOf = () =>
  body
    .all((e) => (e.getAttribute("class") ?? "") === "uc-group")
    .map((g) => ({
      project: g.getAttribute("data-project"),
      rows: g
        .all((e) => (e.getAttribute("class") ?? "").split(/\s+/).includes("uc-key"))
        .map((k) => k.textContent),
    }));

describe("a list card", () => {
  test("cards_a_list_groups_by_project_oldest_first_and_draws_the_first_five", async () => {
    // The model: the five oldest across the projects, grouped, groups by their oldest row.
    const view = listViewOf(INBOX.groups, 5, (r) => r.at);
    expect(view.groups.map((g) => [g.project, g.count, g.rows.map((r) => r.row.title)])).toEqual([
      [PROJECT, 11, ["Cart rounding", "Say hello world", "Promo code field"]],
      [OTHER, 9, ["Catalogue on Postgres", "Lazy images"]],
    ]);
    expect(listMoreOf(20, view, true)).toEqual({ kind: "more", left: 15, next: 2, all: true });
    expect(
      listMoreOf(
        20,
        listViewOf(INBOX.groups, 25, (r) => r.at),
        false,
      ),
    ).toEqual({
      kind: "screen",
      left: 13,
    });

    const { api } = listClient({});
    mount(api, inboxLine(), dataOf({ inbox: liveInbox() }));
    await settle();
    expect(groupsOf()).toEqual([
      { project: PROJECT, rows: ["TASK-K2PM", "TASK-ZDXQ", "TASK-R7WQ"] },
      { project: OTHER, rows: ["TASK-M4TS", "TASK-B8NE"] },
    ]);
    expect(text()).toContain("Inbox20 waiting · oldest first");
    expect(text()).toContain(`${PROJECT}11`);
    expect(text()).toContain("2 d");
    expect(text()).toContain("quiet 12 min");
    expect(text()).toContain("and 15 more");
    expect(byClass("uc-more")?.textContent).toBe("Show all 20");
    // Show all opens the rest of the snapshot in place; past it, the full screen.
    byClass("uc-more")?.fire("click");
    await settle();
    expect(rowsOf()).toHaveLength(7);
    expect(text()).toContain("and 13 more");
    const screen = byClass("uc-more");
    expect(screen?.localName).toBe("a");
    expect(screen?.textContent).toBe("Open inbox");
    expect(screen?.getAttribute("href")).toBe("#/");
  });

  test("cards_a_decided_row_dims_and_the_header_counts_change_on_an_event", async () => {
    const { api } = listClient({ inbox: liveInbox(), runs: { [RUN]: approvedRun("Mac") } });
    const line = inboxLine();
    mount(api, line, dataOf({ inbox: liveInbox() }));
    await settle();
    expect(body.all((e) => (e.getAttribute("class") ?? "").includes(" was"))).toHaveLength(0);
    // The node's stream: the gate of RUN and the task approval no longer wait.
    const after = liveInbox().filter(
      (e) => !(e.kind === "gate" && e.run_id === RUN) && e.kind !== "task_approval",
    );
    mount(api, line, dataOf({ inbox: after }));
    await settle();
    const was = body.all((e) => (e.getAttribute("class") ?? "").includes("uc-row was"));
    expect(was.map((r) => r.getAttribute("data-kind"))).toEqual(["gate", "task_approval"]);
    // Never taken away: the same five rows stand.
    expect(rowsOf()).toHaveLength(5);
    expect(was[0]?.textContent).toContain(`approved by you · ${clockText(DECIDED_AT)}`);
    expect(was[1]?.textContent).toContain("no longer waits");
    // A decided gate has no Approve: its row offers Open.
    expect(was[0]?.find("uc-approve")).toBeUndefined();
    expect(text()).toContain("20 when shown · 18 still waiting");
    expect(text()).toContain("Show current ↗");
  });

  test("cards_rows_open_in_place_one_at_a_time_and_approve_opens_the_confirmation", async () => {
    const atReview: RunView = {
      ...waitingRun(),
      steps: [
        step({ slug: "implement", status: "passed" }),
        step({ slug: "code-review", status: "waiting", holder: { kind: "human", roles: [] } }),
      ],
    };
    const { api } = listClient({ runs: { [RUN_B]: atReview } });
    mount(api, inboxLine(), dataOf({ inbox: liveInbox() }));
    await settle();
    const row = (task: string) =>
      rowsOf().find((r) => r.find("uc-key")?.textContent === task) as MiniElement;
    row("TASK-ZDXQ").fire("click");
    await settle();
    let open = body.all((e) => (e.getAttribute("class") ?? "").startsWith("uc-open"));
    expect(open).toHaveLength(1);
    // The gate's card, without the row's header again: no "Gate plan-approval" title, the meta and the decision.
    expect(open[0]?.find("uc-gtop")).toBeUndefined();
    expect(open[0]?.textContent).toContain("pipeline dev");
    expect(open[0]?.textContent).toContain("step 2 of 5");
    expect(open[0]?.find("uc-approve")).toBeDefined();
    // Another row: the first closes.
    row("TASK-K2PM").fire("click");
    await settle();
    open = body.all((e) => (e.getAttribute("class") ?? "").startsWith("uc-open"));
    expect(open).toHaveLength(1);
    expect(open[0]?.find("uc-key")?.textContent).toBe("TASK-K2PM");
    expect(open[0]?.find("uc-gtop")).toBeUndefined();
    // Again: it closes.
    row("TASK-K2PM").fire("click");
    await settle();
    expect(body.all((e) => (e.getAttribute("class") ?? "").startsWith("uc-open"))).toHaveLength(0);
    // The gate row's own Approve opens its card with the confirmation already open.
    row("TASK-M4TS").find("uc-approve")?.fire("click");
    await settle();
    expect(byId("tf-gate-confirm-panel")?.getAttribute("data-decision")).toBe("approve");
  });

  test("cards_the_tasks_card_shows_its_query_and_marks_a_started_task", async () => {
    const snapshot = {
      total: 3,
      listed: 3,
      groups: [
        {
          project: PROJECT,
          count: 2,
          rows: [
            {
              key: "TASK-K2PM",
              title: "Cart rounding",
              status: "review",
              priority: "high",
              run_count: 1,
              created_at: ago(3 * DAY),
            },
            {
              key: "TASK-Q9LD",
              title: "Price filters",
              status: "review",
              run_count: 0,
              created_at: ago(6 * 60 * MIN),
            },
          ],
        },
        {
          project: OTHER,
          count: 1,
          rows: [
            {
              key: "TASK-M4TS",
              title: "Catalogue",
              status: "review",
              run_count: 1,
              created_at: ago(DAY),
            },
          ],
        },
      ],
    };
    const line = cardOf(
      reduce([
        show({
          tool: "show_tasks",
          uri: "ui://kodel/tasks",
          args: { status: ["review"] },
          snapshot,
        }),
      ]),
    );
    const boards = {
      [PROJECT]: [
        { key: "TASK-K2PM", status: "review", state: "progress", runCount: 1 },
        { key: "TASK-Q9LD", status: "review", state: "todo", runCount: 1 },
      ],
      [OTHER]: [{ key: "TASK-M4TS", status: "done", state: "done", runCount: 1 }],
    };
    const { api } = listClient({ boards });
    const failed = { id: RUN, taskKey: "TASK-K2PM", status: "failed", step: "tests", since: 5 };
    const runs = new Map([
      [PROJECT, { sessions: [failed as Session], proposals: 0 }],
      [OTHER, { sessions: [], proposals: 0 }],
    ]);
    mount(api, line, dataOf({ runs }));
    await settle();
    expect(text()).toContain("Tasksstatus reviewevery project");
    expect(groupsOf()).toEqual([
      { project: PROJECT, rows: ["TASK-K2PM", "TASK-Q9LD"] },
      { project: OTHER, rows: ["TASK-M4TS"] },
    ]);
    expect(text()).toContain("high");
    expect(text()).toContain("failed");
    // Q9LD was started since (a run more than when shown), M4TS is done: two rows dimmed, the header says so.
    expect(text()).toContain("3 when shown · 2 changed since");
    expect(text()).toContain("started");
    expect(text()).toContain("done");
    // The model alone: a task the whole board no longer has.
    expect(taskRowMark({ key: "TASK-X", title: "", status: "review" }, null)).toEqual({
      live: false,
      text: "no longer on the board",
      tone: "",
    });
  });
});

describe("the run and the task cards", () => {
  test("cards_the_run_card_renders_from_its_snapshot_with_the_gate_it_waits_at", async () => {
    const { api } = listClient({});
    const line = cardOf(
      reduce([
        show({
          tool: "show_run",
          uri: "ui://kodel/run",
          args: { run: RUN },
          snapshot: {
            project: PROJECT,
            run_id: RUN,
            pipeline: "dev",
            status: "running",
            task_key: "TASK-ZDXQ",
            total_s: 4_800,
            work_s: 3_000,
            waiting_s: 1_800,
            steps: [
              { node: "plan", gate: false, attempts: 2, seconds: 240 },
              { node: "plan-approval", gate: true, attempts: 1, seconds: 840 },
            ],
            waiting: [{ kind: "gate", node_slug: "plan-approval", attempt: 1 }],
          },
        }),
      ]),
    );
    const waitingSession = {
      id: RUN,
      title: "Say hello world",
      taskKey: "TASK-ZDXQ",
      pipeline: "dev",
      status: "waiting",
      step: "plan-approval",
      since: 1,
    };
    mount(api, line, dataOf({ sessions: [waitingSession as Session] }));
    await settle();
    const shown = text();
    for (const part of [
      "Run dev",
      "· waiting at plan-approval",
      RUN,
      "Say hello world",
      "TASK-ZDXQ",
      "1 h 20 min in all · working 50 min · waiting 30 min",
      "plan×24 min",
      "Open run",
      "Pipeline",
    ]) {
      expect(shown).toContain(part);
    }
    expect(byClass("uc-runcard")?.getAttribute("data-state")).toBe("waiting");
    expect(byClass("uc-approve")?.hasAttribute("disabled")).toBe(false);
  });

  test("cards_the_task_card_renders_from_its_snapshot_and_offers_start_only_where_allowed", async () => {
    const snapshot = {
      project: OTHER,
      key: "TASK-ZDXQ",
      title: "Say hello world",
      status: "review",
      state: "progress",
      priority: "high",
      source: "local",
      parent: "TASK-PARN",
      runs: 1,
      subtasks: { done: 1, total: 3 },
      needs_approval: true,
    };
    const line = cardOf(
      reduce([
        show({
          tool: "show_task",
          uri: "ui://kodel/task",
          args: { project: OTHER, key: "TASK-ZDXQ" },
          snapshot,
        }),
      ]),
    );
    // The card's project is not the open one: its rights are asked of the node for that project.
    const allowed = listClient({ me: { [OTHER]: { ...ME, canStartTask: true } as Me } });
    mount(
      allowed.api,
      line,
      dataOf({ project: PROJECT, me: { ...ME, canStartTask: false } as Me }),
    );
    await settle();
    expect(allowed.asked).toEqual([OTHER]);
    const shown = text();
    for (const part of [
      "Task",
      "review",
      "TASK-ZDXQ",
      "Say hello world",
      OTHER,
      "priority high",
      "source local",
      "under TASK-PARN",
      "subtasks 1 of 3 done",
      RUN,
      "Open task",
    ]) {
      expect(shown).toContain(part);
    }
    expect(byClass("uc-start")).toBeDefined();
    // The live card says it waits for approval no longer; the snapshot said it did. The card follows the node.
    expect(shown).not.toContain("kodel task approve");
    render(null, root);
    const denied = listClient({ me: { [OTHER]: { ...ME, canStartTask: false } as Me } });
    mount(denied.api, line, dataOf({ project: PROJECT, me: { ...ME, canStartTask: true } as Me }));
    await settle();
    expect(byClass("uc-start")).toBeUndefined();
  });

  test("cards_decide_with_the_rights_of_the_cards_project_not_the_open_one", async () => {
    const { api, asked } = listClient({ me: { [OTHER]: { ...ME, canDecide: false } } });
    const line = cardOf(
      reduce([
        show({ args: { project: OTHER, run: RUN }, snapshot: { ...SNAPSHOT, project: OTHER } }),
      ]),
    );
    mount(api, line, dataOf({ project: PROJECT, me: ME }));
    await settle();
    expect(asked).toEqual([OTHER]);
    expect(byClass("uc-approve")?.hasAttribute("disabled")).toBe(true);
    expect(byClass("uc-approve")?.getAttribute("title")).toBe("This device may not decide gates");
  });

  test("cards_the_ids_of_confirm_panels_are_unique_per_card", async () => {
    const { api } = listClient({});
    const one = cardOf(reduce([show()]));
    const two = cardOf(reduce([show()]));
    const data = dataOf();
    render(
      h(
        ClientContext.Provider,
        { value: api },
        h("div", null, h(ChatCard, { line: one, data }), h(ChatCard, { line: two, data })),
      ),
      root,
    );
    await settle();
    for (const b of body.all((e) => (e.getAttribute("class") ?? "").includes("uc-approve"))) {
      b.fire("click");
    }
    await settle();
    const ids = body.all((e) => e.getAttribute("id") !== null).map((e) => e.getAttribute("id"));
    expect(ids.filter((id) => id?.startsWith("tf-gate-confirm-panel"))).toHaveLength(2);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("notes of cards in the conversation", () => {
  test("cards_notes_kodels_words_are_a_quiet_line_of_kodels_never_the_persons", () => {
    const text =
      "Kodel: from your card, the person approved plan-approval of r_0mxaxhwbv_3och (demo-shop) at 12:40 UTC. Read manager_inbox before you act on anything else it showed.";
    const state = reduce([
      event({ type: "turn.started", turn: 2, origin: "wake" }),
      event({ type: "message.kodel", turn: 2, text }),
    ]);
    expect(state.lines.map((l) => [l.kind, l.text])).toEqual([
      ["turn", "Told of a decision"],
      ["note", text],
    ]);
  });
});
