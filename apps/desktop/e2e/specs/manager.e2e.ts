// A manager session against the fake node (`test/fake-node.ts`, whose manager answers each message with one fixed
// line): started from the home with a task picked on the board, listed in the history, written to, and ended.
import { $, browser, expect } from "@wdio/globals";
import { reloadPage } from "../page.ts";

describe("a manager session", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-board")).toBeDisplayed();
  });

  it("starts from the home with a task put into its context", async () => {
    await $("#ws-mode-manager").click();
    await $('[data-card="T-2"] .ws-pk').click();
    await expect($('[data-card="T-2"] .ws-pk')).toHaveAttribute("aria-pressed", "true");
    await expect($('#ws-new-refs [data-ref="etude/T-2"]')).toBeDisplayed();
    await $("#ws-new-text").setValue("What does T-2 need?");
    await $("#ws-new-send").click();
    await expect($(".ws")).toHaveAttribute("data-route", "manager");
    const feed = $("#ws-manager-feed");
    await expect(feed).toHaveText(expect.stringContaining("What does T-2 need?"));
    await expect(feed).toHaveText(expect.stringContaining("about etude/T-2"));
    // It is in the history, as the session the centre shows.
    const row = $("#ws-sessions [data-manager]");
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(row).toHaveText(expect.stringContaining("What does T-2 need?"));
  });

  it("starts with the engine picked, and remembers the pick", async () => {
    // What an earlier run of the specs picked is not this test's start.
    await browser.execute(() => {
      localStorage.removeItem("kodel.manager.choice");
      location.hash = "#/";
    });
    await reloadPage();
    await expect($("#ws-board")).toBeDisplayed();
    await $("#ws-mode-manager").click();
    // The engines come from the node after the page has loaded.
    await $("#ws-new-engine").waitForExist();
    await expect($("#ws-new-engine")).toHaveAttribute("data-value", "claude");
    await $("#ws-new-engine").click();
    await $('#ws-new-engine-list button[data-value="codex"]').click();
    await $("#ws-new-text").setValue("Which runs failed today?");
    await $("#ws-new-send").click();
    await expect($("#ws-manager-state")).toHaveAttribute("title", expect.stringContaining("codex"));
    // A new page of the same device opens with the engine picked last.
    await reloadPage();
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-new-engine")).toHaveAttribute("data-value", "codex");
    await browser.execute(() => localStorage.removeItem("kodel.manager.choice"));
  });

  it("answers what is written to it", async () => {
    await $("#ws-sessions").$("a*=What does T-2 need?").click();
    await $("#ws-manager-text").setValue("And T-3?");
    await $("#ws-manager-send").click();
    await expect($("#ws-manager-feed")).toHaveText(
      expect.stringContaining('Fake manager: I read "And T-3?"'),
    );
    await expect($("#ws-manager-text")).toHaveValue("");
  });
});
