// The settings of a project (packages/ui/src/settings.tsx) against the fake node: reached from the gear of a project in the project menu,
// they show where the tasks are kept and the adapter, and a change is saved to the node and read back.
import { $, browser, expect } from "@wdio/globals";

// The gear of a project in the project menu at the top of the left column.
const openSettings = async (project: string) => {
  await $("#ws-project").click();
  await $(`#ws-project-menu button[data-settings="${project}"]`).click();
};

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

describe("the settings of a project", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await go("#/");
  });

  it("opens from the gear in the project menu and shows where the tasks are kept", async () => {
    await openSettings("etude");
    await expect($(".ws")).toHaveAttribute("data-route", "settings");
    await expect($("#ws-set-tasks")).toBeDisplayed();
    await expect($('button[data-store="home"]')).toHaveAttribute("aria-pressed", "true");
    await expect($("#ws-set-folder")).toHaveText(expect.stringContaining("~/.kodel"));
    await expect($("#ws-set-save")).toBeDisabled();
  });

  it("saves a change and reads it back", async () => {
    await $('button[data-store="project"]').click();
    await expect($("#ws-set-moved")).toBeDisplayed();
    await $("#ws-set-prefix").setValue("ETU");
    await $("#ws-set-save").click();
    await expect($("#ws-set-saved")).toHaveText(expect.stringContaining("Saved"));
    await expect($("#ws-set-folder")).toHaveText(expect.stringContaining(".kodel/tasks"));
    // Read again from the node: leave and come back.
    await go("#/");
    await openSettings("etude");
    await expect($('button[data-store="project"]')).toHaveAttribute("aria-pressed", "true");
    await expect($("#ws-set-prefix")).toHaveValue("ETU");
  });

  it("refuses a prefix the adapter would not take, before asking the node", async () => {
    await $("#ws-set-prefix").setValue("e");
    await expect($("#ws-set-tasks")).toHaveText(expect.stringContaining("2 to 10 capital"));
    // Typed in lower case, it is shown in capitals: a one-letter prefix is still too short.
    await expect($("#ws-set-save")).toBeDisabled();
    await $("#ws-set-prefix").setValue("ETU");
  });

  it("sets the limits of the project's agents and reads them back", async () => {
    // The agents are a section of their own in the menu of the settings.
    await $('a[data-section="project:agents"]').click();
    await expect($("#ws-set-maxRuns")).toHaveValue("1");
    await expect($("#ws-set-max")).toHaveValue("");
    await $("#ws-set-max").setValue("65");
    await expect($("#ws-set-agents-problem")).toBeDisplayed();
    await expect($("#ws-set-save")).toBeDisabled();
    await $("#ws-set-max").setValue("3");
    await $("#ws-set-maxRuns").setValue("2");
    await $("#ws-set-save").click();
    await expect($("#ws-set-saved")).toHaveText(expect.stringContaining("Saved"));
    await go("#/");
    await openSettings("etude");
    await $('a[data-section="project:agents"]').click();
    await expect($("#ws-set-max")).toHaveValue("3");
    await expect($("#ws-set-maxRuns")).toHaveValue("2");
  });
});
