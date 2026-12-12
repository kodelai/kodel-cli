// The window against the fake `/v1` node on a unix socket (`test/fake-node.ts`): every call and the node's stream go
// through the Rust shell (`node_fetch`, `node_stream_open`), as they do against a real node. The spec changes the
// node's mode through its test handle on the same socket, and reloads the window where the shell's own check of the
// node is what is shown.
import { $, $$, browser, expect } from "@wdio/globals";
import {
  FAKE_PROJECTS,
  type FakeMode,
  type FakeProject,
  setFakeNode,
} from "../../test/fake-node.ts";
import { reloadPage } from "../page.ts";

const socket = () => {
  const path = process.env.KODEL_DESKTOP_NODE_SOCKET;
  if (!path)
    throw new Error("wdio.conf.ts starts the fake node and sets KODEL_DESKTOP_NODE_SOCKET");
  return path;
};

const setNode = (change: { mode?: FakeMode; projects?: FakeProject[] }) =>
  setFakeNode(socket(), change);

const nodeState = () => $("#node-state");

describe("the node over its socket", () => {
  after(async () => {
    await setNode({ mode: "ok", projects: FAKE_PROJECTS });
  });

  it("shows the node's projects and runs in the shared screens", async () => {
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
    await expect($("#ws-project")).toHaveText(expect.stringContaining("3 projects"));
    // The board is the home: a spec before this one may have left another place open.
    await browser.execute(() => {
      location.hash = "#/";
    });
    await expect($("#ws-board")).toBeDisplayed();
    // The node's stream reached the screens through the shell.
    await expect($("#ws-nodes [data-live='true']")).toBeExisting();
    // One run waits for a person: the inbox says so.
    await expect(browser).toHaveTitle("(1) Kodel");
  });

  it("keeps the screens current from the node's stream", async () => {
    await setNode({
      projects: [...FAKE_PROJECTS, { id: "added", state: "idle" }],
    });
    await expect($("#ws-project")).toHaveText(expect.stringContaining("4 projects"));
    await setNode({ projects: FAKE_PROJECTS });
    await expect($("#ws-project")).toHaveText(expect.stringContaining("3 projects"));
  });

  it("shows the first project added to a node that had none, without a reload", async () => {
    await setNode({ projects: [] });
    await reloadPage();
    // The left column stays; the middle adds a project.
    await expect($("#ws-onboarding #ws-ap-open")).toBeDisplayed();
    await setNode({ projects: FAKE_PROJECTS });
    // Asked again every few seconds: the page has no stream open while the node has no project.
    await expect($("#ws-project")).toHaveText(expect.stringContaining("3 projects"));
  });

  it("says when the node is not running, and finds it again by itself", async () => {
    // The node's stream ends: the shell, watching it, checks the node again.
    await setNode({ mode: "down" });
    await expect(nodeState()).toHaveAttribute("data-state", "unreachable");
    await expect(nodeState()).toHaveText(expect.stringContaining("node.sock"));
    await setNode({ mode: "ok" });
    // Asked again every few seconds, without a click.
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
    await expect($("#ws-project")).toHaveText(expect.stringContaining("3 projects"));
    await expect($("#ws-nodes [data-live='true']")).toBeExisting();
  });

  it("says the node is not running when nothing answers on its socket at start", async () => {
    await setNode({ mode: "down" });
    // A new start of the window: the shell checks the node again.
    await reloadPage();
    await expect(nodeState()).toHaveAttribute("data-state", "unreachable");
    await expect(nodeState()).toHaveText(expect.stringContaining("node.sock"));
    await setNode({ mode: "ok" });
    // Asked again every few seconds, without a click.
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
  });

  it("says the node speaks another API version", async () => {
    await setNode({ mode: "other-version" });
    await reloadPage();
    await expect(nodeState()).toHaveAttribute("data-state", "api_mismatch");
    await expect($("#node-api-detail")).toHaveText(expect.stringContaining("version 2"));
    await setNode({ mode: "no-header" });
    await $("#node-retry").click();
    await expect($("#node-api-detail")).toHaveText(
      expect.stringContaining("does not say which version"),
    );
  });

  it("says a node that does not take its socket as the way in is an older kodel", async () => {
    await setNode({ mode: "not-local" });
    await $("#node-retry").click();
    await expect(nodeState()).toHaveAttribute("data-state", "error");
    await expect(nodeState()).toHaveText(expect.stringContaining("Update kodel"));
    await setNode({ mode: "ok" });
    await $("#node-retry").click();
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
    await expect(browser).toHaveTitle("(1) Kodel");
  });
});
