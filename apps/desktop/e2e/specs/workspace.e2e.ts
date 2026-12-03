// The workspace of the window (packages/ui/src/workspace.tsx) against the fake node: the sessions on the left lead
// to their run in the centre, the places of the left column open, the project switch narrows the sessions, and a
// task opens as a window on the right beside the place.
import { $, $$, browser, expect } from "@wdio/globals";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

const workspace = () => $(".ws");

describe("the workspace", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await go("#/");
  });

  it("opens on the new session and lists the sessions of every project", async () => {
    await expect(workspace()).toHaveAttribute("data-route", "home");
    await expect($("#ws-new")).toHaveAttribute("aria-current", "true");
    // The runs of the fake node; other specs may have started more.
    await expect($('#ws-sessions a[data-run="r-gate"]')).toBeDisplayed();
    await expect($('#ws-sessions a[data-run="r-work"]')).toBeDisplayed();
  });

  it("opens a session's run in the centre", async () => {
    await $("#ws-sessions").$("a*=Fix the login timeout").click();
    await expect(workspace()).toHaveAttribute("data-route", "run");
    await expect($("#ws-run")).toHaveAttribute("data-run", "r-work");
    await expect($('#ws-sessions a[data-run="r-work"]')).toHaveAttribute("aria-current", "true");
  });

  it("opens the places of the left column", async () => {
    await $("#ws-tasks").click();
    await expect(workspace()).toHaveAttribute("data-route", "tasks");
    await expect($("#ws-tasks-view")).toBeDisplayed();
    await $("#ws-new").click();
    await expect(workspace()).toHaveAttribute("data-route", "home");
  });

  it("narrows the sessions to one project and back", async () => {
    await $("#ws-project").click();
    await $('#ws-project-menu button[data-project="notes"]').click();
    await expect($("#ws-project")).toHaveText(expect.stringContaining("notes"));
    await expect($$("#ws-sessions a[data-run]")).toBeElementsArrayOfSize(0);
    await $("#ws-project").click();
    await $("#ws-project-menu").$("button*=All projects").click();
    await expect($('#ws-sessions a[data-run="r-work"]')).toBeDisplayed();
  });

  it("opens a task as a window beside the place, folds and closes it", async () => {
    await go("#/tasks");
    await expect(workspace()).toHaveAttribute("data-route", "tasks");
    await go("#/task/TASK-1");
    const win = $('[data-window="task:TASK-1"]');
    await expect(win).toBeDisplayed();
    // The place stays, and so does its address.
    await expect(workspace()).toHaveAttribute("data-route", "tasks");
    await expect(browser).toHaveUrl(expect.stringContaining("#/tasks"));
    await win.$(".ws-wtog").click();
    await expect(win).toHaveElementClass("folded");
    await win.$(".ws-wx").click();
    await expect(win).not.toBeExisting();
    await expect($("#ws-windows")).not.toBeExisting();
  });
});
