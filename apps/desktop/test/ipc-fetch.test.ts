import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { createNodeClient } from "@kodel-ai/node-client";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { NodeStreamMessage } from "../src/bridge.ts";
import { ipcFetch, NODE_ORIGIN, NodeTransportError } from "../src/node/ipc-fetch.ts";

afterEach(() => clearMocks());

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

/** Delivers `message` as the Rust side does: through the channel's callback, with its index. */
function send(channel: Channel<NodeStreamMessage>, index: number, message: NodeStreamMessage) {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { runCallback(id: number, d: unknown): void } }
  ).__TAURI_INTERNALS__;
  internals?.runCallback(channel.id, { message, index });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a call goes to node_fetch with its method, path, headers and body, and its answer is a Response", async () => {
  const calls: Call[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: args as Record<string, unknown> });
    return {
      status: 201,
      headers: [
        ["content-type", "application/json"],
        ["kodel-api", "1"],
      ],
      body: '{"ok":true,"key":"TASK-1"}',
    };
  });
  const res = await ipcFetch()(`${NODE_ORIGIN}/v1/projects/my%20app/tasks?x=1`, {
    method: "post",
    headers: { "content-type": "application/json" },
    body: '{"title":"t"}',
  });
  expect(calls).toEqual([
    {
      cmd: "node_fetch",
      args: {
        request: {
          method: "POST",
          path: "/v1/projects/my%20app/tasks?x=1",
          headers: [["content-type", "application/json"]],
          body: '{"title":"t"}',
        },
      },
    },
  ]);
  expect(res.status).toBe(201);
  expect(res.headers.get("kodel-api")).toBe("1");
  expect(await res.json()).toEqual({ ok: true, key: "TASK-1" });
});

test("a refusal of the node is an answer, and a status without a body has none", async () => {
  mockIPC((_cmd, args) => {
    const path = (args as { request: { path: string } }).request.path;
    return path === "/v1/inbox"
      ? { status: 204, headers: [], body: "" }
      : { status: 401, headers: [], body: '{"ok":false,"code":"not_paired"}' };
  });
  const refused = await ipcFetch()(`${NODE_ORIGIN}/v1/projects`);
  expect(refused.status).toBe(401);
  expect(await refused.json()).toMatchObject({ code: "not_paired" });
  const empty = await ipcFetch()(`${NODE_ORIGIN}/v1/inbox`);
  expect(empty.status).toBe(204);
  expect(empty.body).toBeNull();
});

test("a call that does not reach the node rejects with the shell's code", async () => {
  mockIPC(() => {
    throw { code: "NODE_UNREACHABLE", message: "no node answers at /x/node.sock" };
  });
  const error = await ipcFetch()(`${NODE_ORIGIN}/healthz`).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(NodeTransportError);
  expect(error).toBeInstanceOf(TypeError);
  expect(error).toMatchObject({
    code: "NODE_UNREACHABLE",
    message: "no node answers at /x/node.sock",
  });
});

test("only the node's own address and a text body are taken", async () => {
  const calls: string[] = [];
  mockIPC((cmd) => {
    calls.push(cmd);
  });
  const elsewhere = await ipcFetch()("http://127.0.0.1:4317/v1/projects").catch((e: unknown) => e);
  expect(elsewhere).toMatchObject({ code: "NODE_PATH_REFUSED" });
  const blob = await ipcFetch()(`${NODE_ORIGIN}/v1/projects/a/tasks`, {
    method: "POST",
    body: new Uint8Array([1]),
  }).catch((e: unknown) => e);
  expect(blob).toMatchObject({ code: "NODE_REQUEST_INVALID" });
  expect(calls).toEqual([]);
});

test("an abort gives up on the call", async () => {
  mockIPC(() => new Promise(() => undefined));
  const abort = new AbortController();
  const pending = ipcFetch()(`${NODE_ORIGIN}/healthz`, { signal: abort.signal });
  abort.abort();
  expect(await pending.catch((e: Error) => e.name)).toBe("AbortError");
  const already = await ipcFetch()(`${NODE_ORIGIN}/healthz`, { signal: abort.signal }).catch(
    (e: Error) => e.name,
  );
  expect(already).toBe("AbortError");
});

/** A mocked shell whose stream sends `messages` on the channel before `open` answers. */
function streamShell(messages: NodeStreamMessage[], status = 200) {
  const calls: Call[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: args as Record<string, unknown> });
    if (cmd === "node_stream_open") {
      const channel = (args as { channel: Channel<NodeStreamMessage> }).channel;
      messages.forEach((m, i) => {
        send(channel, i, m);
      });
      return { id: 7, status, headers: [["content-type", "text/event-stream"]] };
    }
    return null;
  });
  return calls;
}

test("a stream's body comes from the channel, also what came before open answered", async () => {
  const calls = streamShell([
    { kind: "chunk", text: "event: runs\n" },
    { kind: "chunk", text: "data: {}\n\n" },
    { kind: "end" },
  ]);
  const res = await ipcFetch()(`${NODE_ORIGIN}/v1/events`, {
    headers: { accept: "text/event-stream", "last-event-id": "3" },
  });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  expect(await res.text()).toBe("event: runs\ndata: {}\n\n");
  expect(calls[0]?.cmd).toBe("node_stream_open");
  expect(calls[0]?.args.path).toBe("/v1/events");
  expect(calls[0]?.args.headers).toEqual([
    ["accept", "text/event-stream"],
    ["last-event-id", "3"],
  ]);
});

