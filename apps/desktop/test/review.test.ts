// The review of a gate (packages/ui/src/review-model.ts): what to look at since the gate before, the location of a
// comment as the node takes it, the drafts, what Approve and Send back send, and the fake node receiving it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createNodeClient, type WebDiffRow } from "@kodel-ai/node-client";
import { pendingGate, type RunView } from "@kodel-ai/run-feed";
import { readDraft, writeDraft } from "@kodel-ai/ui/draft-store";
import {
  addComment,
  approvalComments,
  canSendBack,
  commentsEndingAt,
  commentsQuestion,
  diffItemsOf,
  dropComment,
  EMPTY_REVIEW,
  editComment,
  isEmptyReview,
  lineRef,
  linesOf,
  locationOf,
  markdownBlocksOf,
  markSent,
  outgoingOf,
  pickLines,
  type ReviewDraft,
  reasonWith,
  reviewArtifactsOf,
  reviewDraftKey,
  reviewFilesOf,
  sendDrafted,
} from "@kodel-ai/ui/review-model";
import { hashOf, reviewHash, targetOf } from "@kodel-ai/ui/workspace-model";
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

describe("run_feed the review's comments", () => {
  test("run_feed_a_comment_location_is_a_line_a_range_a_file_or_an_attachment_line", () => {
    expect(locationOf({ path: "src/cart.js", from: 12, to: 12 })).toBe("src/cart.js:12");
    expect(locationOf({ path: "src/cart.js", from: 12, to: 15 })).toBe("src/cart.js:12-15");
    expect(locationOf({ path: "src/cart.js" })).toBe("src/cart.js");
    // An attachment as the engine names one: `attachment:<name>@<version>:<line>`.
    expect(locationOf({ path: "/attachment:plan.md@2", from: 3, to: 5 })).toBe(
      "attachment:plan.md@2:3-5",
    );
    expect(lineRef({ from: 4, to: 4 })).toBe("line 4");
    expect(lineRef({ from: 4, to: 9 })).toBe("lines 4–9");
    expect(lineRef({})).toBe("file");
  });

  test("run_feed_a_click_picks_a_line_and_shift_click_extends_from_where_it_began", () => {
    const one = pickLines(undefined, "a.ts", 10, 10, false);
    expect(one).toEqual({ path: "a.ts", anchor: 10, from: 10, to: 10 });
    expect(pickLines(one, "a.ts", 14, 14, true)).toMatchObject({ from: 10, to: 14 });
    // Upwards from the anchor, and a block (several lines) at once.
    expect(pickLines(one, "a.ts", 6, 8, true)).toMatchObject({ from: 6, to: 10 });
    // Another file, or no Shift, starts over.
    expect(pickLines(one, "b.ts", 14, 14, true)).toMatchObject({ from: 14, to: 14 });
    expect(pickLines(one, "a.ts", 14, 14, false)).toMatchObject({ from: 14, to: 14 });
  });

  test("run_feed_drafts_are_edited_and_deleted_until_sent_and_survive_a_reload", () => {
    let d = draftWith(
      { id: "a", path: "a.ts", from: 3, to: 4, text: "rename", severity: "minor" },
      { id: "b", path: "a.ts", text: "split this file", severity: "major" },
    );
    d = editComment(d, "a", "rename it to total");
    expect(d.comments[0]?.text).toBe("rename it to total");
    expect(commentsEndingAt(d, "a.ts", 4).map((c) => c.id)).toEqual(["a"]);
    d = markSent(d, ["a"]);
    // A comment recorded at the gate is not edited, deleted or sent again.
    expect(editComment(d, "a", "x").comments[0]?.text).toBe("rename it to total");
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

  test("run_feed_approve_and_send_back_send_the_line_and_file_comments_and_the_overall_as_reason", () => {
    const d: ReviewDraft = {
      ...draftWith(
        { id: "a", path: "src/cart.js", from: 7, to: 7, text: " round later ", severity: "major" },
        { id: "b", path: FAKE_PLAN_KEY, from: 9, to: 11, text: "say why", severity: "minor" },
        { id: "c", path: "test/cart.test.js", text: "more cases", severity: "info" },
        { id: "d", path: "src/cart.js", from: 1, to: 1, text: "   ", severity: "minor" },
      ),
      overall: "  Keep rounding to the caller. ",
    };
    const out = outgoingOf(d);
    expect(out.comments).toEqual([
      {
        id: "a",
        comment: { severity: "major", location: "src/cart.js:7", description: "round later" },
      },
      {
        id: "b",
        comment: {
          severity: "minor",
          location: "attachment:plan.md@1:9-11",
          description: "say why",
        },
      },
      {
        id: "c",
        comment: { severity: "info", location: "test/cart.test.js", description: "more cases" },
      },
    ]);
    expect(out.reason).toBe("Keep rounding to the caller.");
    // Send back needs something said; Approve does not.
    expect(canSendBack(EMPTY_REVIEW)).toBe(false);
    expect(canSendBack({ comments: [], overall: "no" })).toBe(true);
    expect(outgoingOf(EMPTY_REVIEW)).toEqual({ comments: [], reason: undefined });
    // A gate that records no comments: they go in the reason, one line each.
    expect(
      reasonWith(
        "No.",
        [out.comments[0]?.comment].filter((c) => c !== undefined),
      ),
    ).toBe("No.\n\nComments:\n- src/cart.js:7 (major): round later");
    expect(reasonWith(undefined, [])).toBeUndefined();
  });
});

describe("t_approve_comments what an Approve asks about the gate's comments", () => {
  test("t_approve_comments_the_count_holds_the_recorded_and_the_drafted_not_sent", () => {
    const d = markSent(
      draftWith(
        { id: "a", path: "a.ts", from: 1, to: 1, text: "one", severity: "minor" },
        { id: "b", path: "a.ts", text: "two", severity: "major" },
        { id: "c", path: "a.ts", text: "  ", severity: "info" },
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
    expect(commentsQuestion(1)).toBe("1 comment on this gate. What to do with them?");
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
    const list = blocks.find((b) => b.block.kind === "list");
    // The list of "What changes" is lines 7-9 of the plan.
    expect(list).toMatchObject({ from: 7, to: 9, added: true });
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

  test("run_feed_the_review_has_an_address_under_the_task_screen", () => {
    const hash = reviewHash("my app", "r/1", "final review");
    expect(hash).toBe("#/work/my%20app/r%2F1/review/final%20review");
    const target = targetOf(hash);
    expect(target).toEqual({
      route: { kind: "work", project: "my app", run: "r/1", review: "final review" },
    });
    if ("route" in target) expect(hashOf(target.route)).toBe(hash);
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

  test("run_feed_send_back_records_the_comments_then_the_decision_with_its_reason", async () => {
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
          from: 5,
          to: 7,
          text: "keep codes in a file",
          severity: "major",
        },
        { id: "b", path: "src/cart.js", from: 10, to: 10, text: "round later", severity: "minor" },
      ),
      overall: "Not yet.",
    };
    const out = outgoingOf(draft);
    for (const { comment } of out.comments) await api.addComment("r-gate", "review", 1, comment);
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
        severity: "major",
        location: "attachment:plan.md@1:5-7",
        description: "keep codes in a file",
      },
      {
        kind: "comment",
        run: "r-gate",
        node: "review",
        attempt: 1,
        severity: "minor",
        location: "src/cart.js:10",
        description: "round later",
      },
      { kind: "check", run: "r-gate", decision: "reject", reason: "Not yet." },
      { kind: "decision", run: "r-gate", decision: "reject", reason: "Not yet." },
    ]);
    // A gate that no longer waits takes no comment.
    await expect(
      api.addComment("r-gate", "review", 1, { severity: "info", location: "a", description: "b" }),
    ).rejects.toThrow();
    await setFakeNode(node.socket, { feeds: "reset" });
    expect(node.received).toEqual([]);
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
      severity: "minor",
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
      severity: "info",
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
