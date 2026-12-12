// The review of a gate (packages/ui/src/review-model.ts), done in the windows of the run's files: a selection mapped to
// the lines of the source, the quote it keeps, the comments' list, the drafts, what Approve and Send back send, and the
// fake node receiving it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createNodeClient, type WebDiffRow } from "@kodel-ai/node-client";
import { pendingGate, type RunStep, type RunView } from "@kodel-ai/run-feed";
import { readDraft, writeDraft } from "@kodel-ai/ui/draft-store";
import {
  addComment,
  approvalComments,
  attachmentsSinceOf,
  canSendBack,
  commentSinceOf,
  commentsOfFile,
  commentsQuestion,
  descriptionOf,
  diffItemsOf,
  dropComment,
  EMPTY_REVIEW,
  editComment,
  gateCommentsOf,
  isEmptyReview,
  isWholeGate,
  linesOf,
  locationOf,
  markdownBlocksOf,
  markSent,
  narrowSpan,
  outgoingOf,
  parseDescription,
  placeLabel,
  placeOf,
  popupOf,
  QUOTE_MAX,
  quoteOf,
  type ReviewDraft,
  type ReviewFiles,
  reasonWith,
  removalOf,
  reviewArtifactsOf,
  reviewDraftKey,
  reviewFilesOf,
  type SpanNode,
  selectionSpan,
  sendDrafted,
  spanOfNode,
  touches,
  wholeGateComment,
} from "@kodel-ai/ui/review-model";
import { hashOf, targetOf, workHash } from "@kodel-ai/ui/workspace-model";
import { FAKE_PLAN, FAKE_PLAN_KEY, FAKE_PLAN_PATH, fakeRunFeed } from "./fake-feed.ts";
import { type FakeNode, setFakeNode, startFakeNode } from "./fake-node.ts";

const row = (kind: WebDiffRow["kind"], text: string, old?: number, now?: number): WebDiffRow => ({
  kind,
  ...(old === undefined ? {} : { old }),
  ...(now === undefined ? {} : { new: now }),
  segs: [{ text }],
});

const draftWith = (...cs: Parameters<typeof addComment>[1][]): ReviewDraft =>
  cs.reduce(addComment, EMPTY_REVIEW);

/** A part of the view as the viewer draws it: an element with the lines it stands for, and a text node in it. */
function part(attrs: Record<string, string>, parent: SpanNode | null = null): SpanNode {
  return { parentNode: parent, getAttribute: (name) => attrs[name] ?? null };
}
const textIn = (el: SpanNode): SpanNode => ({ parentNode: el });
const line = (n: number) => part({ "data-src-from": String(n), "data-src-to": String(n) });

