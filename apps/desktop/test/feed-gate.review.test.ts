/**
 * The models behind a gate's review and a run's feed, at their trust boundaries: what goes to the node when drafted
 * comments are recorded (`sendDrafted`), where a gate's draft is kept (`gate-draft.ts`), which addresses an agent's
 * Markdown and a gate's PR/CI block may link to, which ids the window links, whether an inbox row still waits, and the
 * stream frames a client takes from the node.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  ApiError,
  type CodeCheckView,
  type Comment,
  type GateCode,
  type InboxView,
  type Session,
} from "@kodel-ai/node-client";
import type { PendingGate, RunView } from "@kodel-ai/run-feed";
import { type LiveInboxEntry, stillWaits } from "@kodel-ai/ui/cards-model";
import { type ReviewDraft, sendDrafted } from "@kodel-ai/ui/review-model";
import { frameOf, refusalCode } from "@kodel-ai/ui/task-feed-model";
import type { VNode } from "preact";
import { checkStateOf, gateCodeOf } from "../../../packages/ui/src/gate-code-model.ts";
import { readGateDraft, writeGateDraft } from "../../../packages/ui/src/gate-draft.ts";
import { idIndexOf, linkerOf } from "../../../packages/ui/src/id-links.ts";
import { inline, linkIds } from "../../../packages/ui/src/md.tsx";
import { SendDraftedError } from "../../../packages/ui/src/review-model.ts";
import { gateRefOf } from "../../../packages/ui/src/task-feed.tsx";

type LinkProps = { href?: string; target?: string; rel?: string; class?: string };

const linksIn = (out: unknown[]): VNode<LinkProps>[] =>
  out.filter(
    (c): c is VNode<LinkProps> => typeof c === "object" && c !== null && (c as VNode).type === "a",
  );

// sendDrafted

interface Call {
  runId: string;
  gate: string;
  attempt: number;
  comment: Comment;
}

/** A node that answers each comment with the next of `answers` (`ok`, or an `ApiError` to throw), recording what it got. */
function fakeComments(answers: (ApiError | Error | "ok")[]) {
  const calls: Call[] = [];
  let i = 0;
  return {
    calls,
    api: {
      addComment: async (runId: string, gate: string, attempt: number, comment: Comment) => {
        calls.push({ runId, gate, attempt, comment });
        const answer = answers[i++] ?? "ok";
        if (answer !== "ok") throw answer;
        return { ok: true as const };
      },
    },
  };
}

const draftOf = (overall = ""): ReviewDraft => ({
  overall,
  comments: [
    { id: "a", path: "a.ts", from: 2, to: 2, quote: "total", text: "rename" },
    { id: "b", path: "a.ts", text: "split this file" },
    { id: "c", path: "b.ts", text: "   " },
    { id: "d", path: "c.ts", text: "already recorded", sent: true },
  ],
});

