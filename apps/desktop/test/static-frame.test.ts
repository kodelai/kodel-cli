/**
 * The frame of the workspace stays through a switch of node (shell.tsx, `App` of `@kodel-ai/ui`): the left column, the
 * middle and the resizer are the same elements before, during and after it; the notice of a node being asked shows in
 * the middle of that frame, not in place of it; and nothing one node said is shown while, or after, another opens.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, expect, test } from "bun:test";
import type { ManagerView, NodeClient } from "@kodel-ai/node-client";
import { App, ClientContext, type Platform, PlatformContext } from "@kodel-ai/ui";
import { type ComponentChildren, h, render } from "preact";

/** A node that lists one project and one manager session named after it; every other call stays unanswered. */
function fakeClient(node: string): NodeClient {
  let project: string | undefined;
  const manager: ManagerView = {
    id: `m-${node}`,
    title: `manager of ${node}`,
    state: "running",
    started_at: 1,
    last_at: 1,
  } as ManagerView;
  const known: Record<string, unknown> = {
    setProject: (id: string) => {
      project = id;
    },
    project: () => project,
    projects: async () => [{ id: `p-${node}`, state: "active" }],
    me: async () => ({
      device: { id: "d", name: "test" },
      project: project ?? "",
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
    }),
    sessions: async () => ({ sessions: [], proposals: 0 }),
    inbox: async () => [],
    managers: async () => [manager],
    workers: async () => [],
  };
  return new Proxy(known, {
    get: (target, name: string) =>
      name in target
        ? target[name]
        : name.endsWith("Events")
          ? () => ({ close: () => undefined })
          : () => new Promise(() => undefined),
  }) as unknown as NodeClient;
}

const PLATFORM: Platform = {
  nodes: () => ({
    open: "a",
    rows: [
      { id: "a", name: "a", kind: "local", where: "this computer", state: "live", waiting: null },
    ],
    select: () => undefined,
    settings: () => undefined,
    add: () => undefined,
  }),
  sideFooter: h("span", { id: "test-foot" }, "foot"),
};

/** What the shell renders for node `node`: its client, and the notice while it is not ready. */
function shell(node: string, client: NodeClient, notice?: ComponentChildren) {
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(PlatformContext.Provider, { value: PLATFORM }, h(App, { node, notice })),
    ),
    body as unknown as Element,
  );
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const frame = () => ({
  ws: body.find("ws"),
  left: body.find("ws-left"),
  center: body.find("ws-center"),
  resize: body.find("#ws-resize-left"),
  picker: body.find("#ws-node-switch"),
  foot: body.find("#test-foot"),
});

const managers = () =>
  body
    .all((e: MiniElement) => e.hasAttribute("data-manager"))
    .map((e) => e.getAttribute("data-manager"));

afterEach(() => render(null, body as unknown as Element));

test("the frame stays the same elements through a switch of node, with the notice in its middle", async () => {
  const a = fakeClient("a");
  const b = fakeClient("b");
  const connecting = h("p", { id: "test-notice" }, "Connecting…");

  // The window opens: node a is asked first, then ready.
  shell("a", a, connecting);
  await settle();
  const first = frame();
  expect(first.ws).toBeDefined();
  expect(first.left).toBeDefined();
  expect(first.center?.find("#test-notice")).toBeDefined();
  expect(first.ws?.hasAttribute("data-pending")).toBe(true);
  expect(body.find("#ws-project-pending")).toBeDefined();

  shell("a", a);
  await settle();
  expect(managers()).toEqual(["m-a"]);
  expect(body.find("#test-notice")).toBeUndefined();
  expect(body.find("#ws-project")?.textContent).toContain("1 project");
  const ready = frame();
  for (const key of Object.keys(first) as (keyof typeof first)[]) {
    expect(ready[key]).toBe(first[key]);
  }

  // The person opens node b: while it is asked, the frame stands, its middle holds the notice, and nothing of a shows.
  shell("b", b, connecting);
  await settle();
  const during = frame();
  for (const key of Object.keys(first) as (keyof typeof first)[]) {
    expect(during[key]).toBe(first[key]);
  }
  expect(during.center?.find("#test-notice")).toBeDefined();
  expect(managers()).toEqual([]);
  expect(body.find("#ws-project-pending")).toBeDefined();
  expect(body.find("#ws-sessions")?.getAttribute("aria-busy")).toBe("true");

  // b is ready: its own sessions, in the same frame.
  shell("b", b);
  await settle();
  const after = frame();
  for (const key of Object.keys(first) as (keyof typeof first)[]) {
    expect(after[key]).toBe(first[key]);
  }
  expect(managers()).toEqual(["m-b"]);
  expect(body.find("#ws-sessions")?.getAttribute("aria-busy")).toBe("false");
});

test("a switch with no notice between still shows nothing of the node before", async () => {
  const a = fakeClient("a");
  const b = fakeClient("b");
  shell("a", a);
  await settle();
  expect(managers()).toEqual(["m-a"]);
  const left = body.find("ws-left");

  // The render that brings b in: what a said is not drawn for b, not even once.
  shell("b", b);
  expect(managers()).not.toContain("m-a");
  await settle();
  expect(managers()).toEqual(["m-b"]);
  expect(body.find("ws-left")).toBe(left);
});

test("a node that stops answering keeps what was on screen under its notice, and gets it back in place", async () => {
  const a = fakeClient("a");
  shell("a", a);
  await settle();
  expect(managers()).toEqual(["m-a"]);
  const before = frame();
  const middle = before.center?.childNodes.at(-1);
  expect(middle).toBeDefined();

  // The node restarts: the frame and the middle stay the same elements, the notice goes over them.
  const gone = h("p", { id: "test-gone" }, "The node does not answer");
  shell("a", a, gone);
  await settle();
  const during = frame();
  for (const key of Object.keys(before) as (keyof typeof before)[]) {
    expect(during[key]).toBe(before[key]);
  }
  expect(body.find("#ws-offline")?.find("#test-gone")).toBeDefined();
  expect(during.ws?.hasAttribute("data-pending")).toBe(false);
  expect(during.center?.childNodes.at(-1)).toBe(middle);
  expect(managers()).toEqual(["m-a"]);

  // It answers again: the notice goes, the same middle stays.
  shell("a", a);
  await settle();
  expect(body.find("#ws-offline")).toBeUndefined();
  expect(frame().center?.childNodes.at(-1)).toBe(middle);
  expect(managers()).toEqual(["m-a"]);
});
