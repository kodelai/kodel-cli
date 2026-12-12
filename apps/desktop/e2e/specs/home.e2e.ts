// The home of the workspace against the fake node (`test/fake-node.ts`): the board puts the tasks and runs of
// `etude` in their columns, a task card opens its window, and the input of a new session makes a task for a worker
// and opens a session on it.
import { $, $$, browser, expect } from "@wdio/globals";

const column = (id: string) => $(`[data-column="${id}"]`);
const cards = (id: string) => $$(`[data-column="${id}"] [data-card]`);

describe("the home", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-board")).toBeDisplayed();
  });

  it("puts the tasks and the runs in their columns", async () => {
    // T-3 waits for a person's approval, T-2 is in the node's queue of etude, T-1 is worked by r-gate.
    await expect(column("backlog").$('[data-card="T-3"]')).toBeDisplayed();
    await expect(column("queue").$('[data-card="T-2"]')).toBeDisplayed();
    await expect(column("running").$('[data-card="r-work"]')).toBeDisplayed();
    await expect(column("waiting").$('[data-card="r-gate"]')).toHaveText(
      expect.stringContaining("T-1"),
    );
    // T-4 was closed in its tracker without a run: a card of its own in Done.
    await expect(cards("done")).toBeElementsArrayOfSize(1);
    await expect(column("done").$('[data-card="T-4"]')).toBeDisplayed();
    await expect($('[data-card="T-1"]')).not.toBeExisting();
  });

  it("pauses the queue and says so, then starts it again (TASK-ZDXQ)", async () => {
    const head = column("queue").$(".ws-qhead");
    await expect(head).toHaveAttribute("data-queue", "on");
    await head.$(".ws-qbtn").click();
    await expect(head).toHaveAttribute("data-queue", "paused");
    // The board does not name who paused it (3e18d94f).
    await expect(head).toHaveText(expect.stringContaining("paused"));
    await expect(column("queue").$('[data-card="T-2"]')).toHaveText(
      expect.stringContaining("paused"),
    );
    await head.$(".ws-qbtn").click();
    await expect(head).toHaveAttribute("data-queue", "on");
    await expect(column("queue").$('[data-card="T-2"]')).toHaveText(
      expect.stringContaining("queued"),
    );
  });

  it("opens a task's card beside the board, from a task card and from its run's card", async () => {
    await column("queue").$('[data-card="T-2"] .ws-cmain').click();
    const win = $('[data-window="task:T-2"]');
    await expect(win).toBeDisplayed();
    await expect(win).toHaveAttribute("data-project", "etude");
    await expect(win.$(".ws-tp-title")).toHaveText("Write the release notes");
    await expect(win.$(".ws-tp-body")).toHaveText(expect.stringContaining("since 0.1"));
    // The board stays in the centre.
    await expect($(".ws")).toHaveAttribute("data-route", "home");
    await expect($("#ws-board")).toBeDisplayed();
    await win.$(".ws-wx").click();
    // A run that works on a task opens that task, whose Open leads to the run.
    await column("waiting").$('[data-card="r-gate"] .ws-cmain').click();
    const t1 = $('[data-window="task:T-1"]');
    await expect(t1.$('#ws-tp-open[data-open-run="r-gate"]')).toBeDisplayed();
    await expect($(".ws")).toHaveAttribute("data-route", "home");
    await t1.$(".ws-wx").click();
  });

  it("opens the run of a card with no task", async () => {
    await column("running").$('[data-card="r-work"] .ws-cmain').click();
    await expect($(".ws")).toHaveAttribute("data-route", "run");
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-board")).toBeDisplayed();
  });

  it("opens a session for a worker in the chosen project, with no task", async () => {
    await $("#ws-mode-worker").click();
    await expect($("#ws-new-send")).toBeDisabled();
    await $("#ws-new-project").click();
    await $('#ws-new-project-list button[data-value="etude"]').click();
    await $("#ws-new-text").setValue("Why are the tests slow?");
    await $("#ws-new-send").click();
    // The session is the centre, with what was written as its first message, and no task was made.
    await expect($("#ws-worker")).toBeDisplayed();
    await expect($("#ws-worker-feed")).toHaveText(
      expect.stringContaining("Why are the tests slow?"),
    );
    await expect($("#ws-worker-where")).not.toHaveText(expect.stringContaining("T-5"));
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-new-text")).toHaveValue("");
    await expect(column("backlog").$('[data-card="T-5"]')).not.toBeExisting();
    await expect(column("queue").$('[data-card="T-5"]')).not.toBeExisting();
  });
});
