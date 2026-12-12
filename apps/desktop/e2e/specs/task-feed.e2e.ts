// The task screen of a run (packages/ui/src/task-feed.tsx) against the fake node's feeds (test/fake-feed.ts): a run's
// card on the board opens it, every attempt of a step is a card (the one that runs open), a card opens and closes, the
// run's panel is a window of the right column that the header's Run button folds and opens, its rail scrolls the
// feed to an attempt and opens it, the status of a card opens the run's window beside the board, and the gate that
// waits is pinned above the composer and decided there, reviewed in the windows of its files (comments on selected
// text, listed in the gate's card) with the composer as its comment field.
import { $, $$, browser, expect } from "@wdio/globals";
import { fakeNodeReceived, fakeSessions, setFakeNode } from "../../test/fake-node.ts";

const socket = () => process.env.KODEL_DESKTOP_NODE_SOCKET ?? "";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

const card = (key: string) => $(`#tf-feed [data-card="${key}"]`);
const runWindow = (run: string) => $(`[data-window="run:${run}"]`);
// A file's panel is named by its run, its path and the attempt it is seen since (`fileWinId`): found by the path.
const fileSel = (path: string) => `[data-window^="file:"][data-window*="${path}"]`;
const fileWindow = (path: string) => $(fileSel(path));

/**
 * A selection made in the page, as a person's drag leaves it: WebKitGTK's driver cannot drag over text or hold Shift
 * across actions, so the range is set with the page's own Selection and the mouseup that ends a drag is dispatched.
 */
const select = (start: string, end: string, word: string | null) =>
  browser.execute(
    (startSel: string, endSel: string, needle: string | null) => {
      const from = document.querySelector(startSel);
      const to = document.querySelector(endSel);
      if (!from || !to) throw new Error(`nothing to select at ${startSel}`);
      const texts = (el: Element) => {
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const out: Text[] = [];
        for (let n = walk.nextNode(); n; n = walk.nextNode()) out.push(n as Text);
        return out;
      };
      const range = document.createRange();
      if (needle) {
        const node = texts(from).find((t) => t.data.includes(needle));
        if (!node) throw new Error(`no "${needle}" at ${startSel}`);
        const at = node.data.indexOf(needle);
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
      } else {
        const first = texts(from)[0];
        const last = texts(to).at(-1);
        if (!first || !last) throw new Error("no text to select");
        range.setStart(first, 0);
        range.setEnd(last, last.data.length);
      }
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      to.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    },
    start,
    end,
    word,
  );
const selectIn = (at: string, word: string) => select(at, at, word);
const selectAcross = (from: string, to: string) => select(from, to, null);

/** The run's window opens with the feed where the centre keeps room; on a narrow window the Run button opens it. */
async function openRunWindow(run: string) {
  const win = runWindow(run);
  if (!(await win.isExisting())) {
    await $("#tf-run-toggle").click();
  }
  await expect(win.$("#tf-panel")).toBeDisplayed();
}