describe("review_send_drafted what a decision records at the gate", () => {
  test("review_send_drafted_records_unsent_non_blank_comments_in_order_at_the_attempt", async () => {
    const node = fakeComments([]);
    const out = await sendDrafted(node.api, "r-1", "review", 3, draftOf("  looks good  "));
    expect(node.calls.map((c) => [c.runId, c.gate, c.attempt])).toEqual([
      ["r-1", "review", 3],
      ["r-1", "review", 3],
    ]);
    expect(node.calls.map((c) => c.comment.location)).toEqual(["a.ts:2", "a.ts"]);
    expect(out).toEqual({ sent: ["a", "b"], folded: [], reason: "looks good" });
  });

  test("review_send_drafted_a_comment_the_gate_refuses_is_folded_into_the_reason_not_lost", async () => {
    const node = fakeComments([
      new ApiError(409, "GATE_TAKES_NO_COMMENTS", "this gate records no comments"),
      "ok",
    ]);
    const out = await sendDrafted(node.api, "r-1", "review", 1, draftOf());
    expect(out.sent).toEqual(["b"]);
    expect(out.folded.map((c) => c.location)).toEqual(["a.ts:2"]);
    expect(out.reason).toBeUndefined();
  });

  test("review_send_drafted_a_node_error_stops_the_decision", async () => {
    const node = fakeComments([new ApiError(503, "UNAVAILABLE", "the node is busy")]);
    await expect(sendDrafted(node.api, "r-1", "review", 1, draftOf())).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(node.calls).toHaveLength(1);
  });

  test("review_send_drafted_the_comments_recorded_before_a_node_error_are_not_recorded_again", async () => {
    const node = fakeComments(["ok", new ApiError(502, "BAD_GATEWAY", "proxy")]);
    let draft = draftOf();
    try {
      const out = await sendDrafted(node.api, "r-1", "review", 1, draft);
      draft = {
        ...draft,
        comments: draft.comments.map((c) => (out.sent.includes(c.id) ? { ...c, sent: true } : c)),
      };
    } catch (e) {
      const sent = (e as { sent?: string[] }).sent ?? [];
      draft = {
        ...draft,
        comments: draft.comments.map((c) => (sent.includes(c.id) ? { ...c, sent: true } : c)),
      };
    }
    await sendDrafted(node.api, "r-1", "review", 1, draft);
    expect(node.calls.filter((c) => c.comment.location === "a.ts:2")).toHaveLength(1);
  });

  test("review_send_drafted_an_auth_refusal_stops_the_decision_instead_of_folding", async () => {
    for (const status of [401, 403]) {
      const node = fakeComments([new ApiError(status, "UNAUTHORIZED", "not paired")]);
      await expect(sendDrafted(node.api, "r-1", "review", 1, draftOf())).rejects.toBeInstanceOf(
        ApiError,
      );
    }
  });
});

// gate-draft

const store = new Map<string, string>();
let refuseWrites = false;
const events: string[] = [];
const globals = globalThis as { localStorage?: unknown; window?: unknown };
const saved = { localStorage: globals.localStorage, window: globals.window };
let keyNo = 0;
const freshKey = () => `review:etude:r-${++keyNo}:review:1`;
const storageKey = (key: string) => `kodel.draft.${key}`;

describe("review_gate_draft where a gate's draft is kept", () => {
  beforeAll(() => {
    globals.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (refuseWrites) throw new Error("QuotaExceededError");
        store.set(k, v);
      },
      removeItem: (k: string) => store.delete(k),
    };
    const target = new EventTarget();
    target.addEventListener("kodel:gate-draft", (e) => {
      events.push((e as CustomEvent<string>).detail);
    });
    globals.window = target;
  });
  afterAll(() => {
    globals.localStorage = saved.localStorage;
    globals.window = saved.window;
  });
  beforeEach(() => {
    refuseWrites = false;
    events.length = 0;
  });

  const one: ReviewDraft = { overall: "", comments: [{ id: "x", path: "a.ts", text: "why?" }] };

  test("review_gate_draft_a_write_is_kept_in_storage_and_told_to_the_other_readers", () => {
    const key = freshKey();
    expect(readGateDraft(key)).toEqual({ comments: [], overall: "" });
    writeGateDraft(key, one);
    expect(JSON.parse(store.get(storageKey(key)) ?? "null")).toEqual(one);
    expect(readGateDraft(key)).toEqual(one);
    expect(events).toEqual([key]);
  });

  test("review_gate_draft_an_empty_draft_is_not_kept", () => {
    const key = freshKey();
    writeGateDraft(key, one);
    writeGateDraft(key, { overall: "  ", comments: [] });
    expect(store.has(storageKey(key))).toBe(false);
    expect(readGateDraft(key)).toEqual({ comments: [], overall: "" });
    writeGateDraft(key, one);
    writeGateDraft(key, undefined);
    expect(store.has(storageKey(key))).toBe(false);
    expect(readGateDraft(key).comments).toEqual([]);
    expect(events).toEqual([key, key, key, key]);
  });

  test("review_gate_draft_a_storage_that_refuses_keeps_the_draft_on_the_page", () => {
    const key = freshKey();
    refuseWrites = true;
    writeGateDraft(key, one);
    expect(store.has(storageKey(key))).toBe(false);
    expect(readGateDraft(key)).toEqual(one);
  });

  test("review_gate_draft_a_draft_found_in_storage_is_read_and_a_broken_one_reads_empty", () => {
    const key = freshKey();
    store.set(storageKey(key), JSON.stringify(one));
    expect(readGateDraft(key)).toEqual(one);
    const broken = freshKey();
    store.set(storageKey(broken), "{not json");
    expect(readGateDraft(broken)).toEqual({ comments: [], overall: "" });
  });

  test("review_gate_draft_a_draft_cleared_by_another_page_is_not_read_back_from_memory", () => {
    const key = freshKey();
    writeGateDraft(key, one);
    // Another page of the same node decided the gate and dropped the draft.
    store.delete(storageKey(key));
    expect(readGateDraft(key).comments).toEqual([]);
  });
});

