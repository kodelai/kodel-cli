// A node on another machine (the second fake node of `wdio.conf.ts`, on a loopback TCP port): paired from the left
// column with its address and a code of `kodel web pair`, opened, and the main scenario walked there (the board, a
// task's pipeline, a task's session, a manager session, the live streams); then this machine's node again, a device revoked there, and
// the node forgotten.
import { $, browser, expect } from "@wdio/globals";
import { setFakeNode } from "../../test/fake-node.ts";
import { reloadPage } from "../page.ts";

// Set by `wdio.conf.ts`.
const REMOTE = process.env.KODEL_DESKTOP_E2E_REMOTE ?? "";
const REMOTE_CODE = process.env.KODEL_DESKTOP_E2E_REMOTE_CODE ?? "";
const REMOTE_PROJECT = process.env.KODEL_DESKTOP_E2E_REMOTE_PROJECT ?? "";
const REMOTE_SOCKET = process.env.KODEL_DESKTOP_E2E_REMOTE_SOCKET ?? "";
const REMOTE_ID = "127-0-0-1";

const go = (hash: string) =>
  browser.execute((h: string) => {
    location.hash = h;
  }, hash);

/** Opens the menu of the node switch at the top of the left column, if it is not open. */
async function nodeMenu() {
  if (!(await $("#ws-node-menu").isExisting())) await $("#ws-node-switch").click();
  await expect($("#ws-node-menu")).toBeDisplayed();
}

/** A node's row in the open menu of the node switch. */
const pick = (id: string) => $(`#ws-node-menu [data-node="${id}"]`);

/** Opens node `id` from the switch. */
async function choose(id: string) {
  await nodeMenu();
  await pick(id).$(".ws-nswpick").click();
}

