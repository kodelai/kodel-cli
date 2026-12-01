import { afterAll, beforeAll, expect, test } from "bun:test";
import { createNodeClient, type Session } from "@kodel-ai/node-client";
import { projectEvents, projectFetch, v1Path } from "../src/node/routes.ts";
import { FAKE_TOKEN, type FakeNode, startFakeNode } from "./fake-node.ts";

let node: FakeNode;
beforeAll(async () => {
  node = await startFakeNode();
});
afterAll(() => node.close());

test("the client's routes move under the project, the stream to the node's", () => {
  expect(v1Path("etude", "/api/me")).toBe("/v1/projects/etude/me");
  expect(v1Path("etude", "/api/sessions")).toBe("/v1/projects/etude/runs");
  expect(v1Path("etude", "/api/runs/r-1/detail")).toBe("/v1/projects/etude/runs/r-1/detail");
  expect(v1Path("etude", "/api/tasks")).toBe("/v1/projects/etude/tasks");
  expect(v1Path("etude", "/api/events")).toBe("/v1/events");
  expect(v1Path("a b/c", "/api/me")).toBe("/v1/projects/a%20b%2Fc/me");
  expect(v1Path("etude", "/healthz")).toBeUndefined();
});

const stream = (text: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const t of text) c.enqueue(new TextEncoder().encode(t));
      c.close();
    },
  });

test("the node's stream is cut to one project's runs, sent on as sessions", async () => {
  const out = projectEvents(
    "etude",
    stream([
      "id: 1\nevent: node\ndata: {}\n\n",
      'id: 2\nevent: runs\ndata: {"project":"notes","sessions":[],"proposals":0}\n\n',
      'id: 3\nevent: runs\ndata: {"project":"etude","sess',
      'ions":[{"id":"r"}],"proposals":2}\n\n',
      "event: runs\ndata: not json\n\n",
    ]),
  );
  expect(await new Response(out).text()).toBe(
    'id: 3\nevent: sessions\ndata: {"sessions":[{"id":"r"}],"proposals":2}\n\n',
  );
});

test("the shared client reads one project of a /v1 node through the seam", async () => {
  const client = createNodeClient({
    baseUrl: node.url,
    auth: { kind: "bearer", token: FAKE_TOKEN },
    fetch: projectFetch("etude", (input, init) => fetch(input, init)),
  });
  const me = await client.me();
  expect(me.project).toBe("etude");
  const { sessions } = await client.sessions();
  expect(sessions.map((s) => s.id)).toEqual(["r-gate", "r-work"]);

  const seen: Session[][] = [];
  const got = new Promise<void>((resolve) => {
    const events = client.sessionEvents({
      events: {
        sessions: (raw) => {
          seen.push((JSON.parse(raw) as { sessions: Session[] }).sessions);
          events.close();
          resolve();
        },
      },
    });
  });
  await got;
  expect(seen[0]?.map((s) => s.id)).toEqual(["r-gate", "r-work"]);
});

test("a call of another project's client never sees this one's runs", async () => {
  const client = createNodeClient({
    baseUrl: node.url,
    auth: { kind: "bearer", token: FAKE_TOKEN },
    fetch: projectFetch("notes", (input, init) => fetch(input, init)),
  });
  expect((await client.sessions()).sessions).toEqual([]);
  await expect(
    createNodeClient({
      baseUrl: node.url,
      auth: { kind: "bearer", token: FAKE_TOKEN },
      fetch: projectFetch("nope", (input, init) => fetch(input, init)),
    }).me(),
  ).rejects.toMatchObject({ status: 404, code: "project_not_found" });
});
