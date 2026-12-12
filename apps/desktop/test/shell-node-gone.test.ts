/**
 * The shell notices that the open node went away (shell.tsx, `node/watch.ts`): the screens of a ready node read it
 * and hold its stream, and when the node is gone the shell checks it again and shows "Kodel is not running" in the
 * middle of the frame, which stays.
 */
import "./setup-window.ts";
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, expect, test } from "bun:test";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { h, render } from "preact";
import type { NodeStreamMessage } from "../src/bridge.ts";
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
  canDecide: true,
  canComment: true,
  canAsk: true,
  canCommentTask: true,
  canCreateTask: true,
  canCancel: true,
  canStartTask: true,
  canStopAgent: true,
  canChat: true,
};

interface FakeNode {
  /** Nothing answers on the socket any more. */
  gone: boolean;
  /** The node goes once the window's check has read its projects, before the screens read anything. */
  goneAfterCheck: boolean;
  /** The channels of the streams the window opened, in order. */
  streams: Channel<NodeStreamMessage>[];
  /** What the window asked over `node_fetch`, by path. */
  asked: string[];
}

function fakeShellIpc(): FakeNode {
  const node: FakeNode = { gone: false, goneAfterCheck: false, streams: [], asked: [] };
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
        node.asked.push(request.path);
        if (node.gone) {
          throw { code: "NODE_UNREACHABLE", message: "nothing listens on /test/node.sock" };
        }
        if (node.goneAfterCheck && request.path === "/v1/projects") node.gone = true;
        return {
          status: 200,
          headers: [
            ["content-type", "application/json"],
            ["kodel-api", "1"],
          ],
          body: JSON.stringify(EVERYTHING),
        };
      }
      case "node_stream_open":
        if (node.gone) {
          throw { code: "NODE_UNREACHABLE", message: "nothing listens on /test/node.sock" };
        }
        node.streams.push(a.channel as Channel<NodeStreamMessage>);
        return {
          id: node.streams.length,
          status: 200,
          headers: [
            ["content-type", "text/event-stream"],
            ["kodel-api", "1"],
          ],
        };
      case "cli_command_status":
        return { state: "installed", path: "/usr/local/bin/kodel" };
      case "kodel_version":
        throw { code: "KODEL_NOT_FOUND", message: "not in this test" };
      default:
        return null;
    }
  });
  return node;
}

/** Delivers `message` on a stream's channel as the Rust side does. */
function send(channel: Channel<NodeStreamMessage>, index: number, message: NodeStreamMessage) {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { runCallback(id: number, d: unknown): void } }
  ).__TAURI_INTERNALS__;
  internals?.runCallback(channel.id, { message, index });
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

test("a node whose stream breaks off shows not running in the middle of the frame", async () => {
  const node = fakeShellIpc();
  render(h(Shell, null), root);
  await until("the node ready", () => state() === "ready");
  await until("the node's stream", () => node.streams.length > 0);
  const frame = body.find("ws");
  const left = body.find("ws-left");
  expect(frame).toBeDefined();

  // The node is stopped: its stream ends and nothing answers any more.
  node.gone = true;
  const stream = node.streams[0];
  if (stream) send(stream, 0, { kind: "end" });

  await until("the notice", () => state() === "unreachable");
  expect(body.find("ws")).toBe(frame);
  expect(body.find("ws-left")).toBe(left);
  expect(body.find("ws-center")?.find("node-notice")?.getAttribute("data-state")).toBe(
    "unreachable",
  );
});

test("a node that goes away before its stream opens shows not running too", async () => {
  const node = fakeShellIpc();
  // Gone right after the check said ready: the screens' first reads fail, and no stream ever opens.
  node.goneAfterCheck = true;
  render(h(Shell, null), root);
  await until("the notice", () => state() === "unreachable");
  // The check said ready (the screens, shown only then, read the projects a second time), and no stream opened.
  expect(node.asked.filter((p) => p === "/v1/projects").length).toBeGreaterThanOrEqual(2);
  expect(node.streams).toEqual([]);
  expect(body.find("ws-center")?.find("node-notice")?.getAttribute("data-state")).toBe(
    "unreachable",
  );
});
