/**
 * The shell tells when the open node runs another release of kodel than the app (`node/build.ts`): a word under the node
 * switch at the top of the left column, the hint in its menu, and the node's screens open all the same.
 */
import "./setup-window.ts";
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");
// The theme button at the foot of the left column draws on the root element.
const doc = globalThis.document as unknown as { documentElement?: unknown };
doc.documentElement ??= { dataset: {} };

import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { h, render } from "preact";
import { Shell } from "../src/shell.tsx";

/** One answer that serves every `/v1` read of these screens: a node with one project and nothing in it. */
const EVERYTHING = {
  ok: true,
  projects: [{ id: "p", state: "active" }],
  entries: [],
  managers: [],
  workers: [],
  sessions: [],
  proposals: 0,
  device: { id: "d", name: "test" },
  project: "p",
  source: "project",
};

/** A window whose app runs kodel `app`, on a node that runs `build`. */
function fakeShellIpc(app: string, build: string) {
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case "node_config":
        return { socket: "/test/node.sock", canStart: false };
      case "nodes_list":
        return {
          current: "local",
          nodes: [{ id: "local", kind: "local", name: "This node", address: "" }],
          setup: { local: "on", onboarding: false, canStart: false },
        };
      case "node_fetch": {
        const request = a.request as { path: string };
        const answer =
          request.path === "/v1/node"
            ? { ok: true, node: { pid: 1, started: 0, build, url: "", mcp: false, ask: false } }
            : EVERYTHING;
        return {
          status: 200,
          headers: [
            ["content-type", "application/json"],
            ["kodel-api", "1"],
          ],
          body: JSON.stringify(answer),
        };
      }
      case "node_stream_open":
        return {
          id: 1,
          status: 200,
          headers: [
            ["content-type", "text/event-stream"],
            ["kodel-api", "1"],
          ],
        };
      case "cli_command_status":
        return { state: "installed", path: "/usr/local/bin/kodel" };
      case "kodel_version":
        return { version: app };
      default:
        return null;
    }
  });
}

const root = body as unknown as Element;
const state = () => body.find("#node-state")?.getAttribute("data-state");

async function until(what: string, ok: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (state ${state()})`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(() => {
  render(null, root);
  clearMocks();
});

test("a node of an older release is told under the node switch, and its screens open", async () => {
  fakeShellIpc("0.1.0-beta.3", "0.1.0-beta.2+3f4e38d");
  render(h(Shell, null), root);
  await until("the flag", () => body.find("#node-build-flag") !== undefined);
  expect(state()).toBe("ready");
  expect(body.find("#node-build-flag")?.textContent).toBe("Update the node");
  body.find("#ws-node-switch")?.fire("click");
  await until("the hint", () => body.find("#node-build-hint") !== undefined);
  const hint = body.find("#node-build-hint");
  expect(hint?.getAttribute("data-update")).toBe("node");
  expect(hint?.textContent).toContain(
    "This node runs kodel 0.1.0-beta.2, and this app 0.1.0-beta.3",
  );
});

test("a node of the app's own release is not told about", async () => {
  fakeShellIpc("0.1.0-beta.3", "0.1.0-beta.3+3f4e38d");
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  await until(
    "the app's kodel",
    () => body.find("#kodel-status")?.getAttribute("data-state") === "ok",
  );
  await new Promise((r) => setTimeout(r, 50));
  expect(body.find("#node-build-flag")).toBeUndefined();
  body.find("#ws-node-switch")?.fire("click");
  await until("the menu", () => body.find("#ws-node-menu") !== undefined);
  expect(body.find("#node-build-hint")).toBeUndefined();
});
