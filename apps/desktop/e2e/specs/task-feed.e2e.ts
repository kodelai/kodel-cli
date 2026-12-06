// The task screen of a run (packages/ui/src/task-feed.tsx) against the fake node's feeds (test/fake-feed.ts): a run's
// card on the board opens it, every attempt of a step is a card (the one that runs open), a card opens and closes, the
// run's panel is a window of the right column that the header's Run button folds and opens, its rail scrolls the
// feed to an attempt and opens it, the status of a card opens the run's window beside the board, and the gate that
// waits is pinned above the composer and decided there, or reviewed in the centre (comments on lines, then a decision).
import { $, $$, browser, expect } from "@wdio/globals";
import { fakeNodeReceived, fakeSessions, setFakeNode } from "../../test/fake-node.ts";

const socket = () => process.env.KODEL_DESKTOP_NODE_SOCKET ?? "";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

const card = (key: string) => $(`#tf-feed [data-card="${key}"]`);
const runWindow = (run: string) => $(`[data-window="run:${run}"]`);
const fileWindow = (path: string) => $(`[data-window="file:${path}"]`);

/** The run's window opens with the feed where the centre keeps room; on a narrow window the Run button opens it. */
async function openRunWindow(run: string) {
  const win = runWindow(run);
  if (!(await win.isExisting()) || ((await win.getAttribute("class")) ?? "").includes("folded")) {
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
    for (const run of ["r-feed", "r-gate"]) {
      if (await runWindow(run).isExisting()) await runWindow(run).$(".ws-wx").click();
    }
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
    await expect($$('[data-window="file:docs/plans/discount-code.md"]')).toBeElementsArrayOfSize(1);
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
    await cart.$(".ws-wx").click();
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
    // The buttons are pills on one line: none is taller than one line of text.
    const reject = await $("#tf-gate-reject").getSize();
    expect(reject.height).toBeLessThan(40);
    // Sending back asks for a comment first, in place.
    await $("#tf-gate-reject").click();
    await expect($("#tf-gate-comment")).toBeDisplayed();
    await expect($("#tf-gate-send-back")).toBeDisabled();
    await pin.$("button=Cancel").click();
    await $("#tf-gate-approve").click();
    await expect(pin).not.toBeExisting();
    await expect(card("review:1")).toHaveAttribute("data-status", "approved");
    await expect(runWindow("r-gate").$("#tf-run-state")).toHaveText("completed");
  });

  it("reviews a gate in the centre: comments on a plan's block and a code range, then sends it back", async () => {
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
    await go("#/work/etude/r-gate");
    await expect($("#tf-pin-gate")).toBeDisplayed();
    await $("#tf-gate-review").click();
    const screen = $("#ws-review");
    await expect(screen).toHaveAttribute("data-gate", "review");
    await expect(browser).toHaveUrl(expect.stringContaining("#/work/etude/r-gate/review/review"));
    // What changed since the plan's approval first, the plan of the run among the artifacts, drawn.
    await expect($(".rv-list")).toHaveText(expect.stringContaining("Changed since Plan approval"));
    await expect($('.rv-item[data-file="src/cart.js"]')).toHaveText(expect.stringContaining("+8"));
    await expect($('.rv-file[data-path="/attachment:plan.md@1"] .rv-md h3')).toHaveText(
      "Discount codes",
    );
    // A block of the drawn Markdown is a comment on its lines of the source.
    await $('.rv-block[data-block="7-9"] .rv-no').click();
    await $('[data-editor="lines 7–9"] textarea').setValue("Keep the codes in a file.");
    await $("[data-save-comment]").click();
    await expect($('[data-at="lines 7–9"]')).toHaveText(expect.stringContaining("in a file"));
    // A range of code: a click on a line, Shift+click on another.
    await $('.rv-item[data-file="src/cart.js"]').click();
    await $('.rv-file[data-path="src/cart.js"] .rv-no[data-line="10"]').click();
    // One sequence holds Shift down through the click: WebKitGTK drops a key held by an earlier sequence.
    const eight = await $('.rv-file[data-path="src/cart.js"] .rv-no[data-line="8"]');
    await eight.scrollIntoView();
    const origin = { "element-6066-11e4-a23d-4f8e1df48d8b": eight.elementId };
    await browser.performActions([
      {
        type: "key",
        id: "kb",
        actions: [
          { type: "keyDown", value: "\uE008" },
          { type: "pause" },
          { type: "pause" },
          { type: "pause" },
          { type: "keyUp", value: "\uE008" },
        ],
      },
      {
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pause" },
          { type: "pointerMove", origin, x: 0, y: 0 },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
          { type: "pause" },
        ],
      },
    ]);
    await browser.releaseActions();
    await $('[data-editor="lines 8–10"] textarea').setValue("Let the caller round.");
    await $("[data-save-comment]").click();
    await expect($("#rv-summary")).toHaveText(expect.stringContaining("2 comments"));
    await $("#rv-overall").setValue("Not yet.");
    await $("#rv-send-back").click();
    // Back in the feed, the gate sent back; the node got the comments, then the decision with its reason.
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-gate");
    await expect(card("review:1")).toHaveAttribute("data-status", "rejected");
    const received = await fakeNodeReceived(socket());
    expect(received.map((r) => (r.kind === "comment" ? r.location : r.kind))).toEqual([
      "attachment:plan.md@1:7-9",
      "src/cart.js:8-10",
      "check",
      "decision",
    ]);
    expect(received.at(-1)).toMatchObject({ decision: "reject", reason: "Not yet." });
  });
});
