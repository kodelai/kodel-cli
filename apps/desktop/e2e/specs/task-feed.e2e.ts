// The task screen of a run (packages/ui/src/task-feed.tsx) against the fake node's feeds (test/fake-feed.ts): a run's
// card on the board opens it, every attempt of a step is a card (the one that runs open), a card opens and closes, the
// rail of the run's panel scrolls the feed to an attempt and opens it, the status of a card opens the panel alone, and
// the gate that waits is pinned above the composer and decided there.
import { $, browser, expect } from "@wdio/globals";
import { fakeSessions, setFakeNode } from "../../test/fake-node.ts";

const socket = () => process.env.KODEL_DESKTOP_NODE_SOCKET ?? "";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

const card = (key: string) => $(`#tf-feed [data-card="${key}"]`);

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
    await expect($("#tf-run-state")).toHaveText("running");
  });

  it("opens a done card to its summary, numbers, log and links, and folds it again", async () => {
    const plan = card("plan:1");
    await plan.$(".tf-ch").click();
    await expect(plan).toHaveElementClass("open");
    await expect(plan.$(".tf-log")).toBeDisplayed();
    await expect(plan.$(".tf-log")).toHaveText(
      expect.stringContaining("docs/plans/discount-code.md"),
    );
    await expect(plan.$(".tf-art")).toHaveText("plan.md");
    await expect(plan.$("a*=raw agent session")).toHaveAttribute("href", "#/run/r-feed");
    await expect(plan.$("a*=step details")).toHaveAttribute("href", "#/run/r-feed/step/0");
    await plan.$(".tf-ch").click();
    await expect(plan).not.toHaveElementClass("open");
  });

  it("scrolls the feed to an attempt from the rail and opens it", async () => {
    await expect($('#tf-rail [data-go="implement:2"]')).toHaveElementClass("cur");
    await expect($('#tf-rail [data-go="review:1"]')).toBeDisabled();
    await $('#tf-rail [data-go="tests:1"]').click();
    const tests = card("tests:1");
    await expect(tests).toHaveElementClass("open");
    await expect(tests).toBeDisplayedInViewport();
    await expect(tests.$(".tf-out")).toHaveText(expect.stringContaining("Expected: 9.9"));
    await expect($("#tf-files")).toHaveText(expect.stringContaining("src/cart.js"));
  });

  it("shows the technical details on demand", async () => {
    await expect($(".tf-tech")).not.toBeExisting();
    await $("#tf-tech").click();
    await expect($("#tf-feed")).toHaveText(expect.stringContaining("kw-r-feed"));
    await $("#tf-tech").click();
  });

  it("opens the run's panel alone from a card's status, and the feed back from it", async () => {
    await go("#/");
    await $('[data-card="r-feed"] [data-status-of="r-feed"]').click();
    await expect(browser).toHaveUrl(expect.stringContaining("#/work/etude/r-feed/run"));
    await expect($("#ws-task-feed")).toHaveElementClass("only");
    await expect($("#tf-feed")).not.toBeExisting();
    await expect($("#tf-rail")).toBeDisplayed();
    await $("#tf-open-feed").click();
    await expect($("#tf-feed")).toBeDisplayed();
  });

  it("pins the gate that waits above the composer and approves it there", async () => {
    await go("#/work/etude/r-gate");
    await expect($("#ws-task-feed")).toHaveAttribute("data-run", "r-gate");
    const pin = $("#tf-pin-gate");
    await expect(pin).toBeDisplayed();
    await expect(pin).toHaveText(expect.stringContaining("Waiting for you: Final approval"));
    await expect(card("review:1")).toHaveAttribute("data-status", "waiting");
    await expect($("#tf-run-state")).toHaveText("waiting for you");
    // Sending back asks for a comment first, in place.
    await $("#tf-gate-reject").click();
    await expect($("#tf-gate-comment")).toBeDisplayed();
    await expect($("#tf-gate-send-back")).toBeDisabled();
    await pin.$("button=Cancel").click();
    await $("#tf-gate-approve").click();
    await expect(pin).not.toBeExisting();
    await expect(card("review:1")).toHaveAttribute("data-status", "approved");
    await expect($("#tf-run-state")).toHaveText("completed");
  });
});