describe("t_review a selection maps to the lines of the source", () => {
  test("t_review_source_a_selection_over_lines_covers_them_in_either_direction", () => {
    const [three, five] = [textIn(textIn(line(3))), textIn(line(5))];
    expect(selectionSpan(spanOfNode(three), spanOfNode(five))).toEqual({ from: 3, to: 5 });
    // Dragged upwards: the same lines.
    expect(selectionSpan(spanOfNode(five), spanOfNode(three))).toEqual({ from: 3, to: 5 });
  });

  test("t_review_a_single_word_is_its_line", () => {
    const word = textIn(line(12));
    expect(selectionSpan(spanOfNode(word), spanOfNode(word))).toEqual({ from: 12, to: 12 });
  });

  test("t_review_diff_a_deleted_line_adds_no_line_and_alone_the_comment_is_on_the_file", () => {
    const deleted = textIn(part({ class: "rv-row d-del" }));
    const added = textIn(line(7));
    expect(spanOfNode(deleted)).toBeUndefined();
    expect(selectionSpan(spanOfNode(deleted), spanOfNode(added))).toEqual({ from: 7, to: 7 });
    expect(selectionSpan(spanOfNode(deleted), spanOfNode(deleted))).toBeUndefined();
    expect(locationOf({ path: "src/cart.js" })).toBe("src/cart.js");
  });

  test("t_review_rendered_a_selection_across_blocks_spans_first_to_last_line", () => {
    const rows = FAKE_PLAN.split("\n").map((l, i) => row("add", l, undefined, i + 1));
    const blocks = markdownBlocksOf(linesOf(rows));
    const heading = blocks[0];
    // The last item of the list of "What changes" (an item is a block of its own).
    const list = blocks.find((b) => b.block.kind === "list" && b.from === 9);
    if (!heading || !list) throw new Error("expected the plan's blocks");
    const block = (b: { from: number; to: number }) =>
      part({ "data-src-from": String(b.from), "data-src-to": String(b.to) });
    // From the title into the list: the lines from the first block's first to the last block's last.
    const span = selectionSpan(
      spanOfNode(textIn(block(heading))),
      spanOfNode(textIn(textIn(block(list)))),
    );
    expect(span).toEqual({ from: 1, to: 9 });
    // Narrowing needs the quote on one line only; this one spans several.
    const lines = linesOf(rows);
    expect(
      narrowSpan(lines, span ?? { from: 0, to: 0 }, "Discount codes Add applyDiscount"),
    ).toEqual({
      from: 1,
      to: 9,
    });
  });

  test("t_review_rendered_a_word_of_a_list_item_is_that_items_line", () => {
    const lines = linesOf(FAKE_PLAN.split("\n").map((l, i) => row("add", l, undefined, i + 1)));
    // The list of "What changes" is lines 7-9; its items are drawn without their marks.
    expect(narrowSpan(lines, { from: 7, to: 9 }, "rounded")).toEqual({ from: 9, to: 9 });
    expect(narrowSpan(lines, { from: 7, to: 9 }, "SAVE10 takes 10%")).toEqual({ from: 7, to: 7 });
    // A word on several of its lines stays the whole block.
    expect(narrowSpan(lines, { from: 7, to: 9 }, "The")).toEqual({ from: 7, to: 9 });
  });

  test("t_review_a_selection_made_as_soon_as_the_text_shows_keeps_its_comment_button", () => {
    // The text drawn is the view's version (mode, read, lines). A popup is made over the version drawn at the
    // selection and shows while it stays; nothing clears it after the paint, so a selection made right after the
    // text shows keeps its button. A popup over a text no longer drawn shows no more.
    const drawn = "diff:rows:11";
    const button = { kind: "button", version: drawn };
    expect(popupOf(button, drawn)).toBe(button);
    expect(popupOf(button, "file:rows:11")).toBeUndefined();
    expect(popupOf({ kind: "button", version: "diff::0" }, drawn)).toBeUndefined();
    expect(popupOf(undefined, drawn)).toBeUndefined();
  });

  test("t_review_the_quote_is_the_selected_text_folded_and_cut", () => {
    expect(quoteOf("  rounded\n  to   cents ")).toBe("rounded to cents");
    const long = quoteOf("word ".repeat(200));
    expect(long.length).toBe(QUOTE_MAX);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("t_review the comments of a gate", () => {
  test("t_review_a_location_is_a_line_a_range_a_file_or_an_attachment_and_reads_back", () => {
    expect(locationOf({ path: "src/cart.js", from: 12, to: 12 })).toBe("src/cart.js:12");
    expect(locationOf({ path: "src/cart.js", from: 12, to: 15 })).toBe("src/cart.js:12-15");
    expect(locationOf({ path: "src/cart.js" })).toBe("src/cart.js");
    // An attachment as the engine names one: `attachment:<name>@<version>:<line>`.
    expect(locationOf({ path: "/attachment:plan.md@2", from: 3, to: 5 })).toBe(
      "attachment:plan.md@2:3-5",
    );
    for (const c of [
      { path: "src/cart.js", from: 12, to: 15 },
      { path: "src/cart.js", from: 4, to: 4 },
      { path: "src/cart.js" },
      { path: "/attachment:plan.md@2", from: 3, to: 5 },
    ]) {
      expect(placeOf(locationOf(c))).toEqual(c);
    }
    expect(placeLabel({ path: "/attachment:plan.md@1", from: 5, to: 7 })).toBe("plan.md:5-7");
    expect(placeLabel({ path: "/attachment:plan.md@2" })).toBe("plan.md");
  });

  test("t_review_the_quote_goes_in_the_description_the_agent_reads", () => {
    const c = { quote: "rounded to cents", text: " say how " };
    expect(descriptionOf(c)).toBe('"rounded to cents" — say how');
    expect(parseDescription(descriptionOf(c))).toEqual({
      quote: "rounded to cents",
      text: "say how",
    });
    expect(descriptionOf({ text: "more cases" })).toBe("more cases");
    expect(parseDescription("more cases")).toEqual({ text: "more cases" });
  });

  test("t_review_the_list_holds_the_recorded_then_the_drafts_and_a_sent_draft_once", () => {
    const d = markSent(
      draftWith(
        { id: "a", path: "src/cart.js", from: 10, to: 10, quote: "round", text: "later" },
        { id: "b", path: FAKE_PLAN_KEY, from: 9, to: 9, quote: "cents", text: "why?" },
        { id: "c", path: "src/cart.js", text: "  " },
        { id: "e", path: "src/cart.js", from: 2, to: 3, text: "split" },
      ),
      ["a"],
    );
    const recorded = [
      { location: "src/cart.js:10", description: '"round" — later' },
      { location: "test/cart.test.js", description: "more cases" },
    ];
    const list = gateCommentsOf(d, recorded);
    expect(list.map((c) => [c.key, placeLabel(c), c.quote, c.text, c.draft])).toEqual([
      ["n0", "src/cart.js:10", "round", "later", undefined],
      ["n1", "test/cart.test.js", undefined, "more cases", undefined],
      ["b", "plan.md:9", "cents", "why?", "b"],
      ["e", "src/cart.js:2-3", undefined, "split", "e"],
    ]);
    // A draft recorded by a decision that was not confirmed, before the node's list says so, is still shown.
    expect(gateCommentsOf(d, []).map((c) => c.key)).toEqual(["a", "b", "e"]);
    // A file's comments, in the order of their lines.
    expect(commentsOfFile(list, "src/cart.js").map((c) => c.key)).toEqual(["e", "n0"]);
    expect(touches({ from: 2, to: 3 }, { from: 3, to: 3 })).toBe(true);
    expect(touches({ from: 2, to: 3 }, { from: 4, to: 9 })).toBe(false);
    expect(touches({}, { from: 1, to: 99 })).toBe(false);
    expect(gateCommentsOf(undefined)).toEqual([]);
  });

  test("gate_answers_a_comment_on_the_whole_gate_opens_nothing_and_reads_back", () => {
    const c = wholeGateComment("  Q-3: take option C  ", "w");
    expect(c).toEqual({ id: "w", path: "(gate)", text: "Q-3: take option C" });
    expect(isWholeGate(c)).toBe(true);
    expect(placeLabel(c)).toBe("whole gate");
    // As the node records it, and as the agent writes it for an answer that is about no place.
    expect(outgoingOf(draftWith(c)).comments).toEqual([
      { id: "w", comment: { location: "(gate)", description: "Q-3: take option C" } },
    ]);
    const [back] = gateCommentsOf(undefined, [{ location: "(gate)", description: "Q-2: A" }]);
    expect(back && [placeLabel(back), isWholeGate(back)]).toEqual(["whole gate", true]);
    // A place of a file, or a file named so with lines, is not the whole gate.
    expect(isWholeGate({ path: "(gate)", from: 3 })).toBe(false);
    expect(isWholeGate({ path: "src/cart.js" })).toBe(false);
  });

  test("gate_answers_a_draft_is_taken_out_of_the_page_and_a_recorded_one_by_its_place", () => {
    const d = markSent(
      draftWith(
        { id: "a", path: "src/cart.js", text: "sent, not listed yet" },
        { id: "b", path: "(gate)", text: "a draft" },
      ),
      ["a"],
    );
    const list = gateCommentsOf(d, [
      { location: "attachment:plan.md@3:41-47", description: "Q-1: B" },
      { location: "(gate)", description: "Q-4: no" },
    ]);
    expect(list.map((c) => [c.key, removalOf(c)])).toEqual([
      ["n0", { recorded: 0 }],
      ["n1", { recorded: 1 }],
      // One this page sent that the node has not listed yet: nothing to take out until it does.
      ["a", undefined],
      ["b", { draft: "b" }],
    ]);
  });

  test("t_review_drafts_are_edited_and_deleted_until_sent_and_survive_a_reload", () => {
    let d = draftWith(
      { id: "a", path: "a.ts", from: 3, to: 4, quote: "total", text: "rename" },
      { id: "b", path: "a.ts", text: "split this file" },
    );
    d = editComment(d, "a", "rename it to sum");
    expect(d.comments[0]?.text).toBe("rename it to sum");
    d = markSent(d, ["a"]);
    // A comment recorded at the gate is not edited, deleted or sent again.
    expect(editComment(d, "a", "x").comments[0]?.text).toBe("rename it to sum");
    expect(dropComment(d, "a").comments).toHaveLength(2);
    expect(outgoingOf(d).comments.map((c) => c.id)).toEqual(["b"]);
    d = dropComment(d, "b");
    expect(d.comments.map((c) => c.id)).toEqual(["a"]);
    // The draft is kept in the page's storage under the gate's attempt, and an empty one is not kept.
    const key = reviewDraftKey("etude", "r-gate", "review", 1);
    expect(key).toBe("review:etude:r-gate:review:1");
    const store = new Map<string, string>();
    const local = globalThis as { localStorage?: unknown };
    const before = local.localStorage;
    local.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      writeDraft(key, d);
      expect(readDraft<ReviewDraft>(key)).toEqual(d);
      expect(isEmptyReview(EMPTY_REVIEW)).toBe(true);
      expect(isEmptyReview({ comments: [], overall: " x " })).toBe(false);
    } finally {
      local.localStorage = before;
    }
  });

  test("t_review_approve_and_send_back_send_the_comments_with_their_quotes_and_the_overall_as_reason", () => {
    const d: ReviewDraft = {
      ...draftWith(
        { id: "a", path: "src/cart.js", from: 7, to: 7, quote: "Math.round", text: " later " },
        { id: "b", path: FAKE_PLAN_KEY, from: 9, to: 11, text: "say why" },
        { id: "c", path: "test/cart.test.js", text: "more cases" },
        { id: "d", path: "src/cart.js", from: 1, to: 1, text: "   " },
      ),
      overall: "  Keep rounding to the caller. ",
    };
    const out = outgoingOf(d);
    expect(out.comments).toEqual([
      {
        id: "a",
        comment: { location: "src/cart.js:7", description: '"Math.round" — later' },
      },
      { id: "b", comment: { location: "attachment:plan.md@1:9-11", description: "say why" } },
      { id: "c", comment: { location: "test/cart.test.js", description: "more cases" } },
    ]);
    expect(out.reason).toBe("Keep rounding to the caller.");
    // Send back needs something said: the overall comment, a drafted comment or one recorded; Approve does not.
    expect(canSendBack(EMPTY_REVIEW)).toBe(false);
    expect(canSendBack(EMPTY_REVIEW, 1)).toBe(true);
    expect(canSendBack({ comments: [], overall: "no" })).toBe(true);
    expect(outgoingOf(EMPTY_REVIEW)).toEqual({ comments: [], reason: undefined });
    // A gate that records no comments: they go in the reason, one line each, as instructions.
    expect(
      reasonWith(
        "No.",
        [out.comments[0]?.comment].filter((c) => c !== undefined),
      ),
    ).toBe(
      'No.\n\nThe person\'s comments on this gate. Address every one:\n- src/cart.js:7: "Math.round" — later',
    );
    expect(reasonWith(undefined, [])).toBeUndefined();
  });

  test("t_review_no_severity_remains_in_a_comment_or_the_screens_that_make_one", () => {
    const out = outgoingOf(draftWith({ id: "a", path: "a.ts", from: 1, to: 1, text: "x" }));
    expect(Object.keys(out.comments[0]?.comment ?? {}).sort()).toEqual(["description", "location"]);
    const ui = join(import.meta.dir, "../../../packages/ui/src");
    for (const file of [
      "review-model.ts",
      "viewer.tsx",
      "file-window.tsx",
      "gate-draft.ts",
      "gate-comments.tsx",
      "task-feed.tsx",
    ]) {
      expect(readFileSync(join(ui, file), "utf8"), file).not.toMatch(/severity/i);
    }
    const handler = readFileSync(
      join(import.meta.dir, "../../../packages/cli/src/web/handler.ts"),
      "utf8",
    );
    const body = /const commentBody = z\.object\(\{[\s\S]*?\}\);/.exec(handler)?.[0] ?? "";
    expect(body).toContain("location");
    expect(body).not.toContain("severity");
  });
});

describe("t_approve_comments what an Approve asks about the gate's comments", () => {
  test("t_approve_comments_the_count_holds_the_recorded_and_the_drafted_not_sent", () => {
    const d = markSent(
      draftWith(
        { id: "a", path: "a.ts", from: 1, to: 1, text: "one" },
        { id: "b", path: "a.ts", text: "two" },
        { id: "c", path: "a.ts", text: "  " },
      ),
      ["a"],
    );
    // "a" is recorded already (counted by the node), "c" is empty: only "b" is a draft to send.
    expect(approvalComments(0, d)).toBe(1);
    expect(approvalComments(2, d)).toBe(3);
    expect(approvalComments(0, undefined)).toBe(0);
    expect(approvalComments(0, { ...EMPTY_REVIEW, overall: "fine" })).toBe(0);
  });

  test("t_approve_comments_the_question_names_how_many", () => {
    expect(commentsQuestion(1)).toBe("1 comment on this gate. What to do with it?");
    expect(commentsQuestion(3)).toBe("3 comments on this gate. What to do with them?");
  });
});

describe("run_feed what a review shows", () => {
  test("run_feed_the_files_since_the_gate_before_come_first_and_the_rest_of_the_run_after", () => {
    const { answer } = fakeRunFeed("r-gate", "gate");
    const runFiles = [
      { path: FAKE_PLAN_PATH, lines: 18 },
      { path: "src/cart.js", lines: 8 },
      { path: "test/cart.test.js", lines: 6 },
    ];
    const files = reviewFilesOf(
      answer.changes,
      { slug: "review", attempt: 1 },
      answer.run,
      runFiles,
    );
    expect(files.since).toEqual({ node: "plan-approval", attempt: 1, label: "Plan approval" });
    expect(files.files.map((f) => [f.path, f.added, f.removed, f.earlier])).toEqual([
      ["src/cart.js", 8, 0, undefined],
      ["test/cart.test.js", 5, 1, undefined],
      [FAKE_PLAN_PATH, undefined, undefined, true],
    ]);
    // Without the node's windows: the run's files from its start.
    const old = reviewFilesOf(undefined, { slug: "review", attempt: 1 }, answer.run, runFiles);
    expect(old.since).toBeUndefined();
    expect(old.files.map((f) => f.path)).toEqual(runFiles.map((f) => f.path));
    // A window the node could not tell says why, and the run's files stand in.
    const unknown = reviewFilesOf(
      { gates: [{ node_slug: "review", attempt: 1, unavailable: "no tree" }], attempts: [] },
      { slug: "review", attempt: 1 },
      answer.run,
      runFiles,
    );
    expect(unknown.note).toContain("no tree");
    expect(unknown.files).toHaveLength(3);
    expect(reviewArtifactsOf(answer.run)).toEqual([
      { name: "plan.md", fileId: FAKE_PLAN_KEY, step: "Plan" },
    ]);
  });

  test("run_feed_a_markdown_block_maps_to_its_source_lines", () => {
    const rows = [
      row("hunk", "@@"),
      ...FAKE_PLAN.split("\n").map((l, i) => row("add", l, undefined, i + 1)),
    ];
    const blocks = markdownBlocksOf(linesOf(rows));
    const list = blocks.filter((b) => b.block.kind === "list").slice(0, 3);
    // The list of "What changes" is lines 7-9 of the plan: an item a line, each a block of its own.
    expect(list.map((b) => [b.from, b.to, b.added])).toEqual([
      [7, 7, true],
      [8, 8, true],
      [9, 9, true],
    ]);
    expect(FAKE_PLAN.split("\n")[6]).toStartWith("- The codes");
    expect(blocks[0]).toMatchObject({ from: 1, to: 1 });
    // Lines numbered from a diff of a changed file keep the file's numbers.
    const changed = linesOf([
      row("hunk", "@@"),
      row("ctx", "# Title", 1, 1),
      row("del", "old", 2),
      row("add", "new para", undefined, 2),
    ]);
    expect(markdownBlocksOf(changed).map((b) => [b.from, b.to, b.added])).toEqual([
      [1, 1, false],
      [2, 2, true],
    ]);
  });

  test("review_a_list_item_is_its_own_place_to_comment", () => {
    const lines = linesOf([
      row("hunk", "@@"),
      row("ctx", "- one", 1, 1),
      row("ctx", "  more of one", 2, 2),
      row("add", "- two", undefined, 3),
      row("ctx", "", 3, 4),
      row("ctx", "3. third", 4, 5),
      row("ctx", "3. fourth", 5, 6),
    ]);
    const blocks = markdownBlocksOf(lines);
    // An item over two lines is one place; only the item that changed is marked.
    expect(blocks.map((b) => [b.from, b.to, b.added])).toEqual([
      [1, 2, false],
      [3, 3, true],
      [5, 5, false],
      [6, 6, false],
    ]);
    expect(blocks[0]?.block).toMatchObject({ kind: "list", items: ["one more of one"] });
    // An ordered list counts on from its first number, as Markdown does with `1.` on every item.
    expect(blocks.slice(2).map((b) => (b.block.kind === "list" ? b.block.start : 0))).toEqual([
      3, 4,
    ]);
  });

  test("run_feed_a_whole_file_diff_folds_the_unchanged_lines_into_gaps", () => {
    const rows = [
      row("hunk", "@@"),
      ...Array.from({ length: 10 }, (_, i) => row("ctx", `l${i + 1}`, i + 1, i + 1)),
      row("add", "new", undefined, 11),
      ...Array.from({ length: 5 }, (_, i) => row("ctx", `m${i}`, i + 11, i + 12)),
    ];
    const items = diffItemsOf(rows, 3);
    expect(items[0]).toEqual({ gap: 7 });
    expect(items.filter((i) => "row" in i).map((i) => ("row" in i ? i.row.new : 0))).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(items.at(-1)).toEqual({ gap: 2 });
  });

  test("t_review_the_old_address_of_a_review_opens_the_runs_feed", () => {
    const target = targetOf("#/work/my%20app/r%2F1/review/final%20review");
    expect(target).toEqual({ route: { kind: "work", project: "my app", run: "r/1" } });
    if ("route" in target) expect(hashOf(target.route)).toBe(workHash("my app", "r/1"));
    expect(targetOf("#/work/p/r")).toEqual({ route: { kind: "work", project: "p", run: "r" } });
  });
});

describe("run_feed the fake node receives a review", () => {
  let node: FakeNode;
  beforeAll(async () => {
    node = await startFakeNode();
  });
  afterAll(() => node.close());

  const client = () => {
    const c = createNodeClient({
      baseUrl: "http://localhost",
      auth: { kind: "transport" },
      fetch: (input, init) => fetch(input, { ...init, unix: node.socket }),
    });
    c.setProject("etude");
    return c;
  };

  test("t_review_send_back_records_the_comments_with_their_quotes_then_the_decision_with_its_reason", async () => {
    await setFakeNode(node.socket, { feeds: "reset" });
    const api = client();
    const answer = await api.runFeed("r-gate");
    const run: RunView = answer.run;
    expect(answer.changes?.gates.at(-1)?.since).toEqual({ node_slug: "plan-approval", attempt: 1 });
    const plan = await api.diff("r-gate", FAKE_PLAN_KEY, { full: true });
    expect(plan.kind === "rows" ? linesOf(plan.rows).length : 0).toBe(FAKE_PLAN.split("\n").length);
    const gate = pendingGate(run);
    expect(gate?.slug).toBe("review");
    const draft: ReviewDraft = {
      ...draftWith(
        {
          id: "a",
          path: FAKE_PLAN_KEY,
          from: 7,
          to: 7,
          quote: "The codes live in the module",
          text: "keep codes in a file",
        },
        { id: "b", path: "src/cart.js", from: 10, to: 10, text: "round later" },
      ),
      overall: "Not yet.",
    };
    const out = await sendDrafted(api, "r-gate", "review", 1, draft);
    expect(out.sent).toEqual(["a", "b"]);
    // The node's detail lists them, and the list reads the quote back.
    const detail = await api.detail("r-gate");
    expect(
      gateCommentsOf(markSent(draft, out.sent), detail.comments).map((c) => [
        placeLabel(c),
        c.quote,
        c.text,
      ]),
    ).toEqual([
      ["plan.md:7", "The codes live in the module", "keep codes in a file"],
      ["src/cart.js:10", undefined, "round later"],
    ]);
    const { flow, result } = await api.check(
      "r-gate",
      { kind: "gate", node: "review", attempt: 1, prompt: "", command: "" },
      "reject",
      out.reason,
    );
    expect(result.ok).toBe(true);
    expect((await api.decide("r-gate", flow)).ok).toBe(true);
    expect(node.received).toEqual([
      {
        kind: "comment",
        run: "r-gate",
        node: "review",
        attempt: 1,
        location: "attachment:plan.md@1:7",
        description: '"The codes live in the module" — keep codes in a file',
      },
      {
        kind: "comment",
        run: "r-gate",
        node: "review",
        attempt: 1,
        location: "src/cart.js:10",
        description: "round later",
      },
      { kind: "check", run: "r-gate", decision: "reject", reason: "Not yet." },
      { kind: "decision", run: "r-gate", decision: "reject", reason: "Not yet." },
    ]);
    // A gate that no longer waits takes no comment.
    await expect(
      api.addComment("r-gate", "review", 1, { location: "a", description: "b" }),
    ).rejects.toThrow();
    await setFakeNode(node.socket, { feeds: "reset" });
    expect(node.received).toEqual([]);
  });

  test("t_gate_question_the_agent_answers_in_the_feed_and_the_gate_keeps_waiting", async () => {
    await setFakeNode(node.socket, { feeds: "reset" });
    const api = client();
    const before = await api.runFeed("r-gate");
    expect(await api.agentQuestion("r-gate", "Why round at the end?")).toEqual({
      ok: true,
      how: "sent",
    });
    // Asked again: another turn.
    await api.agentQuestion("r-gate", "And the tests?");
    const after = await api.runFeed("r-gate");
    const asked = after.turns.slice(before.turns.length);
    expect(asked.map((t) => t.prompt)).toEqual(["Why round at the end?", "And the tests?"]);
    const answers = after.events
      .slice(before.events.length)
      .filter((e) => e.type === "message")
      .map((e) => String(e.payload.text));
    expect(answers).toHaveLength(2);
    expect(answers[0]).toContain('About "Why round at the end?"');
    // The gate still waits, and nothing was decided.
    expect(pendingGate(after.run)?.slug).toBe("review");
    expect(node.received).toEqual([
      { kind: "question", run: "r-gate", node: "review", text: "Why round at the end?" },
      { kind: "question", run: "r-gate", node: "review", text: "And the tests?" },
    ]);
    // A run that waits at no gate takes no question.
    await expect(api.agentQuestion("r-feed", "Why?")).rejects.toThrow("does not wait at a gate");
    await setFakeNode(node.socket, { feeds: "reset" });
  });

  const gateRef = { kind: "gate" as const, node: "review", attempt: 1, prompt: "", command: "" };

  test("t_approve_comments_an_approval_of_a_gate_with_comments_says_what_becomes_of_them", async () => {
    await setFakeNode(node.socket, { feeds: "reset" });
    const api = client();
    const draft = draftWith({
      id: "a",
      path: "src/cart.js",
      from: 10,
      to: 10,
      text: "round later",
    });
    // The drafts are recorded first when they go to the agent.
    const out = await sendDrafted(api, "r-gate", "review", 1, draft);
    expect(out).toEqual({ sent: ["a"], folded: [], reason: undefined });
    // Without a choice the node asks for one, and nothing is decided.
    const undecided = await api.check("r-gate", gateRef, "approve");
    expect(undecided.result).toMatchObject({
      ok: false,
      code: "GATE_COMMENTS_UNDECIDED",
      comments: 1,
    });
    const { flow, result } = await api.check("r-gate", gateRef, "approve", undefined, "carry");
    expect(result.ok).toBe(true);
    expect((await api.decide("r-gate", flow)).ok).toBe(true);
    expect(node.received.slice(1)).toEqual([
      { kind: "check", run: "r-gate", decision: "approve" },
      { kind: "check", run: "r-gate", decision: "approve", comments: "carry" },
      { kind: "decision", run: "r-gate", decision: "approve", comments: "carry" },
    ]);
    await setFakeNode(node.socket, { feeds: "reset" });
  });

  test("t_approve_comments_dropped_with_the_approval", async () => {
    await setFakeNode(node.socket, { feeds: "reset" });
    const api = client();
    await api.addComment("r-gate", "review", 1, {
      location: "src/cart.js:3",
      description: "nit",
    });
    const { flow, result } = await api.check("r-gate", gateRef, "approve", undefined, "drop");
    expect(result.ok).toBe(true);
    expect((await api.decide("r-gate", flow)).ok).toBe(true);
    expect(node.received.at(-1)).toEqual({
      kind: "decision",
      run: "r-gate",
      decision: "approve",
      comments: "drop",
    });
    await setFakeNode(node.socket, { feeds: "reset" });
  });
});

describe("an attachment at a gate is shown against the person's look before", () => {
  const changed = (since?: { node: string; attempt: number }): ReviewFiles => ({
    ...(since ? { since: { ...since, label: since.node } } : {}),
    files: [{ path: "src/cart.js" }, { path: "old.js", earlier: true }],
  });
  test("t45_gate_attachment_counts_from_the_gate_before_else_from_this_visit", () => {
    const gate = { slug: "plan-approval", attempt: 2 };
    // Sent back once: the plan is shown against what the person saw at that visit.
    expect(attachmentsSinceOf(changed({ node: "plan-approval", attempt: 1 }), gate)).toEqual({
      node: "plan-approval",
      attempt: 1,
    });
    // The first look: against this visit, so nothing the steps before it wrote is marked.
    expect(attachmentsSinceOf(changed(), { slug: "plan-approval", attempt: 1 })).toEqual({
      node: "plan-approval",
      attempt: 1,
    });
    expect(attachmentsSinceOf(undefined, gate)).toEqual({ node: "plan-approval", attempt: 2 });
    // Without the change windows (no git, not read yet) the attempt of this gate before is found from the steps.
    const steps = [
      { slug: "plan-approval", name: "Plan approval", status: "failed", attempt: 1, holder: null },
      { slug: "plan-approval", name: "Plan approval", status: "waiting", attempt: 2, holder: null },
    ] as RunStep[];
    expect(attachmentsSinceOf(undefined, gate, steps)).toEqual({
      node: "plan-approval",
      attempt: 1,
    });
  });
  test("t45_a_comment_opens_its_file_over_what_the_gate_shows", () => {
    const files = changed({ node: "plan-approval", attempt: 1 });
    const base = { node: "plan-approval", attempt: 1 };
    expect(commentSinceOf(FAKE_PLAN_KEY, files, base)).toEqual(base);
    expect(commentSinceOf("src/cart.js", files, base)).toEqual(base);
    // A file changed only earlier in the run, and an attachment away from a gate, count from the start or their step.
    expect(commentSinceOf("old.js", files, base)).toBeUndefined();
    expect(commentSinceOf(FAKE_PLAN_KEY, files, undefined)).toBeUndefined();
  });
});
