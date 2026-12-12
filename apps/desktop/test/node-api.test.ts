import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type Fetch, NODE_API_HEADER, NODE_API_VERSION } from "@kodel-ai/node-client";
import { API_HEADER, API_VERSION, probeNode } from "../src/node/api.ts";
import { NODE_ORIGIN, NodeTransportError } from "../src/node/ipc-fetch.ts";
import { type FakeNode, startFakeNode } from "./fake-node.ts";

let node: FakeNode;
beforeAll(async () => {
  node = await startFakeNode();
});
afterAll(() => node.close());
beforeEach(() => {
  node.mode = "ok";
});

/**
 * What the shell does for the window, in the test's own process: the call goes to the node's socket. A failure to
 * connect becomes the shell's `NODE_UNREACHABLE`, as `node_fetch` answers it.
 */
const overSocket =
  (socket: string): Fetch =>
  async (input, init) => {
    try {
      return await fetch(input.replace(NODE_ORIGIN, "http://localhost"), { ...init, unix: socket });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") throw e;
      throw new NodeTransportError("NODE_UNREACHABLE", String(e));
    }
  };

test("a node that speaks /v1 and lets the window in over its socket is ready", async () => {
  expect(await probeNode(node.socket, overSocket(node.socket))).toEqual({
    kind: "ready",
    where: node.socket,
  });
});

test("nothing on the socket is a node that is not running", async () => {
  node.mode = "down";
  expect((await probeNode(node.socket, overSocket(node.socket))).kind).toBe("unreachable");
  const none = `${node.socket}.none`;
  const state = await probeNode(none, overSocket(none));
  expect(state.kind).toBe("unreachable");
});

test("a node that does not answer in time is not running either", async () => {
  const hangs: Fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  expect(await probeNode("/s", hangs, 50)).toEqual({
    kind: "unreachable",
    where: "/s",
    detail: "no answer within 0.05 s",
  });
});

test("an answer without Kodel-Api is another API, with no version to name", async () => {
  node.mode = "no-header";
  expect(await probeNode(node.socket, overSocket(node.socket))).toEqual({
    kind: "api_mismatch",
    where: node.socket,
    got: null,
  });
});

test("a proxy's 502 without Kodel-Api is a node that is away, not another API", async () => {
  // Tailscale serve in front of a node that restarts: the address answers, nothing behind it does.
  for (const status of [502, 503, 504]) {
    const fake: Fetch = async () => new Response("Bad Gateway", { status });
    expect(await probeNode("https://box", fake)).toEqual({
      kind: "unreachable",
      where: "https://box",
      detail: `the address answers ${status}: no node behind it`,
    });
  }
  // Another answer without the header is still something that is not this node's API.
  const other: Fetch = async () => new Response("<html></html>", { status: 404 });
  expect(await probeNode("https://box", other)).toEqual({
    kind: "api_mismatch",
    where: "https://box",
    got: null,
  });
});

test("a node of another API version says which", async () => {
  node.mode = "other-version";
  expect(await probeNode(node.socket, overSocket(node.socket))).toEqual({
    kind: "api_mismatch",
    where: node.socket,
    got: "2",
  });
});

test("a node that refuses its socket as the way in is an older kodel", async () => {
  node.mode = "not-local";
  const state = await probeNode(node.socket, overSocket(node.socket));
  expect(state).toMatchObject({ kind: "error", code: "not_let_in" });
  expect(state.kind === "error" && state.message).toContain("Update kodel");
});

test("404 unknown_api_version is a mismatch even under the right header", async () => {
  const fake: Fetch = async (input) =>
    input.endsWith("/healthz")
      ? new Response('{"ok":true}', { headers: { "kodel-api": "1" } })
      : new Response('{"ok":false,"code":"unknown_api_version","message":"no"}', {
          status: 404,
          headers: { "kodel-api": "1" },
        });
  expect((await probeNode("/s", fake)).kind).toBe("api_mismatch");
});

test("an unexpected error of the node keeps its code and message", async () => {
  const fake: Fetch = async (input) =>
    input.endsWith("/healthz")
      ? new Response('{"ok":true}', { headers: { "kodel-api": "1" } })
      : new Response('{"ok":false,"code":"registry_broken","message":"cannot read"}', {
          status: 500,
          headers: { "kodel-api": "1" },
        });
  expect(await probeNode("/s", fake)).toEqual({
    kind: "error",
    where: "/s",
    code: "registry_broken",
    message: "cannot read",
  });
});

test("a refusal of the shell itself is an error, not a node that is away", async () => {
  const refused: Fetch = async () => {
    throw new NodeTransportError("NODE_PATH_REFUSED", "the window may not ask for that");
  };
  expect(await probeNode("/s", refused)).toEqual({
    kind: "error",
    where: "/s",
    code: "NODE_PATH_REFUSED",
    message: "the window may not ask for that",
  });
});

test("review_the_window_speaks_the_api_version_of_the_node_client", async () => {
  expect([API_VERSION, API_HEADER]).toEqual([NODE_API_VERSION, NODE_API_HEADER]);
  // one source: the window names no version of its own
  const source = await Bun.file(new URL("../src/node/api.ts", import.meta.url)).text();
  expect(source).not.toMatch(/API_VERSION = "\d+"/);
});
