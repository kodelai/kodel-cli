import { $, browser, expect } from "@wdio/globals";

describe("the main window", () => {
  it("loads the app", async () => {
    // "Kodel", or "(n) Kodel" when n runs wait for a person.
    await expect(browser).toHaveTitle(expect.stringMatching(/^(\(\d+\) )?Kodel$/));
  });

  it("shows the version of kodel through the Rust command", async () => {
    const status = $("#kodel-status");
    await expect(status).toHaveAttribute("data-state", "ok");
    await expect(status).toHaveText("kodel 0.1.0");
  });

  it("asks the Rust side about the kodel command; an e2e build carries no kodel to install", async () => {
    await expect($("#cli-status")).toHaveText("This build carries no kodel to install.");
    await expect($("#cli-install")).not.toBeDisplayed();
  });

  it("refuses a command the window was not granted", async () => {
    const error = await browser.executeAsync((done: (e: string) => void) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<unknown> };
        }
      ).__TAURI_INTERNALS__;
      internals.invoke("plugin:shell|execute").then(
        () => done("allowed"),
        (e: unknown) => done(String(e)),
      );
    });
    expect(error).not.toBe("allowed");
  });
});
