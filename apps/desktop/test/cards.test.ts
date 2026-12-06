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
import { CARD_CATALOGUE, ChatCard } from "../../../packages/ui/src/cards.tsx";
import { clockText, gateLiveOf } from "../../../packages/ui/src/cards-model.ts";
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

function dataOf(over: { me?: Me; sessions?: Session[] } = {}): NodeData {
  const runs = new Map([[PROJECT, { sessions: over.sessions ?? [], proposals: 0 }]]);
  return {
    me: over.me ?? ME,
    runs,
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
const byId = (id: string): MiniElement | undefined => body.find(`#${id}`);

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
    // A valid card this window has no component for yet.
    expect(CARD_CATALOGUE["ui://kodel/run"]).toBeUndefined();
    const run = cardOf(
      reduce([
        show({
          tool: "show_run",
          uri: "ui://kodel/run",
          args: { run: RUN },
          snapshot: {
            project: PROJECT,
            run_id: RUN,
            status: "running",
            total_s: 60,
            work_s: 50,
            waiting_s: 10,
            steps: [],
            waiting: [],
          },
        }),
      ]),
    );
    mount(api, run, dataOf());
    expect(text()).toBe("A card this app cannot show: ui://kodel/run");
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
