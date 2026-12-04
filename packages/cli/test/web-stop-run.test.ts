/**
 * Stopping a run after its step from the web UI (concept, section 11, task 5): the first request asks,
 * and only the second, with the flow handed to that very device for that very run, marks the run.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunStopView } from "@kodel-ai/node-client";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-stop-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";

function request(path: string, cookie: string, body: unknown): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  return {
    method: "POST",
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      cookie: `${COOKIE}=${cookie}`,
      origin: `http://${HOST}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    ip: "10.0.0.1",
  };
}

const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

async function setup(stoppable = true) {
  const stopped: { runId: string; source?: string }[] = [];
  const api: WebApi = {
    source: "project",
    project: "p",
    sessions: async () => ({ sessions: [], proposals: 0 }),
    detail: async () => undefined,
    diff: async () => ({ kind: "missing" }),
    ...(stoppable
      ? {
          stopRun: async (runId: string, source?: string): Promise<RunStopView> => {
            stopped.push({ runId, ...(source === undefined ? {} : { source }) });
            return { status: "stopped", run_id: runId, at: ["build"] };
          },
        }
      : {}),
  };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([{ api, redact: (text) => text }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const pair = async (name: string) => {
    const paired = await devices.redeemPairing((await devices.createPairing()).code, name);
    if (!paired) throw new Error("no pairing");
    return paired.credential;
  };
  const stop = (cookie: string, runId: string, body: unknown = {}) =>
    handler.handle(request(at("p", `/runs/${runId}/stop`), cookie, body));
  return { stopped, audit, pair, stop };
}

describe("ph1stop: stop after the step from the web UI", () => {
  test("ph1stop_web_asks_first_and_marks_on_the_second_request_of_the_same_device", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    const asked = await t.stop(phone, "r_1");
    expect(asked.status).toBe(200);
    const { step, flow } = bodyOf(asked);
    expect(step).toBe("confirm");
    expect(t.stopped).toEqual([]);

    // Another device, or another run, cannot use that flow.
    const laptop = await t.pair("laptop");
    expect((await t.stop(laptop, "r_1", { flow })).status).toBe(409);
    expect((await t.stop(phone, "r_2", { flow })).status).toBe(409);
    expect(t.stopped).toEqual([]);

    const again = await t.stop(phone, "r_1");
    const done = await t.stop(phone, "r_1", { flow: bodyOf(again).flow });
    expect(done.status).toBe(200);
    expect(bodyOf(done)).toEqual({
      ok: true,
      step: "done",
      result: { status: "stopped", run_id: "r_1", at: ["build"] },
    });
    expect(t.stopped).toEqual([{ runId: "r_1" }]);
    expect(t.audit.some((line) => line.includes("stopped r_1 after its step"))).toBe(true);
    // A flow is used once.
    expect((await t.stop(phone, "r_1", { flow: bodyOf(again).flow })).status).toBe(409);
  });

  test("ph1stop_web_a_server_that_writes_nothing_refuses_the_stop", async () => {
    const t = await setup(false);
    const phone = await t.pair("phone");
    expect((await t.stop(phone, "r_1")).status).toBe(403);
  });
});
