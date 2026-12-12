/**
 * The node's client against the node's own handler: the calls of the Worker mode go to the routes the handler answers,
 * and what comes back is the shape the contract names, the confirmation step included.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { EnginesAgainstHead } from "@kodel-ai/local";
import { ApiError, createNodeClient, type Fetch } from "@kodel-ai/node-client";
import type { WebRequest } from "../src/web/handler";
import { fake, HOST, node, session } from "./web-workers-support";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describe("the node client's calls for sessions started by hand", () => {
  test("wrk_client_worker_calls", async () => {
    const f = fake();
    f.records.push(session("wown00001", 10));
    const n = await node(f);
    cleanups.push(n.cleanup);
    // a fetch that is the handler: the request the client builds is the request the node answers
    const viaHandler: Fetch = async (input, init) => {
      const url = new URL(input);
      const headers: Record<string, string | undefined> = {
        host: HOST,
        origin: `http://${HOST}`,
        cookie: n.cookie,
      };
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      const request: WebRequest = {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: url.searchParams,
        headers,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
        ip: "127.0.0.1",
      };
      const answer = await n.handler.handle(request);
      return new Response(String(answer.body), {
        status: answer.status,
        headers: answer.headers,
      });
    };
    const client = createNodeClient({
      baseUrl: `http://${HOST}`,
      auth: { kind: "cookie" },
      fetch: viaHandler,
    });
    client.setProject(n.api.project);

    // engines, with the flag that says which ask first
    expect(await client.workerEngines()).toEqual([
      { name: "claude", default: true },
      { name: "codex" },
    ]);
    expect((await client.me()).canWorkers).toBe(true);

    // the list and one session, as the contract names them
    const listed = await client.workers();
    expect(listed.map((w) => w.wid)).toEqual(["wown00001"]);
    expect(await client.worker("wown00001")).toMatchObject({
      wid: "wown00001",
      name: "kx-wown00001",
      mode: "sdk",
      state: "running",
      shared: false,
      title: "title wown00001",
      branch: "kodel/wown00001",
    });

    // a start: the session
    const first = await client.startWorker({ text: "look at it", task: "T-1", branch: "own" });
    expect("worker" in first && first.worker.task).toBe("T-1");
    // a start that has to be confirmed: the step with what differs, and the same body with its flow
    const found: EnginesAgainstHead = {
      state: "differs",
      engines: { claude: { worker: "sdk", model: "other" }, codex: { worker: "sdk" } },
      head: { claude: { worker: "sdk" }, codex: { worker: "sdk" } },
    };
    f.engines.found = found;
    const asked = await client.startWorker({ text: "again" });
    expect("step" in asked).toBe(true);
    if (!("step" in asked)) throw new Error("expected the step");
    expect(asked.diffs).toEqual([
      {
        engine: "claude",
        state: "differs",
        keys: [{ key: "model", committed: "absent", working: '"other"' }],
      },
    ]);
    const confirmed = await client.startWorker({ text: "again", flow: asked.flow });
    expect("worker" in confirmed).toBe(true);
    expect(f.started.at(-1)?.settings).toEqual({ worker: "sdk", model: "other" });

    // the calls on one session
    await client.workerSend("wown00001", "carry on");
    await client.workerInterrupt("wown00001");
    await client.workerStop("wown00001");
    expect(f.sends).toHaveLength(1);
    expect(f.interrupts).toHaveLength(1);
    expect(f.stops).toHaveLength(1);

    // a refusal is an ApiError with the node's code
    const error = await client.workerSend("wnone0001", "hi").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).code).toBe("not_found");
    const ended = await client.workerStop("wown00001").catch((e: unknown) => e);
    expect((ended as ApiError).code).toBe("not_running");
  });
});
