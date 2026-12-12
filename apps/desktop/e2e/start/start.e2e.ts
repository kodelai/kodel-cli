// No node runs and nothing is set up: the window asks where tasks run (the first run); on "On this computer" it says it
// starts a node, the app runs `kodel daemon run` (the fake of `test/fake-kodel.ts`) once, and the window shows the
// node's projects when it answers.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { $, $$, browser, expect } from "@wdio/globals";
import { reloadPage } from "../page.ts";

const base = () => {
  const dir = process.env.KODEL_STATE_DIR;
  if (!dir) throw new Error("wdio.start.conf.ts sets KODEL_STATE_DIR");
  return dir;
};

const starts = () => {
  const calls = join(base(), "fake-kodel.calls");
  return existsSync(calls)
    ? readFileSync(calls, "utf8")
        .split("\n")
        .filter((l) => l === "daemon run").length
    : 0;
};

describe("the app starts the node", () => {
  it("asks where tasks run on the first run, and starts nothing before the person says", async () => {
    await expect($("#onboarding")).toBeDisplayed();
    expect(starts()).toBe(0);
    await $("#onboarding-local").click();
  });

  it("starts kodel daemon when nothing answers, says so, then shows the node", async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "starting");
    await expect($("#node-state")).toHaveText(expect.stringContaining("Starting the Kodel node"));
    expect(starts()).toBe(1);
    writeFileSync(join(base(), "fake-kodel.go"), "");
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#ws-project")).toHaveText(expect.stringContaining("3 projects"));
    // The runs of the node are on its board (the left column lists no run).
    await expect($("#ws-board")).toBeDisplayed();
    await expect($("#ws-node[data-state='live']")).toBeExisting();
    expect(starts()).toBe(1);
  });

  it("does not start again a node that answered when the window opened and was stopped later", async () => {
    // A new page is a window that opens on a node that runs: it takes it as it is.
    await reloadPage();
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const record = JSON.parse(readFileSync(join(base(), "daemon", `${uid}.json`), "utf8"));
    process.kill(record.pid, "SIGTERM");
    await expect($("#node-state")).toHaveAttribute("data-state", "unreachable");
    await expect($("#node-start")).toBeDisplayed();
    // Past two of the window's checks (every 3 s): it offers the button, it starts nothing.
    await browser.pause(7_000);
    await expect($("#node-state")).toHaveAttribute("data-state", "unreachable");
    expect(starts()).toBe(1);
  });
});