test("a stream that breaks off errors its body with the shell's code", async () => {
  streamShell([
    { kind: "chunk", text: "data: a\n\n" },
    { kind: "error", code: "NODE_STREAM_BROKEN", message: "the stream broke off" },
  ]);
  const res = await ipcFetch()(`${NODE_ORIGIN}/v1/events`, {
    headers: { accept: "text/event-stream" },
  });
  const error = await res.text().catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "NODE_STREAM_BROKEN" });
});

test("cancelling the body or aborting closes the stream in the shell", async () => {
  const calls = streamShell([{ kind: "chunk", text: "data: a\n\n" }]);
  const res = await ipcFetch()(`${NODE_ORIGIN}/v1/events`, {
    headers: { accept: "text/event-stream" },
  });
  await res.body?.cancel();
  await tick();
  expect(calls.filter((c) => c.cmd === "node_stream_close")).toEqual([
    { cmd: "node_stream_close", args: { id: 7 } },
  ]);

  const again = streamShell([]);
  const abort = new AbortController();
  const aborted = await ipcFetch()(`${NODE_ORIGIN}/v1/events`, {
    headers: { accept: "text/event-stream" },
    signal: abort.signal,
  });
  const reading = aborted.text().catch((e: Error) => e.name);
  abort.abort();
  expect(await reading).toBe("AbortError");
  await tick();
  expect(again.filter((c) => c.cmd === "node_stream_close")).toHaveLength(1);
});

test("a stream given up on while it opens is closed once its id is known", async () => {
  const calls: Call[] = [];
  let answer: (value: unknown) => void = () => undefined;
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: args as Record<string, unknown> });
    if (cmd === "node_stream_open") return new Promise((resolve) => (answer = resolve));
    return null;
  });
  const abort = new AbortController();
  const opening = ipcFetch()(`${NODE_ORIGIN}/v1/events`, {
    headers: { accept: "text/event-stream" },
    signal: abort.signal,
  });
  await tick();
  abort.abort();
  expect(await opening.catch((e: Error) => e.name)).toBe("AbortError");
  answer({ id: 9, status: 200, headers: [] });
  await tick();
  expect(calls.filter((c) => c.cmd === "node_stream_close")).toEqual([
    { cmd: "node_stream_close", args: { id: 9 } },
  ]);
});

test("node-client reads the node's stream over the IPC and reconnects with the last event id", async () => {
  const opens: Call[] = [];
  mockIPC((cmd, args) => {
    if (cmd !== "node_stream_open") return null;
    opens.push({ cmd, args: args as Record<string, unknown> });
    const channel = (args as { channel: Channel<NodeStreamMessage> }).channel;
    const n = opens.length;
    send(channel, 0, {
      kind: "chunk",
      text: `id: ${n}\nevent: runs\ndata: {"n":${n}}\n\nretry: 1\n\n`,
    });
    send(channel, 1, { kind: "end" });
    return { id: n, status: 200, headers: [["content-type", "text/event-stream"]] };
  });
  const client = createNodeClient({
    baseUrl: NODE_ORIGIN,
    auth: { kind: "transport" },
    fetch: ipcFetch(),
  });
  const got: string[] = [];
  await new Promise<void>((resolve) => {
    const stream = client.nodeEvents({
      events: {
        runs: (data) => {
          got.push(data);
          if (got.length === 2) {
            stream.close();
            resolve();
          }
        },
      },
    });
  });
  expect(got).toEqual(['{"n":1}', '{"n":2}']);
  expect(opens[0]?.args.headers).toEqual([["accept", "text/event-stream"]]);
  expect(opens[1]?.args.headers).toEqual([
    ["accept", "text/event-stream"],
    ["last-event-id", "1"],
  ]);
});

test("the wait a client asks for goes to node_fetch as its timeout, not to the node as a header", async () => {
  const calls: Call[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: args as Record<string, unknown> });
    return {
      status: 200,
      headers: [],
      body: '{"ok":true,"path":"/Users/me/repo","url":"https://h/o/repo.git"}',
    };
  });
  const client = createNodeClient({
    baseUrl: NODE_ORIGIN,
    auth: { kind: "transport" },
    fetch: ipcFetch(),
  });
  expect(await client.cloneProject({ url: "https://h/o/repo.git", path: "/Users/me" })).toEqual({
    path: "/Users/me/repo",
    url: "https://h/o/repo.git",
  });
  const request = calls[0]?.args.request as {
    path: string;
    headers: [string, string][];
    timeoutMs?: number;
  };
  expect(request.path).toBe("/v1/projects/clone");
  expect(request.timeoutMs).toBe(120_000);
  expect(request.headers.map(([name]) => name)).toEqual(["content-type"]);
});

test("a remote node's calls and streams name it, and this machine's name none", async () => {
  const calls: Call[] = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args: args as Record<string, unknown> });
    if (cmd === "node_stream_open") return { id: 1, status: 200, headers: [] };
    return { status: 200, headers: [], body: "{}" };
  });
  await ipcFetch(undefined, "build-box")(`${NODE_ORIGIN}/v1/projects`);
  const stream = await ipcFetch(undefined, "build-box")(`${NODE_ORIGIN}/v1/events`, {
    headers: { accept: "text/event-stream" },
  });
  await stream.body?.cancel();
  await ipcFetch(undefined, "local")(`${NODE_ORIGIN}/v1/projects`);
  expect(calls[0]).toEqual({
    cmd: "node_fetch",
    args: { request: { node: "build-box", method: "GET", path: "/v1/projects", headers: [] } },
  });
  expect(calls[1]?.cmd).toBe("node_stream_open");
  expect(calls[1]?.args.node).toBe("build-box");
  expect(calls[1]?.args.path).toBe("/v1/events");
  const local = calls.find((c, i) => i > 1 && c.cmd === "node_fetch");
  expect(local?.args).toEqual({ request: { method: "GET", path: "/v1/projects", headers: [] } });
});
