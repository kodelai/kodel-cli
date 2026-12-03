// A session on a task, with no pipeline (the Worker mode), against the fake node (`test/fake-node.ts`): opened from a
// task's window, it is the centre of the workspace and a row of the left column; the person talks to it and ends
// it. Where the engine's settings are not the committed ones, the node asks first.
import { $, browser, expect } from "@wdio/globals";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

describe("a session on a task", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
  });

  it("opens from a task's window in the centre, takes a message and ends", async () => {
    await go("#/task/T-2?project=etude");
    const win = $('[data-window="task:T-2"]');
    await expect(win.$(".ws-tp-title")).toBeDisplayed();
    await win.$('[data-session-start="T-2"]').click();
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
    // The task's window lists it.
    await expect(win.$(".ws-tp-run[data-worker]")).toBeDisplayed();

    await $("#ws-worker-text").setValue("Add the date too.");
    await $("#ws-worker-send").click();
    await expect($("#ws-worker-feed")).toHaveText(
      expect.stringContaining('Fake agent: working on "Add the date too."'),
    );
    await $("#ws-worker-stop").click();
    await expect($("#ws-worker-ended")).toBeDisplayed();
    await win.$(".ws-wx").click();
  });

  it("asks first where the engine's settings are not the committed ones", async () => {
    // The centre shows the home, not the session of the test before: the one this test opens is a new screen.
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await go("#/task/T-1?project=etude");
    const win = $('[data-window="task:T-1"]');
    await expect(win.$(".ws-tp-title")).toBeDisplayed();
    await win.$('[data-session-start="T-1"]').click();
    const sheet = $(".modal");
    await expect(sheet).toHaveText(expect.stringContaining("engines.claude.model"));
    await sheet.$("button*=Open anyway").click();
    await expect($("#ws-worker")).toBeDisplayed();
    await expect($("#ws-worker-where")).toHaveText(expect.stringContaining("T-1"));
    await win.$(".ws-wx").click();
  });
});
