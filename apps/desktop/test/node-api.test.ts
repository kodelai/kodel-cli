import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { probeNode, toProject } from "../src/node/api.ts";
import { environmentCredentials } from "../src/node/credentials.ts";
import { FAKE_PROJECTS, FAKE_TOKEN, type FakeNode, startFakeNode } from "./fake-node.ts";

let node: FakeNode;
beforeAll(async () => {
  node = await startFakeNode();
});
afterAll(() => node.close());
beforeEach(() => {
  node.mode = "ok";
  node.token = FAKE_TOKEN;
});

const signedIn = () => ({ address: node.url, token: FAKE_TOKEN });

test("a node that speaks /v1 and knows the device lists its projects", async () => {
  const state = await probeNode(signedIn());
  expect(state).toEqual({
    kind: "ready",
    address: node.url,
    projects: [
      { id: "etude", state: "active", serve: true, servingSince: 1_764_590_000_000 },
      { id: "notes", state: "idle", serve: false },
      { id: "gone", state: "missing", serve: false, reason: "the folder is not there" },
    ],
  });
});

test("nothing at the address is a node that is not running", async () => {
  node.mode = "down";
  const state = await probeNode(signedIn());
  expect(state.kind).toBe("unreachable");
});

test("a node that does not answer in time is not running either", async () => {
  const hangs = (_input: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  const state = await probeNode(signedIn(), hangs, 50);
  expect(state).toEqual({
    kind: "unreachable",
    address: node.url,
    detail: "no answer within 0.05 s",
  });
});

test("an answer without Kodel-Api is another API, with no version to name", async () => {
  node.mode = "no-header";
  expect(await probeNode(signedIn())).toEqual({
    kind: "api_mismatch",
    address: node.url,
    got: null,
  });
});

test("a node of another API version says which", async () => {
  node.mode = "other-version";
  expect(await probeNode(signedIn())).toEqual({
    kind: "api_mismatch",
    address: node.url,
    got: "2",
  });
});

test("404 unknown_api_version is a mismatch even under the right header", async () => {
  const fake = async (input: string) =>
    input.endsWith("/healthz")
      ? new Response('{"ok":true}', { headers: { "kodel-api": "1" } })
      : new Response('{"ok":false,"code":"unknown_api_version","message":"no"}', {
          status: 404,
          headers: { "kodel-api": "1" },
        });
  expect((await probeNode(signedIn(), fake)).kind).toBe("api_mismatch");
});

test("without a token the device is not signed in, and nothing is asked with one", async () => {
  const state = await probeNode({ address: node.url, token: undefined });
  expect(state).toEqual({ kind: "signed_out", address: node.url, reason: "no_token" });
});

test("a token the node refuses is a device that is not signed in", async () => {
  node.token = "kt_another";
  const state = await probeNode(signedIn());
  expect(state).toEqual({ kind: "signed_out", address: node.url, reason: "rejected" });
});

test("an unexpected error of the node keeps its code and message", async () => {
  const fake = async (input: string) =>
    input.endsWith("/healthz")
      ? new Response('{"ok":true}', { headers: { "kodel-api": "1" } })
      : new Response('{"ok":false,"code":"registry_broken","message":"cannot read"}', {
          status: 500,
          headers: { "kodel-api": "1" },
        });
  expect(await probeNode(signedIn(), fake)).toEqual({
    kind: "error",
    address: node.url,
    code: "registry_broken",
    message: "cannot read",
  });
});

test("an entry of /v1/projects that is not a project is left out", () => {
  expect(toProject(FAKE_PROJECTS[0])).toBeDefined();
  for (const bad of [null, 1, {}, { id: "", state: "idle" }, { id: "x", state: "sleeping" }]) {
    expect(toProject(bad)).toBeUndefined();
  }
});

test("the environment's token is given only for the node it was given for", async () => {
  const credentials = environmentCredentials({ address: "http://127.0.0.1:4317", token: "kt_1" });
  expect(await credentials.tokenFor("http://127.0.0.1:4317")).toBe("kt_1");
  expect(await credentials.tokenFor("http://127.0.0.1:5000")).toBeUndefined();
  const none = environmentCredentials({ address: "http://127.0.0.1:4317", token: null });
  expect(await none.tokenFor("http://127.0.0.1:4317")).toBeUndefined();
});
