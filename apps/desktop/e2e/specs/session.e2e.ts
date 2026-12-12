// A session on a task, with no pipeline (the Worker mode), against the fake node (`test/fake-node.ts`): opened from a
// task's card on the board, it is the centre of the workspace and a row of the left column; the person talks to it
// and ends it. Where the engine's settings are not the committed ones, the node asks first. The task's window lists
// no sessions: it leads to the feed of the task's run.
import { $, browser, expect } from "@wdio/globals";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

describe("a session on a task", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
  });

  it("opens from a task's card in the centre, takes a message and ends", async () => {
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await $('[data-card="T-2"] [data-session-start="T-2"]').click();
    const screen = $("#ws-worker");
    await expect(screen).toBeDisplayed();
    await expect(browser).toHaveUrl(expect.stringContaining("#/worker/etude/"));
    // The agent got the task as its first message, and answered.
    await expect($("#ws-worker-feed")).toHaveText(expect.stringContaining("Work on task T-2"));
    await expect($("#ws-worker-feed")).toHaveText(
      expect.stringContaining("Fake agent: working on"),
    );
    await expect($("#ws-worker-where")).toHaveText(expect.stringContaining("T-2"));
    await expect($("#ws-sessions [data-worker]")).toBeDisplayed();
    // The task's window does not list it.
    await go("#/task/T-2?project=etude");
    const win = $('[data-window="task:T-2"]');
    await expect(win.$(".ws-tp-title")).toBeDisplayed();
    await expect(win.$("[data-worker]")).not.toBeExisting();
    await expect(win.$("[data-session-start]")).not.toBeExisting();
    await win.$(".ws-wx").click();

    await $("#ws-worker-text").setValue("Add the date too.");
    await $("#ws-worker-send").click();
    await expect($("#ws-worker-feed")).toHaveText(
      expect.stringContaining('Fake agent: working on "Add the date too."'),
    );
  });

  it("asks first where the engine's settings are not the committed ones", async () => {
    // The centre shows the home, not the session of the test before: the one this test opens is a new screen.
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await $('[data-card="T-3"] [data-session-start="T-3"]').click();
    const sheet = $(".modal");
    await expect(sheet).toHaveText(expect.stringContaining("engines.claude.model"));
    await sheet.$("button*=Open anyway").click();
    await expect($("#ws-worker")).toBeDisplayed();
    await expect($("#ws-worker-where")).toHaveText(expect.stringContaining("T-3"));
  });
});
