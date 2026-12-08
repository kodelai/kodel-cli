import { describe, expect, test } from "bun:test";
import type { UpdateCheck } from "../src/bridge.ts";
import {
  afterCheck,
  CHECK_EVERY_MS,
  FIRST_CHECK_MS,
  scheduleChecks,
  updateView,
} from "../src/update.ts";

const check = (over: Partial<UpdateCheck> = {}): UpdateCheck => ({
  install: "replace",
  current: "0.1.0-beta.2",
  available: {
    version: "0.1.0-beta.3",
    notes: null,
    date: null,
    page: "https://github.com/kodelai/kodel/releases/tag/v0.1.0-beta.3",
  },
  node: "app",
  ...over,
});

describe("the app's updates", () => {
  test("only a newer release shows anything; a failed check is quiet", () => {
    expect(afterCheck(check({ available: null }))).toEqual({ kind: "none" });
    expect(afterCheck(check({ install: "none" }))).toEqual({ kind: "none" });
    expect(afterCheck({ code: "UPDATE_FAILED", message: "offline" })).toEqual({ kind: "none" });
    expect(afterCheck(check()).kind).toBe("available");
    expect(updateView({ kind: "none" })).toBeNull();
  });

  test("an app that replaces itself offers to install, and says what happens to the node", () => {
    const view = updateView({ kind: "available", check: check() });
    expect(view).toMatchObject({
      text: "Kodel 0.1.0-beta.3 is out.",
      action: "install",
      page: null,
    });
    expect(view?.note).toContain("runs and agents keep going");
    const theirs = updateView({ kind: "available", check: check({ node: "theirs" }) });
    expect(theirs?.note).toBe("Your node keeps the old kodel: restart it to run 0.1.0-beta.3.");
    expect(updateView({ kind: "available", check: check({ node: "none" }) })?.note).toBeNull();
  });

  test("a deb links to the release instead", () => {
    const view = updateView({ kind: "available", check: check({ install: "download" }) });
    expect(view).toMatchObject({
      action: "download",
      page: "https://github.com/kodelai/kodel/releases/tag/v0.1.0-beta.3",
    });
  });

  test("an install shows its progress, and a failure offers to try again", () => {
    const c = check();
    const text = (progress: Parameters<typeof updateView>[0]) => updateView(progress)?.text;
    expect(text({ kind: "installing", check: c, progress: null })).toBe("Starting the update…");
    expect(
      text({
        kind: "installing",
        check: c,
        progress: { step: "downloading", done: 50, total: 200 },
      }),
    ).toBe("Downloading… 25%");
    expect(
      text({
        kind: "installing",
        check: c,
        progress: { step: "downloading", done: 5, total: null },
      }),
    ).toBe("Downloading…");
    expect(
      text({ kind: "installing", check: c, progress: { step: "stopping_node", pid: 4 } }),
    ).toBe("Waiting for the node to finish what it is doing…");
    expect(text({ kind: "installing", check: c, progress: { step: "restarting" } })).toBe(
      "Restarting…",
    );
    expect(
      updateView({ kind: "installing", check: c, progress: { step: "installing" } })?.action,
    ).toBeNull();
    const failed = updateView({
      kind: "failed",
      check: c,
      error: { code: "UPDATE_FAILED", message: "bad signature" },
    });
    expect(failed).toMatchObject({
      action: "retry",
      text: "The update to 0.1.0-beta.3 failed: bad signature",
    });
  });

  test("checks come a little after the window opens, then every six hours, until stopped", () => {
    const timers: { fn: () => void; ms: number }[] = [];
    let checks = 0;
    const stop = scheduleChecks(() => checks++, {
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: () => {},
    });
    expect(timers.map((t) => t.ms)).toEqual([FIRST_CHECK_MS]);
    timers[0]?.fn();
    expect(checks).toBe(1);
    expect(timers[1]?.ms).toBe(CHECK_EVERY_MS);
    timers[1]?.fn();
    expect(checks).toBe(2);
    stop();
    timers[2]?.fn();
    expect(checks).toBe(2);
  });
});
