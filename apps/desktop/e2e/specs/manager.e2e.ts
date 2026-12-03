// A manager session against the fake node (`test/fake-node.ts`, whose manager answers each message with one fixed
// line): started from the home with a task picked on the board, listed in the history, written to, and ended.
import { $, browser, expect } from "@wdio/globals";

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

  it("answers what is written to it", async () => {
    await $("#ws-manager-text").setValue("And T-3?");
    await $("#ws-manager-send").click();
    await expect($("#ws-manager-feed")).toHaveText(
      expect.stringContaining('Fake manager: I read "And T-3?"'),
    );
    await expect($("#ws-manager-text")).toHaveValue("");
  });

  it("ends, and says the session is over", async () => {
    await $("#ws-manager-stop").click();
    await expect($("#ws-manager-ended")).toBeDisplayed();
    await expect($("#ws-manager-text")).not.toBeExisting();
    await expect($("#ws-manager-state")).toHaveText(expect.stringContaining("exited"));
  });
});
