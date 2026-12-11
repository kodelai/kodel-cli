// Acting on a task from the workspace against the fake node (`test/fake-node.ts`): a start from a card of the board
// that the node confirms with a warning, a start from a task's window, a comment, and the board as a list.
import { $, browser, expect } from "@wdio/globals";
import { reloadPage } from "../page.ts";

const home = async () => {
  await browser.execute(() => {
    location.hash = "#/";
  });
  await expect($("#ws-board")).toBeDisplayed();
};

describe("starting a task", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await browser.execute(() => localStorage.removeItem("kodel.board.view"));
    await home();
  });

  it("asks before it starts past what the node says, and the run is then on the board", async () => {
    // T-3: the fake node answers its check with a warning (the node is full).
    await $('[data-card="T-3"] [data-start="T-3"]').click();
    const sheet = $(".modal");
    await expect(sheet).toHaveText(expect.stringContaining("serve.max_runs is reached"));
    await sheet.$("button*=Start anyway").click();
    await expect($('[data-column="running"] [data-card="r-T-3"]')).toBeDisplayed();
    await expect($('[data-card="T-3"]')).not.toBeExisting();
  });

  it("starts from a task's window, and comments on it", async () => {
    await browser.execute(() => {
      location.hash = "#/task/T-2?project=etude";
    });
    const win = $('[data-window="task:T-2"]');
    await expect(win.$(".ws-tp-title")).toBeDisplayed();
    await win.$("textarea").setValue("Mention the new board.");
    await win.$('[data-comment="T-2"]').click();
    await expect(win).toHaveText(expect.stringContaining("Mention the new board."));
    await win.$('[data-start="T-2"]').click();
    // No warning: the sheet only confirms.
    await $(".modal").$("button=Start").click();
    // The run that started opens: its feed in the centre, its window in the task's panel, over the task.
    await expect(browser).toHaveUrl(expect.stringContaining("#/work/etude/r-T-2"));
    const run = $('[data-window="run:r-T-2"]');
    await expect(run).toBeDisplayed();
    // Back in that panel is the task, which now leads to its run and offers no start.
    await run.$(".ws-pback").click();
    await expect(win.$('#ws-tp-open[data-open-run="r-T-2"]')).toBeDisplayed();
    await expect(win.$('[data-start="T-2"]')).not.toBeExisting();
    await win.$(".ws-wx").click();
    await expect(win).not.toBeExisting();
  });

  it("shows the board as a list, what waits first, and keeps the choice", async () => {
    await home();
    await $("#ws-view-list").click();
    await expect($("#ws-board")).toHaveAttribute("data-view", "list");
    await expect($('[data-column="waiting"] [data-card="r-gate"]')).toBeDisplayed();
    await reloadPage();
    await home();
    await expect($("#ws-board")).toHaveAttribute("data-view", "list");
    await $("#ws-view-kanban").click();
    await expect($("#ws-board")).toHaveAttribute("data-view", "kanban");
  });
});
