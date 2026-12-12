/**
 * A session started from the start of a session goes on in the same place (`packages/ui/src/session-place.tsx`): a
 * send to a manager hides the board at once and shows the person's words with "Starting"; once the manager has an id
 * the address names it and the same screen reads it, the words staying until its feed has them. A start that fails
 * gives the board back with the words still in its field.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, expect, test } from "bun:test";
import type { ManagerView, NodeClient } from "@kodel-ai/node-client";
import { App, ClientContext, type Platform, PlatformContext } from "@kodel-ai/ui";
import { h, render } from "preact";

// The workspace follows the address by `hashchange`: the test calls its listeners when the address changes.
const hashListeners = new Set<() => void>();
const g = globalThis as Record<string, unknown>;
const add = g.addEventListener as (type: string, l: () => void) => void;
g.addEventListener = (type: string, l: () => void) => {
  if (type === "hashchange") hashListeners.add(l);
  add(type, l);
};
const hashChanged = () => {
  for (const l of hashListeners) l();
};

interface Handlers {
  events: { message: (raw: string) => void };
}

/** A node with one project and no session; `startManager` answers when the test says. */
function fakeClient() {
  let project: string | undefined;
  let answer: { resolve: (m: ManagerView) => void; reject: (e: Error) => void } | undefined;
  const streams: { id: string; handlers: Handlers }[] = [];
  const known: Record<string, unknown> = {
    setProject: (id: string) => {
      project = id;
    },
    project: () => project,
    projects: async () => [{ id: "p", state: "active" }],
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
    managers: async () => [],
    managerEngines: async () => [
      { name: "claude", ready: true, installed: true, signed_in: "yes" as const },
    ],
    workers: async () => [],
    tasks: async () => [],
    startManager: () =>
      new Promise<ManagerView>((resolve, reject) => {
        answer = { resolve, reject };
      }),
    managerEvents: (id: string, handlers: Handlers) => {
      streams.push({ id, handlers });
      return { close: () => undefined };
    },
  };
  const client = new Proxy(known, {
    get: (target, name: string) =>
      name in target
        ? target[name]
        : name.endsWith("Events")
          ? () => ({ close: () => undefined })
          : () => new Promise(() => undefined),
  }) as unknown as NodeClient;
  return {
    client,
    streams,
    answer: () => {
      if (answer === undefined) throw new Error("no manager was started");
      return answer;
    },
  };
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
};

function shell(client: NodeClient) {
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(PlatformContext.Provider, { value: PLATFORM }, h(App, { node: "a" })),
    ),
    body as unknown as Element,
  );
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const type = (el: MiniElement, text: string) => {
  (el as unknown as { value: string }).value = text;
  el.fire("input");
};

afterEach(() => {
  render(null, body as unknown as Element);
  location.hash = "#/";
  localStorage.removeItem("kodel.draft.composer");
});

test("a send to a manager starts its session in place: the board goes, the words stay, the screen is kept", async () => {
  const node = fakeClient();
  shell(node.client);
  await settle();
  const field = body.find("#ws-new-text");
  expect(field).toBeDefined();
  type(field as MiniElement, "Why is CI red?");
  await settle();
  body.find("#ws-new-send")?.fire("click");
  await settle();

  // At once: the board is gone, the words and "Starting" show in the conversation.
  expect(body.find("#ws-home")).toBeUndefined();
  const screen = body.find("#ws-manager");
  expect(screen).toBeDefined();
  expect(body.find("#ws-manager-seed")?.textContent).toBe("Why is CI red?");
  expect(body.find("#ws-manager-working")?.textContent).toContain("Starting");

  // The manager has an id: the address names it, and the same screen reads it.
  node.answer().resolve({
    id: "m-new",
    title: "…",
    state: "starting",
    started_at: 1,
    last_at: 1,
  } as ManagerView);
  await settle();
  expect(location.hash).toBe("#/manager/m-new");
  hashChanged();
  await settle();
  expect(body.find("#ws-manager")).toBe(screen);
  expect(node.streams.map((s) => s.id)).toEqual(["m-new"]);
  expect(body.find("#ws-manager-seed")?.textContent).toBe("Why is CI red?");
  expect(localStorage.getItem("kodel.draft.composer")).toBeNull();

  // Its feed has the person's line: the words show once, from the feed.
  node.streams[0]?.handlers.events.message(
    JSON.stringify({
      v: 2,
      id: "e1",
      seq: 1,
      ts: 1,
      type: "message.person",
      turn: 1,
      text: "Why is CI red?",
    }),
  );
  await settle();
  expect(body.find("#ws-manager-seed")).toBeUndefined();
  const person = body.all((e) => (e.getAttribute("class") ?? "").includes("ws-msg-person"));
  expect(person.map((e) => e.textContent)).toEqual(["Why is CI red?"]);
  expect(body.find("#ws-manager")).toBe(screen);
});

test("a start that fails gives the board back with the words in its field", async () => {
  const node = fakeClient();
  shell(node.client);
  await settle();
  type(body.find("#ws-new-text") as MiniElement, "Plan the release");
  await settle();
  body.find("#ws-new-send")?.fire("click");
  await settle();
  expect(body.find("#ws-home")).toBeUndefined();

  node.answer().reject(new Error("no engine"));
  await settle();
  expect(body.find("#ws-home")).toBeDefined();
  const field = body.find("#ws-new-text") as unknown as { value?: string } & MiniElement;
  expect(field.value ?? field.getAttribute("value")).toBe("Plan the release");
  expect(location.hash).toBe("#/");
});