// Links in an agent's Markdown

describe("review_md_links which addresses an agent's text may link to", () => {
  test("review_md_links_only_http_and_https_markdown_links_become_links", () => {
    const out = inline("[a](https://example.com/x) and [b](http://example.com/y)");
    expect(linksIn(out).map((a) => [a.props.href, a.props.target, a.props.rel])).toEqual([
      ["https://example.com/x", "_blank", "noopener noreferrer"],
      ["http://example.com/y", "_blank", "noopener noreferrer"],
    ]);
  });

  test("review_md_links_a_script_data_file_or_relative_address_stays_text", () => {
    for (const href of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "//evil.example/x",
      "/v1/node/stop",
      "#/work/etude/r_1",
      "tauri://localhost/x",
    ]) {
      const out = inline(`see [the docs](${href}) now`);
      expect(linksIn(out)).toHaveLength(0);
      expect(out.join("")).toContain("the docs");
      expect(out.join("")).not.toContain(href);
    }
  });

  test("review_md_links_a_bare_address_needs_http_and_drops_the_sentence_end", () => {
    const out = inline("javascript:alert(1) and ftp://x.example and https://ok.example/a).");
    const links = linksIn(out);
    expect(links.map((a) => a.props.href)).toEqual(["https://ok.example/a"]);
  });

  test("review_md_links_an_address_cannot_carry_an_attribute_out_of_its_href", () => {
    const out = inline(
      '[x](https://a.example/"onmouseover="alert(1)) <a href="javascript:x">y</a>',
    );
    const links = linksIn(out);
    expect(links).toHaveLength(1);
    // The quotes stay inside the one href prop: no handler prop is made from them.
    expect(Object.keys(links[0]?.props ?? {}).sort()).toEqual([
      "children",
      "href",
      "rel",
      "target",
    ]);
    expect(links[0]?.props.href?.startsWith("https://a.example/")).toBe(true);
    // Raw HTML in the text stays text: no element is made from it.
    expect(out.filter((c) => typeof c === "string").join("")).toContain('<a href="javascript:x">');
  });

  test("review_md_links_an_id_in_a_path_stays_text_and_a_known_id_links_to_its_place", () => {
    const linker = (w: string) =>
      w === "TASK-1" ? { href: "#/task/TASK-1", title: "Open the task" } : undefined;
    const out = linkIds("Fixed TASK-1, see notes/TASK-1 and TASK-1/plan.md, not TASK-2.", linker);
    const links = linksIn(out);
    expect(links).toHaveLength(1);
    expect(links[0]?.props.href).toBe("#/task/TASK-1");
    expect(out.filter((c) => typeof c === "string").join("")).toContain("notes/TASK-1");
  });
});

