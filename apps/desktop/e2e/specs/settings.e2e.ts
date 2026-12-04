// The settings of a project (packages/ui/src/settings.tsx) against the fake node: reached from the left column,
// they show where the tasks are kept and the adapter, and a change is saved to the node and read back.
import { $, browser, expect } from "@wdio/globals";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

describe("the settings of a project", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await go("#/");
  });

  it("opens from the left column and shows where the tasks are kept", async () => {
    await $("#ws-settings-link").click();
    await expect($(".ws")).toHaveAttribute("data-route", "settings");
    await expect($("#ws-set-tasks")).toBeDisplayed();
    await expect($('input[data-store="home"]')).toBeSelected();
    await expect($("#ws-set-folder")).toHaveText(expect.stringContaining("~/.kodel"));
    await expect($("#ws-set-save")).toBeDisabled();
  });

  it("saves a change and reads it back", async () => {
    await $('input[data-store="project"]').click();
    await expect($("#ws-set-moved")).toBeDisplayed();
    await $("#ws-set-prefix").setValue("ETU");
    await $("#ws-set-save").click();
    await expect($("#ws-set-saved")).toHaveText(expect.stringContaining("Saved"));
    await expect($("#ws-set-folder")).toHaveText(expect.stringContaining(".kodel/tasks"));
    // Read again from the node: leave and come back.
    await go("#/");
    await $("#ws-settings-link").click();
    await expect($('input[data-store="project"]')).toBeSelected();
    await expect($("#ws-set-prefix")).toHaveValue("ETU");
  });

  it("refuses a prefix the adapter would not take, before asking the node", async () => {
    await $("#ws-set-prefix").setValue("e");
    await expect($("#ws-set-tasks")).toHaveText(expect.stringContaining("2 to 10 capital"));
    // Typed in lower case, it is shown in capitals: a one-letter prefix is still too short.
    await expect($("#ws-set-save")).toBeDisabled();
  });
});
