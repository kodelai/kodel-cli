// The home of the workspace against the fake node (`test/fake-node.ts`): the board puts the tasks and runs of
// `etude` in their columns, a task card opens its window, and the input of a new session makes a task for a worker.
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
    // T-3 waits for a person's approval, T-2 is approved and etude's serve is on, T-1 is worked by r-gate.
    await expect(column("backlog").$('[data-card="T-3"]')).toBeDisplayed();
    await expect(column("queue").$('[data-card="T-2"]')).toBeDisplayed();
    await expect(column("running").$('[data-card="r-work"]')).toBeDisplayed();
    await expect(column("waiting").$('[data-card="r-gate"]')).toHaveText(
      expect.stringContaining("T-1"),
    );
    await expect(cards("done")).toBeElementsArrayOfSize(0);
    await expect($('[data-card="T-1"]')).not.toBeExisting();
    await expect($('[data-card="T-4"]')).not.toBeExisting();
  });

  it("opens a task card's window on the right and a run card's run", async () => {
    await column("queue").$('[data-card="T-2"]').click();
    await expect($('[data-window="task:T-2"]')).toBeDisplayed();
    await expect($(".ws")).toHaveAttribute("data-route", "home");
    await $('[data-window="task:T-2"] .ws-wx').click();
    await column("running").$('[data-card="r-work"]').click();
    await expect($(".ws")).toHaveAttribute("data-route", "run");
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-board")).toBeDisplayed();
  });

  it("sends nothing to the manager yet, and says so", async () => {
    await expect($("#ws-mode-manager")).toHaveAttribute("aria-pressed", "true");
    await $("#ws-new-text").setValue("What waits for me?");
    await expect($("#ws-new-send")).toBeDisabled();
    await expect($("#ws-new-hint")).toHaveText(expect.stringContaining("manager"));
  });

  it("makes a task for a worker in the chosen project and opens it", async () => {
    await $("#ws-mode-worker").click();
    await expect($("#ws-new-send")).toBeDisabled();
    // The driver's own select sends no event, so the page would not see the choice: pick as a person does.
    await browser.execute(() => {
      const select = document.querySelector("#ws-new-project") as HTMLSelectElement;
      select.value = "etude";
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await $("#ws-new-text").setValue("Speed up the tests\nThey take too long.");
    await $("#ws-new-send").click();
    await expect($('[data-window="task:T-5"]')).toBeDisplayed();
    await expect($("#ws-new-text")).toHaveValue("");
    // A person made it, so it needs no approval: etude's serve starts it when a place is free.
    await expect(column("queue").$('[data-card="T-5"]')).toBeDisplayed();
  });
});