// The PR/CI block of a gate

const check = (c: Partial<CodeCheckView> & { name: string }): CodeCheckView => ({
  status: "completed",
  required: false,
  ...c,
});

describe("review_gate_code what a gate's PR and checks block shows", () => {
  test("review_gate_code_a_check_passes_only_on_success_and_an_unknown_conclusion_fails", () => {
    expect(checkStateOf(check({ name: "a", conclusion: "success" }))).toBe("passed");
    expect(checkStateOf(check({ name: "a", conclusion: "neutral" }))).toBe("skipped");
    expect(checkStateOf(check({ name: "a", conclusion: "skipped" }))).toBe("skipped");
    for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "stale", "?"])
      expect(checkStateOf(check({ name: "a", conclusion }))).toBe("failed");
    expect(checkStateOf(check({ name: "a" }))).toBe("failed");
    expect(checkStateOf(check({ name: "a", status: "queued", conclusion: "success" }))).toBe(
      "running",
    );
  });

  test("review_gate_code_red_first_then_required_and_the_moved_line_counts_from_the_push", () => {
    const code: GateCode = {
      ci: {
        head_sha: "1111111aaaa",
        outcome: "required_failed",
        reruns: 1,
        checks: [
          check({ name: "lint", conclusion: "success", required: true }),
          check({ name: "e2e", conclusion: "failure" }),
          check({ name: "unit", conclusion: "failure", required: true }),
          check({ name: "docs", status: "in_progress" }),
        ],
      },
      pushed: "2222222bbbb",
    };
    const view = gateCodeOf(code, "1111111aaaa");
    expect(view?.checks.map((c) => c.name)).toEqual(["unit", "e2e", "docs", "lint"]);
    expect(view?.summary).toBe(
      "Checks of 1111111: required checks failed (2 failed, 1 running, 1 passed), after 1 rerun",
    );
    // The commit approved is the one the checks ran on, but the run pushed another since.
    expect(view?.moved).toContain("pull request is at 2222222");
    expect(gateCodeOf(code, "2222222bbbb")?.moved).toBeUndefined();
    expect(gateCodeOf(code, undefined)?.moved).toBeUndefined();
  });

  test("review_gate_code_a_pr_or_check_url_that_is_not_http_is_not_linked", () => {
    const view = gateCodeOf(
      {
        pr: { number: 7, url: "javascript:alert(1)", head_sha: "abc" },
        ci: {
          head_sha: "abc",
          outcome: "failed",
          reruns: 0,
          checks: [check({ name: "x", conclusion: "failure", url: "data:text/html,hi" })],
        },
      },
      "abc",
    );
    // The pull request is still named, with its state, but not linked.
    expect(view?.pr?.label).toBe("#7");
    expect(view?.pr?.url).toBeUndefined();
    expect(view?.checks[0]?.url).toBeUndefined();
  });
});

// Ids in an agent's text

const sessionOf = (id: string, taskKey?: string): Session =>
  ({ id, ...(taskKey === undefined ? {} : { taskKey }) }) as unknown as Session;

