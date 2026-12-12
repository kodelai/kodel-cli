/**
 * The first run (TASK-NSHZ, `node/onboarding.tsx`): with nothing set up and no node answering here the window asks
 * where tasks run, and "On this computer" keeps the choice and starts this machine's node.
 */
import "./setup-window.ts";
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");
const doc = globalThis.document as unknown as { documentElement?: unknown };
doc.documentElement ??= { dataset: {} };

import { afterEach, expect, test } from "bun:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { h, render } from "preact";
import { Shell } from "../src/shell.tsx";

const root = body as unknown as Element;

async function until(what: string, ok: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(() => {
  render(null, root);
  clearMocks();
});

/** A window on a machine where nothing is set up; `canStart` says whether the app may start the node. */
function firstRun(canStart: boolean) {
  const calls: string[] = [];
  let local = "unknown";
  const list = () => ({
    current: "local",
    nodes: [{ id: "local", kind: "local", name: "This node", address: "" }],
    setup: { local, onboarding: local === "unknown", canStart },
  });
  mockIPC((cmd, args) => {
    calls.push(cmd);
    switch (cmd) {
      case "node_config":
        return { socket: "/test/node.sock", canStart };
      case "nodes_list":
        return list();
      case "node_setup":
        local = (args as { local: string }).local;
        return list();
      case "node_fetch":
        throw { code: "NODE_UNREACHABLE", message: "nothing listens" };
      case "node_start":
        throw { code: "NODE_START_FAILED", message: "no kodel in the test" };
      case "kodel_version":
        return { version: "0.1.0" };
      case "cli_command_status":
        return { state: "installed", path: "/usr/local/bin/kodel" };
      default:
        return null;
    }
  });
  return calls;
}

test("tasknshz_the_first_run_asks_and_this_computer_is_kept_and_started", async () => {
  const calls = firstRun(true);
  render(h(Shell, null), root);
  await until("the choice", () => body.find("#onboarding") !== undefined);
  expect(calls).not.toContain("node_start");
  const local = body.find("#onboarding-local");
  expect(local?.getAttribute("disabled")).toBeFalsy();
  local?.fire("click");
  await until("the node started", () => calls.includes("node_start"));
  expect(calls).toContain("node_setup");
  await until("the workspace", () => body.find("#onboarding") === undefined);
});

test("tasknshz_this_computer_is_greyed_where_the_app_may_not_start_a_node", async () => {
  firstRun(false);
  render(h(Shell, null), root);
  await until("the choice", () => body.find("#onboarding") !== undefined);
  expect(body.find("#onboarding-local")?.getAttribute("disabled")).toBeTruthy();
  expect(body.find("#onboarding-local")?.textContent).toContain("another node's socket");
  body.find("#onboarding-server")?.fire("click");
  await until("the pairing", () => body.find("#node-pair") !== undefined);
});
