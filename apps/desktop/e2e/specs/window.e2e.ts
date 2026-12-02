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

  it("asks the Rust side about the kodel command, and says nothing when there is none to install", async () => {
    // An e2e build carries no kodel: the foot of the workspace offers no command.
    await expect($("#kodel-status")).toBeDisplayed();
    await expect($("#cli-status")).not.toBeExisting();
    await expect($("#cli-install")).not.toBeExisting();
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

  it("sets the waiting count of the tray", async () => {
    expect(await call("tray_set_waiting", { count: 2 })).toBe("ok");
    expect(await call("tray_set_waiting", { count: 0 })).toBe("ok");
  });

  it("refuses a notification without a title", async () => {
    // A valid one would show a real notification on the machine that runs the tests.
    expect(await call("notify", { title: "", body: "x" })).toContain("NOTIFY_INVALID");
  });

  it("is granted none of the notification plugin's own API", async () => {
    expect(await call("plugin:notification|notify", { options: { title: "t" } })).toContain(
      "not allowed",
    );
  });
});

/** Calls `cmd` through the IPC of the page: "ok" if it resolves, else its error as text. */
async function call(cmd: string, args: Record<string, unknown>): Promise<string> {
  return browser.executeAsync(
    (cmd: string, args: Record<string, unknown>, done: (result: string) => void) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      internals.invoke(cmd, args).then(
        () => done("ok"),
        (e: unknown) => done(typeof e === "string" ? e : JSON.stringify(e)),
      );
    },
    cmd,
    args,
  );
}