describe("review_id_links which ids the window links", () => {
  const RUN_A = "r_000000001_aaaa";
  const RUN_B = "r_000000002_bbbb";
  const runs = new Map([
    ["alpha", { sessions: [sessionOf(RUN_A, "SHARED-1")], proposals: 0 }],
    ["beta", { sessions: [], proposals: 0 }],
  ]);
  const inbox: InboxView[] = [
    { project: "beta", kind: "gate", run_id: RUN_A },
    { project: "beta", kind: "gate", run_id: RUN_B, task: "ONLY-B" },
  ];
  const tasks = new Map([
    ["beta", [{ key: "SHARED-1" }, { key: "BETA-2" }]],
    ["gamma", undefined],
  ]);
  const index = idIndexOf(runs, inbox, tasks);

  test("review_id_links_a_run_links_to_the_project_of_its_session_before_the_inbox", () => {
    expect(index.runs.get(RUN_A)).toBe("alpha");
    expect(index.runs.get(RUN_B)).toBe("beta");
    expect(linkerOf(index)(RUN_A)?.href).toBe(`#/work/alpha/${RUN_A}`);
    expect(linkerOf(index)("r_000000009_zzzz")).toBeUndefined();
  });

  test("review_id_links_a_key_two_projects_share_links_only_to_the_preferred_one", () => {
    expect(index.tasks.get("SHARED-1")).toEqual(["alpha", "beta"]);
    expect(linkerOf(index)("SHARED-1")).toBeUndefined();
    expect(linkerOf(index, "beta")("SHARED-1")?.href).toBe("#/task/SHARED-1?project=beta");
    expect(linkerOf(index, "gamma")("SHARED-1")).toBeUndefined();
    expect(linkerOf(index)("BETA-2")?.href).toBe("#/task/BETA-2?project=beta");
    expect(linkerOf(index)("ONLY-B")?.title).toBe("Open the task");
  });

  test("review_id_links_a_word_that_is_no_known_id_or_no_key_at_all_stays_text", () => {
    expect(linkerOf(index)("UNKNOWN-9")).toBeUndefined();
    expect(linkerOf(index)("../SHARED-1")).toBeUndefined();
    expect(linkerOf(index)("")).toBeUndefined();
  });
});

// Whether an inbox row of a card still waits

describe("review_still_waits whether a card's inbox row still waits", () => {
  const gateRow = { kind: "gate", run_id: "r_000000001_aaaa", node_slug: "review", attempt: 1 };

  test("review_still_waits_a_row_matches_only_its_project_kind_run_and_step", () => {
    const live: LiveInboxEntry[] = [
      { project: "etude", kind: "gate", run_id: "r_000000001_aaaa", node_slug: "review" },
    ];
    expect(stillWaits("etude", gateRow, live)).toBe(true);
    expect(stillWaits("other", gateRow, live)).toBe(false);
    expect(stillWaits("etude", { ...gateRow, kind: "paused" }, live)).toBe(false);
    expect(stillWaits("etude", { ...gateRow, node_slug: "plan" }, live)).toBe(false);
    expect(stillWaits("etude", { ...gateRow, run_id: "r_000000002_bbbb" }, live)).toBe(false);
    expect(stillWaits("etude", gateRow, [])).toBe(false);
  });

  test("review_still_waits_an_event_id_decides_over_the_run", () => {
    const live: LiveInboxEntry[] = [
      { project: "etude", kind: "gate", id: "ev_2", run_id: "r_000000001_aaaa" },
    ];
    expect(stillWaits("etude", { ...gateRow, id: "ev_1" }, live)).toBe(false);
    expect(stillWaits("etude", { ...gateRow, id: "ev_2" }, live)).toBe(true);
  });

  test("review_still_waits_a_task_row_matches_by_its_key_under_any_name", () => {
    const row = { kind: "task_to_approve", task_key: "TASK-1" };
    expect(
      stillWaits("etude", row, [{ project: "etude", kind: "task_to_approve", key: "TASK-1" }]),
    ).toBe(true);
    expect(
      stillWaits("etude", row, [{ project: "etude", kind: "task_to_approve", task: "TASK-1" }]),
    ).toBe(true);
    expect(
      stillWaits("etude", row, [{ project: "etude", kind: "task_to_approve", task_key: "TASK-2" }]),
    ).toBe(false);
  });

  test("review_still_waits_a_gate_of_an_earlier_attempt_no_longer_waits", () => {
    const next = {
      project: "etude",
      kind: "gate",
      run_id: "r_000000001_aaaa",
      node_slug: "review",
      attempt: 2,
    };
    const live: LiveInboxEntry[] = [next];
    expect(stillWaits("etude", gateRow, live)).toBe(false);
  });
});

