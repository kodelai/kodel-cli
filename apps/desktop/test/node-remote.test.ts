/**
 * The window's check of a remote node (`probeNode` with `remote`), against the fake node on a loopback TCP port: what
 * the shell does there (the pairing, the credential as `Authorization: Bearer`) is done here by the test, as the Rust
 * shell does it (`src-tauri/src/node/remote.rs`, tested on its own in `tests/remote.rs`).
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createNodeClient, type Fetch } from "@kodel-ai/node-client";
import { probeNode } from "../src/node/api.ts";
import { NODE_ORIGIN } from "../src/node/ipc-fetch.ts";
import { type FakeNode, startFakeNode } from "./fake-node.ts";

const REMOTE = { code: "123-456", credential: "fakedev.credential" };
let node: FakeNode;
beforeAll(async () => {
  node = await startFakeNode({ remote: REMOTE });
});
afterAll(() => node.close());
beforeEach(() => {
  node.mode = "ok";
  node.revoked = false;
});

const address = () => node.address ?? "";

/** The shell's fetch to the remote node, with the credential it keeps. */
const withCredential =
  (credential: string): Fetch =>
  (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${credential}`);
    return fetch(input.replace(NODE_ORIGIN, address()), { ...init, headers });
  };

test("the pairing takes the code from the node's own origin and hands out the credential", async () => {
  const pair = (code: string, origin = address()) =>
    fetch(`${address()}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ code, name: "Kodel desktop" }),
    });
  expect((await pair("wrong")).status).toBe(403);
  expect((await pair(REMOTE.code, "https://evil.example")).status).toBe(403);
  const ok = await pair(REMOTE.code);
  expect(ok.status).toBe(200);
  expect(ok.headers.get("set-cookie")).toContain(`kodel_device=${REMOTE.credential}`);
  expect(node.paired).toContain("Kodel desktop");
});

test("a paired remote node is ready, and its screens read it with the credential", async () => {
  const doFetch = withCredential(REMOTE.credential);
  expect(await probeNode(address(), doFetch, undefined, true)).toEqual({
    kind: "ready",
    where: address(),
  });
  const client = createNodeClient({
    baseUrl: NODE_ORIGIN,
    auth: { kind: "transport" },
    fetch: doFetch,
  });
  expect((await client.projects()).map((p) => p.id)).toContain("etude");
});

test("a device revoked there, or a wrong credential, is told to pair again", async () => {
  node.revoked = true;
  const revoked = await probeNode(address(), withCredential(REMOTE.credential), undefined, true);
  expect(revoked.kind).toBe("error");
  expect(revoked.kind === "error" && revoked.code).toBe("not_paired");
  expect(revoked.kind === "error" && revoked.message).toContain("kodel web pair");
  node.revoked = false;
  const wrong = await probeNode(address(), withCredential("nope"), undefined, true);
  expect(wrong.kind === "error" && wrong.code).toBe("not_paired");
});

test("a remote node's readiness reads with the credential, every line with what to do there", async () => {
  const client = createNodeClient({
    baseUrl: NODE_ORIGIN,
    auth: { kind: "transport" },
    fetch: withCredential(REMOTE.credential),
  });
  const readiness = await client.readiness();
  expect(readiness.ready).toBe(false);
  const signedIn = readiness.groups.flatMap((g) => g.items).find((i) => i.state === "problem");
  expect(signedIn?.id).toBe("signed_in:claude");
  expect(signedIn?.fix).toContain("claude auth login");
});
