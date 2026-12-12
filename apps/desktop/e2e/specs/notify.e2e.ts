// Notifications from the node's stream: a run that comes to a gate while the window is open is told once, through
// the app's `notify` command; what already waited when the window opened is not. An e2e build writes what it would
// show to the file `KODEL_DESKTOP_E2E_NOTIFY_LOG` names (`src-tauri/src/commands/notify.rs`), set by `wdio.conf.ts`.
import { existsSync, readFileSync } from "node:fs";
import { $, browser, expect } from "@wdio/globals";
import { type FakeSession, fakeSessions, setFakeNode } from "../../test/fake-node.ts";
import { reloadPage } from "../page.ts";

const socket = () => process.env.KODEL_DESKTOP_NODE_SOCKET ?? "";

const told = (): { title: string; body: string; target?: { node: string; run: string } }[] => {
  const log = process.env.KODEL_DESKTOP_E2E_NOTIFY_LOG ?? "";
  return existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l))
    : [];
};

describe("notifications", () => {
  after(async () => {
    await setFakeNode(socket(), { sessions: { etude: fakeSessions().get("etude") ?? [] } });
  });

  it("tells a new gate once, and not what waited when the window opened", async () => {
    const at = told().length;
    await reloadPage();
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#ws-nodes [data-live='true']")).toBeExisting();
    await browser.pause(500);
    // The run that waits at a gate when the window opens is not told.
    expect(told().length).toBe(at);
    const gate: FakeSession = {
      id: `r-new-${Date.now()}`,
      title: "Ship the release notes",
      pipeline: "dev",
      status: "waiting",
      need: "approve",
      step: "review",
      since: Date.now(),
      steps: [],
      log: [],
    };
    // The run that waited when the window opened is gone from the list; the new one waits at a gate.
    await setFakeNode(socket(), { sessions: { etude: [gate] } });
    await browser.waitUntil(() => told().length > at, {
      timeout: 10_000,
      timeoutMsg: "no notification was sent",
    });
    expect(told().slice(at)).toEqual([
      {
        title: "Waits for your decision: Ship the release notes",
        body: "etude · review",
        target: { node: "local", run: gate.id },
      },
    ]);
    // The same wait sent again is not told again.
    await setFakeNode(socket(), { sessions: { etude: [gate] } });
    await browser.pause(1_000);
    expect(told().length).toBe(at + 1);
    // The run fails: told once, with why.
    const failed: FakeSession = {
      id: gate.id,
      title: gate.title,
      pipeline: gate.pipeline,
      status: "failed",
      step: "build",
      reason: "tests failed",
      since: Date.now(),
      steps: [],
      log: [],
    };
    await setFakeNode(socket(), { sessions: { etude: [failed] } });
    await browser.waitUntil(() => told().length > at + 1, {
      timeout: 10_000,
      timeoutMsg: "the failure was not told",
    });
    expect(told().slice(at + 1)).toEqual([
      {
        title: "Failed: Ship the release notes",
        body: "etude · build\ntests failed",
        target: { node: "local", run: gate.id },
      },
    ]);
  });
});
