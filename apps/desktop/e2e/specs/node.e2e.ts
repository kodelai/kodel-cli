// The window against the fake `/v1` node (`test/fake-node.ts`): its projects, a project in the shared screens,
// and each state the node can be in. The spec changes the node's mode through its test handle.
import { $, $$, browser, expect } from "@wdio/globals";

const nodeUrl = () => {
  const url = process.env.KODEL_DESKTOP_NODE;
  if (!url) throw new Error("wdio.conf.ts starts the fake node and sets KODEL_DESKTOP_NODE");
  return url;
};

async function setNode(change: { mode?: string; token?: string }) {
  const res = await fetch(`${nodeUrl()}/__test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(change),
  });
  if (!res.ok) throw new Error(`the fake node refused ${JSON.stringify(change)}`);
}

const nodeState = () => $("#node-state");

async function retry() {
  await $("#node-retry").click();
}

describe("the node", () => {
  after(async () => {
    await setNode({ mode: "ok", token: process.env.KODEL_DESKTOP_NODE_TOKEN });
  });

  it("lists the projects of the node", async () => {
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
    await expect($$(".project-row")).toBeElementsArrayOfSize(3);
    await expect($('.project-row[data-project="etude"]')).toBeEnabled();
    await expect($('.project-row[data-project="gone"]')).toBeDisabled();
    // One run of `etude` waits for a person: the node's stream says so.
    await expect($('.project-row[data-project="etude"] .project-waiting')).toHaveText("1");
  });

  it("opens a project in the shared screens and comes back", async () => {
    await $('.project-row[data-project="etude"]').click();
    await expect($('.project[data-project="etude"]')).toBeDisplayed();
    await expect($("a.row*=Add a --json flag")).toBeDisplayed();
    await expect($("a.row*=Fix the login timeout")).toBeDisplayed();
    await $("#back-to-projects").click();
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
  });

  it("says when the node is not running", async () => {
    await setNode({ mode: "down" });
    await expect(nodeState()).toHaveAttribute("data-state", "unreachable");
  });

  it("finds the node again by itself, and says it speaks another API version", async () => {
    await setNode({ mode: "other-version" });
    await expect(nodeState()).toHaveAttribute("data-state", "api_mismatch");
    await expect($("#node-api-detail")).toHaveText(expect.stringContaining("version 2"));
  });

  it("calls a node without the Kodel-Api header another API too", async () => {
    await setNode({ mode: "no-header" });
    await retry();
    await expect($("#node-api-detail")).toHaveText(
      expect.stringContaining("does not say which version"),
    );
  });

  it("says the device is not signed in when the node refuses its token", async () => {
    await setNode({ mode: "ok", token: "kt_another_device" });
    await retry();
    await expect(nodeState()).toHaveAttribute("data-state", "signed_out");
    await expect(nodeState()).toHaveText(expect.stringContaining("did not accept"));
  });

  it("shows the projects again once the node lets the device in", async () => {
    await setNode({ token: process.env.KODEL_DESKTOP_NODE_TOKEN });
    await retry();
    await expect(nodeState()).toHaveAttribute("data-state", "ready");
    // The window counts what waits for a person across the node's projects.
    await expect(browser).toHaveTitle("(1) Kodel");
  });
});
