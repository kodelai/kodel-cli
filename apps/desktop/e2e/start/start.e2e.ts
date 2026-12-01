// No node runs: the window says it starts one, the app runs `kodel daemon run` (the fake of `test/fake-kodel.ts`)
// once, and the window shows the node's projects when it answers.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { $, $$, expect } from "@wdio/globals";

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
  it("starts kodel daemon when nothing answers, says so, then shows the node", async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "starting");
    await expect($("#node-state")).toHaveText(expect.stringContaining("Starting the Kodel node"));
    expect(starts()).toBe(1);
    writeFileSync(join(base(), "fake-kodel.go"), "");
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($$("section.project")).toBeElementsArrayOfSize(3);
    await expect($("a.row*=Add a --json flag")).toBeDisplayed();
    await expect($(".live.on")).toBeExisting();
    expect(starts()).toBe(1);
  });
});
