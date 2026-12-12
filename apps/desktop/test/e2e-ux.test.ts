/**
 * What the person decided after the manual end-to-end test of the web UI on a remote node (2026-12-07): the screens
 * render under Bun on the least of a document, and a test looks at what they drew.
 */
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, describe, expect, test } from "bun:test";
import type { NodeClient, WebDiffRow } from "@kodel-ai/node-client";
import type { RunStep } from "@kodel-ai/run-feed";
import { h, render } from "preact";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import {
  previousOf,
  type ReviewFiles,
  sentBackMark,
  wordless,
} from "../../../packages/ui/src/review-model.ts";
import { type StartAsk, StartSheet } from "../../../packages/ui/src/tasks.tsx";
import { type Commenting, Viewer } from "../../../packages/ui/src/viewer.tsx";
import { olderVersionOf } from "../../../packages/ui/src/workspace-model.ts";

const root = body as unknown as Element;
afterEach(() => render(null, root));

const api = {} as unknown as NodeClient;
const sheet = (ask: StartAsk) =>
  render(
    h(
      ClientContext.Provider,
      { value: api },
      h(StartSheet, {
        taskKey: "GH-3",
        ask,
        onClose: () => undefined,
        onAnswer: () => undefined,
        notify: () => undefined,
      }),
    ),
    root,
  );

describe("e2e_ux_10 the Start dialog", () => {
  test("e2e_ux_10_one_pipeline_offers_no_choice_several_do", () => {
    sheet({ ok: true, step: "confirm", flow: 1, pipelines: ["github"], warnings: [] } as StartAsk);
    expect(body.textContent).toContain("Start GH-3?");
    expect(body.textContent).not.toContain("github");
    sheet({
      ok: true,
      step: "confirm",
      flow: 2,
      pipelines: ["github", "dev"],
      warnings: [],
    } as StartAsk);
    expect(body.textContent).toContain("github");
  });
});

describe("e2e_ux_14 the comments of a send-back at the next attempt", () => {
  const sent = (attempt: number, status: RunStep["status"], extra: Partial<RunStep> = {}) =>
    ({
      slug: "plan-approval",
      name: "plan-approval",
      status,
      attempt,
      holder: null,
      ...extra,
    }) as RunStep;

  test("e2e_ux_14_the_last_send_back_is_listed_with_a_mark_of_what_changed_since", () => {
    const steps = [
      sent(1, "rejected", {
        summary: "Too big",
        comments: [
          { location: "docs/plans/x.md:3-4", description: "Split this step" },
          { location: "src/cli.ts:10", description: "Keep the old flag" },
          { location: "attachment:plan.md@1:2", description: "Say why" },
        ],
      }),
      sent(2, "waiting"),
    ];
    const prev = previousOf(steps, { slug: "plan-approval", attempt: 2 }).previous;
    expect(prev?.attempt).toBe(1);
    expect(prev?.overall).toBe("Too big");
    const files: ReviewFiles = {
      since: { node: "plan-approval", attempt: 1, label: "the last gate" },
      files: [
        { path: "docs/plans/x.md", lines: 4 },
        { path: "src/cli.ts", lines: 2, earlier: true },
      ],
    };
    const latest = (v: number) => [{ name: "plan.md", fileId: `/attachment:plan.md@${v}` }];
    expect(prev?.comments.map((c) => sentBackMark(c, files, latest(2)))).toEqual([
      "changed",
      "unchanged",
      "changed",
    ]);
    expect(prev?.comments.map((c) => sentBackMark(c, undefined, latest(1)))).toEqual([
      undefined,
      undefined,
      "unchanged",
    ]);
    // No send-back before, or one without a word: nothing to list.
    expect(previousOf([sent(1, "waiting")], { slug: "plan-approval", attempt: 1 })).toEqual({});
    expect(
      previousOf([sent(1, "rejected"), sent(2, "waiting")], { slug: "plan-approval", attempt: 2 }),
    ).toEqual({});
  });
});

describe("e2e_ux_15 a file window on an earlier version", () => {
  test("e2e_ux_15_an_attachment_older_than_the_latest_says_so_and_names_the_latest", () => {
    const kept = [{ name: "plan.md", fileId: "/attachment:plan.md@2" }, { name: "notes.md" }];
    expect(olderVersionOf("/attachment:plan.md@1", kept)).toEqual({
      shown: 1,
      latest: 2,
      latestPath: "/attachment:plan.md@2",
    });
    // The latest itself, a project file, an attachment with no known version: nothing to say.
    expect(olderVersionOf("/attachment:plan.md@2", kept)).toBeUndefined();
    expect(olderVersionOf("src/cli.ts", kept)).toBeUndefined();
    expect(olderVersionOf("/attachment:notes.md@1", kept)).toBeUndefined();
  });
});

describe("e2e_ux_16 a comment started from a line's number", () => {
  const rows: WebDiffRow[] = [
    { kind: "ctx", old: 1, new: 1, segs: [{ text: "const a = 1," }] },
    { kind: "add", new: 2, segs: [{ text: "  b = 2;" }] },
    { kind: "del", old: 2, segs: [{ text: "  c = 3;" }] },
  ];
  const at = (canComment: boolean): Commenting => ({
    comments: [],
    canComment,
    add: () => undefined,
    edit: () => undefined,
    drop: () => undefined,
  });
  const view = (canComment: boolean) =>
    render(
      h(
        ClientContext.Provider,
        { value: api },
        h(Viewer, {
          runId: "r1",
          file: { path: "src/a.ts", lines: 2 },
          since: undefined,
          diff: { kind: "rows", rows, truncated: false },
          at: at(canComment),
        }),
      ),
      root,
    );

  test("e2e_ux_16_a_line_number_offers_a_comment_where_one_can_be_made", () => {
    view(true);
    expect(body.find("can-comment")).toBeDefined();
    const numbers = body.all((e) => (e.getAttribute("class") ?? "").startsWith("rv-no"));
    expect(numbers.map((n) => n.getAttribute("title"))).toEqual([
      "Comment on line 1",
      "Comment on line 2",
      null,
    ]);
    view(false);
    expect(body.find("can-comment")).toBeUndefined();
    expect(
      body.all((e) => e.getAttribute("title")?.startsWith("Comment on line") === true),
    ).toEqual([]);
  });

  test("e2e_ux_16_a_selection_of_no_word_stands_for_its_lines", () => {
    expect([",", " ; ", "()", "a", "ok,", "1"].map(wordless)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});