// The run's stream

describe("review_feed_frames a foreign or malformed frame of the run's stream", () => {
  test("review_feed_frames_a_frame_not_of_its_shape_is_dropped", () => {
    expect(frameOf("run", JSON.stringify({ runId: "r", steps: {} }))).toBeNull();
    expect(frameOf("run", JSON.stringify({ steps: [] }))).toBeNull();
    expect(frameOf("run", "[]")).toBeNull();
    expect(frameOf("run", "null")).toBeNull();
    expect(frameOf("events", JSON.stringify({ events: "x" }))).toBeNull();
    expect(frameOf("turns", JSON.stringify({ turns: null }))).toBeNull();
    expect(frameOf("delta", JSON.stringify({ messageId: "m", text: 3 }))).toBeNull();
    expect(frameOf("delta", JSON.stringify({ messageId: 1, text: "x" }))).toBeNull();
    expect(frameOf("end", JSON.stringify({}))).toBeNull();
    expect(frameOf("reset", "1")).toBeNull();
    expect(frameOf("__proto__", "{}")).toBeNull();
    expect(frameOf("toString", "{}")).toBeNull();
  });

  test("review_feed_frames_a_delta_keeps_only_its_two_fields", () => {
    expect(
      frameOf("delta", JSON.stringify({ messageId: "m", text: "hi", html: "<img onerror=x>" })),
    ).toEqual({ event: "delta", data: { messageId: "m", text: "hi" } });
  });

  test("review_feed_frames_a_refusal_code_is_read_only_from_a_refusal", () => {
    expect(refusalCode('{"ok":false,"code":"STATE_MODIFIED_EXTERNALLY","message":"x"}')).toBe(
      "STATE_MODIFIED_EXTERNALLY",
    );
    expect(refusalCode('{"ok":true,"code":"STATE_MODIFIED_EXTERNALLY"}')).toBeUndefined();
    expect(refusalCode('{"ok":false,"code":"lower_case"}')).toBeUndefined();
    expect(refusalCode('{"ok":false}')).toBeUndefined();
  });
});

// The decision a gate's buttons check

describe("review_gate_ref which gate a decision names", () => {
  const gate: PendingGate = {
    runId: "r-1",
    slug: "review",
    name: "Review",
    roles: [],
    prompt: "ok?",
    canDecide: true,
  };
  const runAt = (attempt: number) =>
    ({ steps: [{ slug: "review", status: "waiting", attempt }] }) as unknown as RunView;
  const sessionWith = (attempt: number) =>
    ({
      id: "r-1",
      decisions: [{ kind: "gate", node: "review", attempt, prompt: "", command: "kodel gate" }],
    }) as unknown as Session;

  test("review_gate_ref_the_session_s_decision_of_another_attempt_is_not_the_gate_shown", () => {
    // The list of runs still has the gate of attempt 1 while the run's view shows attempt 2 waiting.
    const ref = gateRefOf(sessionWith(1), gate, runAt(2));
    expect([ref.node, ref.attempt, ref.command]).toEqual(["review", 2, ""]);
    expect(gateRefOf(sessionWith(2), gate, runAt(2)).command).toBe("kodel gate");
  });

  test("review_gate_ref_no_attempt_is_guessed_when_the_run_shows_none", () => {
    expect(gateRefOf(undefined, gate, undefined).attempt).toBeUndefined();
  });
});

describe("review_send_drafted a failure that is not the gate's", () => {
  test("review_send_drafted_a_lost_connection_stops_the_decision_and_names_what_was_recorded", async () => {
    const node = fakeComments(["ok", new Error("Failed to fetch")]);
    const e = await sendDrafted(node.api, "r-1", "review", 1, draftOf()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SendDraftedError);
    expect((e as SendDraftedError).sent).toEqual(["a"]);
  });
});