describe("the task screen", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
  });

  after(async () => {
    // The gate decided here waits again for the specs after this one.
    await setFakeNode(socket(), {
      feeds: "reset",
      sessions: { etude: fakeSessions().get("etude") ?? [] },
    });
    // Every panel, the file windows too: the open panels are kept across a restart, so the next spec would get them.
    for (let i = 0; i < 10 && (await $("[data-window] .ws-wx").isExisting()); i++) {
      await $("[data-window] .ws-wx").click();
    }
    await expect($("#ws-windows")).not.toBeExisting();
    await go("#/");
  });

  it("opens a run from Open on its card, with one card per attempt and the running one open", async () => {
    await $('[data-card="r-feed"] [data-open="r-feed"]').click();
    await expect($(".ws")).toHaveAttribute("data-route", "work");
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-feed");
    await expect(browser).toHaveUrl(expect.stringContaining("#/work/etude/r-feed"));
    for (const key of ["plan:1", "plan-approval:1", "implement:1", "tests:1", "implement:2"]) {
      await expect(card(key)).toBeExisting();
    }
    // Not started yet: on the rail, not in the feed.
    await expect(card("review:1")).not.toBeExisting();
    await expect(card("implement:2")).toHaveElementClass("open");
    await expect(card("implement:2")).toHaveAttribute("data-status", "running");
    await expect(card("implement:2")).toHaveText(expect.stringContaining("rounding to cents"));
    await expect(card("plan:1")).not.toHaveElementClass("open");
    await expect($("#tf-feed")).toHaveText(
      expect.stringContaining("run started · pipeline feature"),
    );
    // The feed opens with what the person asked, then the start.
    await expect($("#tf-ask")).toHaveText(expect.stringContaining("applyDiscount(cart, code)"));
    await expect($("#tf-feed .tf-col > :first-child")).toHaveAttribute("id", "tf-ask");
    await expect($("#tf-feed .tf-col > :nth-child(2)")).toHaveElementClass("tf-sys");
    // The run's panel is a window of the right column, not a column of the screen.
    await expect($("#ws-task-feed #tf-panel")).not.toBeExisting();
    await openRunWindow("r-feed");
    await expect(runWindow("r-feed").$(".ws-wk")).toHaveText("Run");
    await expect($("#tf-run-state")).toHaveText("running");
  });

  it("opens a done card to its numbers, files, log and result, and folds it again", async () => {
    const plan = card("plan:1");
    await plan.$(".tf-ch").click();
    await expect(plan).toHaveElementClass("open");
    await expect(plan.$(".tf-log")).toBeDisplayed();
    await expect(plan.$(".tf-log")).toHaveText(
      expect.stringContaining("docs/plans/discount-code.md"),
    );
    await expect(plan.$(".tf-art")).toHaveText("plan.md");
    // The files the attempt changed, from the node, open in a window on the right: the new plan reads as Markdown.
    const chip = plan.$('[data-files="attempt"]').$("button=discount-code.md");
    await chip.click();
    const doc = fileWindow("docs/plans/discount-code.md");
    // The Markdown's headings are drawn a step smaller than the window's title.
    await expect(doc.$(".rv-md h3")).toHaveText("Discount codes");
    await expect(doc.$(".ws-wt")).toHaveText(expect.stringContaining("discount-code.md"));
    // The same file again is the same window.
    await chip.click();
    await expect($$(fileSel("docs/plans/discount-code.md"))).toBeElementsArrayOfSize(1);
    await doc.$(".ws-wx").click();
    await expect(doc).not.toBeExisting();
    // A tool reads in words; its raw name stays in the tooltip.
    const kodel = plan.$('.tf-log .t[title="mcp__kodel__pipeline_complete_step"]');
    await expect(kodel).toHaveText("kodel · complete step");
    await expect(plan.$(".tf-log")).toHaveText(expect.stringContaining("load tools"));
    // The step's note to the person closes the card, as Markdown; no links lead away to the old screens.
    await expect(plan.$(".tf-result")).toHaveText(expect.stringContaining("applyDiscount in"));
    await expect(plan.$("a*=raw agent session")).not.toBeExisting();
    await expect(plan.$("a*=step details")).not.toBeExisting();
    await plan.$(".tf-ch").click();
    await expect(plan).not.toHaveElementClass("open");
  });

  it("scrolls the feed to an attempt from the rail of the run's window and opens it", async () => {
    await expect($('#tf-rail [data-go="implement:2"]')).toHaveElementClass("cur");
    await expect($('#tf-rail [data-go="review:1"]')).toBeDisabled();
    await $('#tf-rail [data-go="tests:1"]').click();
    const tests = card("tests:1");
    await expect(tests).toHaveElementClass("open");
    await expect(tests).toBeDisplayedInViewport();
    await expect(tests.$(".tf-out")).toHaveText(expect.stringContaining("Expected: 9.9"));
    // The run's changes come from the node, the plan written in the first step among them.
    await expect($("#tf-files")).toHaveText(expect.stringContaining("src/cart.js"));
    await expect($("#tf-files")).toHaveText(expect.stringContaining("discount-code.md"));
    await $('#tf-files .tf-file[data-path="src/cart.js"]').click();
    const cart = fileWindow("src/cart.js");
    await expect(cart.$(".rv-code")).toHaveText(expect.stringContaining("applyDiscount"));
    // A file of the run's window opens in that panel, over the run: back leads to the run again.
    await cart.$(".ws-pback").click();
    await expect(runWindow("r-feed").$("#tf-panel")).toBeDisplayed();
  });

  it("shows the technical details on demand, in the feed and the run's window", async () => {
    await expect($(".tf-tech")).not.toBeExisting();
    await $("#tf-tech").click();
    await expect($("#tf-feed")).toHaveText(expect.stringContaining("kw-r-feed"));
    await expect($("#tf-panel")).toHaveText(expect.stringContaining("r-feed"));
    await $("#tf-tech").click();
  });

  it("folds the run's window from the Run button and opens it again", async () => {
    await $("#tf-run-toggle").click();
    // Alone in the column it closes, and the feed takes the width; beside others it folds to its bar.
    await expect($("#tf-panel")).not.toBeExisting();
    await $("#tf-run-toggle").click();
    await expect(runWindow("r-feed").$("#tf-panel")).toBeDisplayed();
    await expect($("#tf-run-toggle")).toHaveAttribute("aria-pressed", "true");
  });

  it("opens the run's window beside the board from a card's status, and the feed from its rail", async () => {
    await runWindow("r-feed").$(".ws-wx").click();
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await $('[data-card="r-feed"] [data-status-of="r-feed"]').click();
    // The board stays in the centre, and so does its address.
    await expect($(".ws")).toHaveAttribute("data-route", "home");
    await expect(browser).toHaveUrl(expect.stringMatching(/#\/$/));
    await expect(runWindow("r-feed").$("#tf-rail")).toBeDisplayed();
    await expect($("#tf-feed")).not.toBeExisting();
    // A rail click with the feed not open opens it, then shows the attempt.
    await $('#tf-rail [data-go="tests:1"]').click();
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-feed");
    await expect(card("tests:1")).toHaveElementClass("open");
    await expect(card("tests:1")).toBeDisplayedInViewport();
  });

  it("pins the gate that waits above the composer and approves it there", async () => {
    await go("#/work/etude/r-gate");
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-gate");
    await openRunWindow("r-gate");
    const pin = $("#tf-pin-gate");
    await expect(pin).toBeDisplayed();
    await expect(pin).toHaveText(expect.stringContaining("Waiting for you: Final approval"));
    await expect(card("review:1")).toHaveAttribute("data-status", "waiting");
    await expect(runWindow("r-gate").$("#tf-run-state")).toHaveText("waiting for you");
    // The pin is one bar of buttons; what to decide is in the gate's card, open while it waits.
    await expect(pin.$('[data-review="gate"]')).not.toBeExisting();
    await expect(card("review:1")).toHaveElementClass("open");
    const review = card("review:1").$('[data-review="gate"]');
    // The note of the step that leads into the gate by the graph; the command that decides it is not shown.
    await expect(review.$('[data-note="implement:2"] .tf-words')).toHaveText(
      expect.stringContaining("What to decide:"),
    );
    await expect(review).not.toHaveText(expect.stringContaining("kodel gate"));
    // What changed since the gate before, each file opening in a window on the right.
    await expect(review).toHaveText(expect.stringContaining("Changed since Plan approval"));
    await review.$('#tf-gate-files .tf-file[data-path="src/cart.js"]').click();
    await expect(fileWindow("src/cart.js").$(".rv-code")).toHaveText(
      expect.stringContaining("applyDiscount"),
    );
    await fileWindow("src/cart.js").$(".ws-wx").click();
    // The buttons are pills on one line: none is taller than one line of text. No separate review screen.
    const reject = await $("#tf-gate-reject").getSize();
    expect(reject.height).toBeLessThan(40);
    await expect($("#tf-gate-review")).not.toBeExisting();
    // While the gate waits the composer asks the agent about the step; it answers in the feed and the gate waits on.
    await expect($("#tf-text")).toHaveAttribute(
      "placeholder",
      "Answer the agent or ask about this step",
    );
    await $("#tf-text").setValue("Why round at the end?");
    await browser.keys("Enter");
    await expect($("#tf-feed")).toHaveText(
      expect.stringContaining('About "Why round at the end?"'),
    );
    await expect(card("review:1")).toHaveAttribute("data-status", "waiting");
    await expect(pin).toBeDisplayed();
    // Send back asks first: with no comment on a file, the overall comment is required.
    await $("#tf-gate-reject").click();
    const panel = $("#tf-gate-confirm-panel");
    await expect(panel).toHaveText(expect.stringContaining("Are you sure?"));
    await expect($("#tf-gate-send-back")).toBeDisabled();
    await $("#tf-gate-cancel").click();
    await expect(panel).not.toBeExisting();
    // Approve with no comment: Approve and Cancel.
    await $("#tf-gate-approve").click();
    await expect($("#tf-gate-comments-carry")).not.toBeExisting();
    await $("#tf-gate-approve-confirm").click();
    await expect(pin).not.toBeExisting();
    const asked = await fakeNodeReceived(socket());
    expect(asked[0]).toEqual({
      kind: "question",
      run: "r-gate",
      node: "review",
      text: "Why round at the end?",
    });
    await expect(card("review:1")).toHaveAttribute("data-status", "approved");
    await expect(runWindow("r-gate").$("#tf-run-state")).toHaveText("completed");
  });

  it("reviews a gate in the file windows: comments on selected text, listed in the card, then sends it back", async () => {
    // The run's screens share one stream, which ended when the test before approved the gate: close them all, so
    // the feed reads the node again once the gate waits again.
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    if (await runWindow("r-gate").isExisting()) await runWindow("r-gate").$(".ws-wx").click();
    await expect(runWindow("r-gate")).not.toBeExisting();
    await setFakeNode(socket(), {
      feeds: "reset",
      sessions: { etude: fakeSessions().get("etude") ?? [] },
    });
    // The old address of the review screen opens the feed.
    await go("#/work/etude/r-gate/review/review");
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-gate");
    await expect($("#ws-review")).not.toBeExisting();
    await expect($("#tf-pin-gate")).toBeDisplayed();
    const review = card("review:1").$('[data-review="gate"]');
    await expect(review.$("#tf-gate-comments")).toHaveText(expect.stringContaining("None yet"));
    // The plan opens from the gate's card in a window on the right, drawn.
    await review.$('[data-files="artifacts"] .tf-art[data-file="/attachment:plan.md@1"]').click();
    const plan = fileWindow("/attachment:plan.md@1");
    await expect(plan.$(".rv-md h3")).toHaveText("Discount codes");
    // A word of a list item (each item is a block of its own), selected: a Comment button by it opens the editor there.
    await selectIn(`${fileSel("/attachment:plan.md@1")} [data-block="9-9"] .md`, "rounded");
    await $("#rv-sel-comment").click();
    await plan.$(".rv-pop textarea").setValue("Say to which side.");
    await plan.$(".rv-pop [data-save-comment]").click();
    // Listed in the gate's card as a draft, with its place and quote; marked and counted in the window.
    const first = review.$('.tf-gcomment[data-at="plan.md:9"]');
    await expect(first).toHaveText(expect.stringContaining("rounded"));
    await expect(first).toHaveText(expect.stringContaining("Say to which side."));
    await expect(first).toHaveElementClass("draft");
    await expect(plan.$(".rv-count")).toHaveText("1");
    await expect(plan.$('[data-block="9-9"]')).toHaveElementClass("noted");
    // Lines of code: a selection over three of them.
    await review.$('#tf-gate-files .tf-file[data-path="src/cart.js"]').click();
    const cart = fileWindow("src/cart.js");
    await expect(cart.$(".rv-code")).toHaveText(expect.stringContaining("applyDiscount"));
    await selectAcross(
      `${fileSel("src/cart.js")} .rv-row[data-line="8"] .d-code`,
      `${fileSel("src/cart.js")} .rv-row[data-line="10"] .d-code`,
    );
    await $("#rv-sel-comment").click();
    await cart.$(".rv-pop textarea").setValue("Let the caller round.");
    await cart.$(".rv-pop [data-save-comment]").click();
    await expect(review.$('.tf-gcomment[data-at="src/cart.js:8-10"]')).toBeExisting();
    await expect(review.$("#tf-gate-comments")).toHaveAttribute("data-count", "2");
    // A press on a comment in the card shows its place in the window.
    await first.click();
    await expect(
      $(`${fileSel("/attachment:plan.md@1")} [data-block="9-9"][data-flash]`),
    ).toBeExisting();
    // Send back asks first: every comment, each opening its place, and an overall comment.
    await $("#tf-gate-reject").click();
    const panel = $("#tf-gate-confirm-panel");
    await expect(panel.$$(".tf-gcomment")).toBeElementsArrayOfSize(2);
    await expect(panel.$('.tf-gcomment[data-at="src/cart.js:8-10"]')).toHaveText(
      expect.stringContaining("Let the caller round."),
    );
    await $("#tf-gate-overall").setValue("Not yet.");
    await $("#tf-gate-send-back").click();
    await expect(card("review:1")).toHaveAttribute("data-status", "rejected");
    const received = await fakeNodeReceived(socket());
    expect(received.map((r) => (r.kind === "comment" ? r.location : r.kind))).toEqual([
      "attachment:plan.md@1:9",
      "src/cart.js:8-10",
      "check",
      "decision",
    ]);
    expect(received[0]).toMatchObject({ description: '"rounded" — Say to which side.' });
    expect(received.at(-1)).toMatchObject({ decision: "reject", reason: "Not yet." });
  });
});