describe("a remote node", () => {
  before(async () => {
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#node-state")).toHaveAttribute("data-node", "local");
  });

  after(async () => {
    // The next specs open on this machine's node with no remote one.
    await setFakeNode(REMOTE_SOCKET, { revoked: false, mode: "ok" });
  });

  it("lists this machine's node, open, at the top of the left column", async () => {
    await expect($("#ws-node")).toHaveAttribute("data-node", "local");
    await nodeMenu();
    await expect(pick("local")).toHaveAttribute("aria-current", "true");
    await expect(pick("local")).toHaveText(expect.stringContaining("This node"));
  });

  it("refuses a wrong code and pairs with the right one", async () => {
    await nodeMenu();
    await $("#node-add").click();
    await expect($("#node-pair")).toBeDisplayed();
    await $("#node-pair-address").setValue(REMOTE);
    await $("#node-pair-code").setValue("000-000");
    await $("#node-pair-submit").click();
    await expect($("#node-pair-error")).toHaveText(
      expect.stringContaining("did not take the code"),
    );
    await $("#node-pair-code").setValue(REMOTE_CODE);
    await $("#node-pair-name").setValue("Build box");
    await $("#node-pair-submit").click();
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#node-state")).toHaveAttribute("data-node", REMOTE_ID);
    await expect($("#ws-node")).toHaveAttribute("data-node", REMOTE_ID);
    await expect($("#ws-node")).toHaveAttribute("data-state", "live");
    await expect($("#ws-node-switch")).toHaveText(expect.stringContaining("Build box"));
    await nodeMenu();
    await expect(pick(REMOTE_ID)).toHaveAttribute("aria-current", "true");
    await $("#ws-node-switch").click();
  });

  it("shows the remote node's projects and board", async () => {
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await expect($("#ws-project")).toHaveText(expect.stringContaining("4 projects"));
    await $("#ws-project").click();
    await expect($(`#ws-project-menu button[data-project="${REMOTE_PROJECT}"]`)).toBeDisplayed();
    await $("#ws-project-menu").$("button*=All projects").click();
    await expect($('[data-card="T-2"]')).toBeDisplayed();
  });

  it("psbc adds a project there from here: a folder or a clone on that machine", async () => {
    await go("#/onboarding");
    await expect($("#ws-add-project")).toHaveAttribute("data-remote", "true");
    await expect($("#ws-ap-clone")).toHaveText(expect.stringContaining("on the node's machine"));
    await $("#ws-ap-clone").click();
    // The GitHub tab comes first where the node can sign in; an address is the other tab.
    await expect($("#ws-gh-connect")).toBeDisplayed();
    await $("#ws-ap-src-address").click();
    await expect($("#ws-ap-token")).toBeDisplayed();
  });

  it("runs a task's pipeline there", async () => {
    await go("#/");
    await expect($('[data-card="T-3"]')).toBeDisplayed();
    await $('[data-card="T-3"] [data-start="T-3"]').click();
    const sheet = $(".modal");
    await expect(sheet).toHaveText(expect.stringContaining("serve.max_runs is reached"));
    await sheet.$("button*=Start anyway").click();
    await expect($('[data-column="running"] [data-card="r-T-3"]')).toBeDisplayed();
  });

  it("opens a session on a task there, and its stream answers", async () => {
    // From the task's card on the board: the task's window starts no session.
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await $('[data-card="T-2"] [data-session-start="T-2"]').click();
    await expect($("#ws-worker")).toBeDisplayed();
    await expect($("#ws-worker-feed")).toHaveText(
      expect.stringContaining("Fake agent: working on"),
    );
    await $("#ws-worker-text").setValue("From afar.");
    await $("#ws-worker-send").click();
    await expect($("#ws-worker-feed")).toHaveText(
      expect.stringContaining('Fake agent: working on "From afar."'),
    );
  });

  it("starts a manager session there", async () => {
    await go("#/");
    await expect($("#ws-board")).toBeDisplayed();
    await $("#ws-mode-manager").click();
    await $("#ws-new-text").setValue("What waits on the build box?");
    await $("#ws-new-send").click();
    await expect($("#ws-manager-feed")).toHaveText(
      expect.stringContaining('Fake manager: I read "What waits on the build box?"'),
    );
  });

  it("switches to this machine's node and back", async () => {
    await choose("local");
    await expect($("#node-state")).toHaveAttribute("data-node", "local");
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#ws-project")).toHaveText(expect.stringContaining("3 projects"));
    await choose(REMOTE_ID);
    await expect($("#node-state")).toHaveAttribute("data-node", REMOTE_ID);
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#ws-project")).toHaveText(expect.stringContaining("4 projects"));
  });

  it("opens on the remote node again after a restart of the window's page", async () => {
    await reloadPage();
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await expect($("#node-state")).toHaveAttribute("data-node", REMOTE_ID);
  });

  it("says when the device was revoked there, and the node is not answering", async () => {
    await setFakeNode(REMOTE_SOCKET, { revoked: true });
    await reloadPage();
    await expect($("#node-state")).toHaveAttribute("data-state", "error");
    await expect($("#node-error-detail")).toHaveText(expect.stringContaining("not_paired"));
    await setFakeNode(REMOTE_SOCKET, { revoked: false, mode: "down" });
    await $("#node-retry").click();
    await expect($("#node-state")).toHaveAttribute("data-state", "unreachable");
    await expect($("#node-state")).toHaveText(expect.stringContaining(REMOTE));
    // The node switch stays at hand on the notice, and says the node is not answering.
    await expect($("#ws-node")).toHaveAttribute("data-state", "down");
    await nodeMenu();
    await expect(pick("local")).toBeDisplayed();
    await $("#ws-node-switch").click();
    await setFakeNode(REMOTE_SOCKET, { mode: "ok" });
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
  });

  it("forgets the remote node and opens this machine's", async () => {
    await nodeMenu();
    await pick(REMOTE_ID).$(".ws-nswgear").click();
    await expect($("#ws-readiness")).toBeDisplayed();
    await $("#node-forget-ask").click();
    await expect($("#node-forget")).toHaveText(expect.stringContaining("kodel web revoke fakedev"));
    await $("#node-forget-yes").click();
    await expect($("#node-state")).toHaveAttribute("data-node", "local");
    await expect($("#node-state")).toHaveAttribute("data-state", "ready");
    await nodeMenu();
    await expect(pick(REMOTE_ID)).not.toBeExisting();
    await $("#ws-node-switch").click();
  });
});
