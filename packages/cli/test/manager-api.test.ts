/**
 * `/v1/managers*` on the handler, with no port (TASK-JEGN stage 4): the routes, the codes, the device-only gate and
 * the redaction of the node. The service behind them is tested on its own (`manager-service.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sdkCapabilities } from "@kodel-ai/pipeline-core";
import { ManagerError, type ManagerService, type ManagerViewData } from "../src/manager-service";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebRequest } from "../src/web/handler";
import { fixedSource } from "../src/web/node-web";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-manager-api-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const KEY = `sk-ant-${"q".repeat(10)}${"Z9".repeat(8)}`;

const view = (over: Partial<ManagerViewData> = {}): ManagerViewData => ({
  id: "a_0mxabcdef_x1y2",
  name: "km-1",
  mode: "sdk",
  engine: "claude",
  state: "running",
  capabilities: sdkCapabilities(),
  title: "What waits?",
  started_at: 1,
  last_at: 2,
  ...over,
});

const request = (
  method: string,
  path: string,
  cookie?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): WebRequest => {
  const url = new URL(path, `http://${HOST}`);
  const h: WebRequest["headers"] = { host: HOST, ...headers };
  if (cookie !== undefined) h.cookie = `${COOKIE}=${cookie}`;
  if (method !== "GET") {
    h.origin = `http://${HOST}`;
    h["content-type"] = "application/json";
  }
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers: h,
    body: JSON.stringify(body ?? {}),
    ip: "10.0.0.1",
  };
};

const fake = (over: Partial<ManagerService> = {}): { service: ManagerService; calls: string[] } => {
  const calls: string[] = [];
  const service: ManagerService = {
    engines: async () => [
      { name: "claude", default: true, ready: true, installed: true, signed_in: "yes" },
    ],
    list: async () => [view({ title: `token ${KEY}` })],
    get: async (id) => {
      if (id === "a_none") throw new ManagerError("not_found", "no conversation");
      return view();
    },
    start: async (input) => {
      calls.push(
        `start ${input.text} ${input.engine ?? "-"} ${input.model ?? "-"} ${input.refs?.length ?? 0}`,
      );
      return view();
    },
    send: async (id, input) => {
      calls.push(`send ${id} ${input.text}`);
      if (input.text === "dead") throw new ManagerError("cannot_resume", `died with ${KEY}`);
    },
    setModel: async (id, model) => {
      calls.push(`model ${id} ${model}`);
    },
    setEffort: async (id, effort) => {
      calls.push(`effort ${id} ${effort}`);
    },
    setOptions: async (id, options) => {
      if (options.model !== undefined) calls.push(`model ${id} ${options.model}`);
      if (options.effort !== undefined) calls.push(`effort ${id} ${options.effort}`);
    },
    interrupt: async (id) => {
      calls.push(`interrupt ${id}`);
      throw new ManagerError("not_running", "not running");
    },
    stop: async (id) => void calls.push(`stop ${id}`),
    note: async () => "unknown",
    events: async () => {
      throw new Error("not used");
    },
    ...over,
  };
  return { service, calls };
};

async function node(service: ManagerService | undefined) {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const base = fixedSource([]);
  const handler = createHandler({
    source: { ...base, ...(service === undefined ? {} : { managers: () => service }) },
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
  });
  const cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  return { handler, cookie, audit };
}

const bodyOf = (r: { body?: string | Uint8Array }) =>
  JSON.parse(String(r.body)) as Record<string, unknown>;

describe("jegn the managers API of the node (stage 4)", () => {
  test("jegn_managers_api_serves_the_forms_of_the_task", async () => {
    const { service, calls } = fake();
    const { handler, cookie, audit } = await node(service);
    const engines = await handler.handle(request("GET", "/v1/managers/engines", cookie));
    expect(engines.status).toBe(200);
    expect(bodyOf(engines)).toEqual({
      ok: true,
      engines: [{ name: "claude", default: true, ready: true, installed: true, signed_in: "yes" }],
    });
    const list = bodyOf(await handler.handle(request("GET", "/v1/managers", cookie)));
    expect(list.ok).toBe(true);
    expect((list.managers as { title: string }[])[0]?.title).not.toContain(KEY);
    const started = await handler.handle(
      request("POST", "/v1/managers", cookie, {
        text: "hi",
        engine: "claude",
        model: "opus",
        refs: [{ project: "p", task: "T-1" }],
      }),
    );
    expect(bodyOf(started)).toMatchObject({
      ok: true,
      manager: { id: "a_0mxabcdef_x1y2", name: "km-1" },
    });
    expect(calls).toContain("start hi claude opus 1");
    expect(
      bodyOf(await handler.handle(request("GET", "/v1/managers/a_0mxabcdef_x1y2", cookie))),
    ).toMatchObject({
      ok: true,
      manager: { engine: "claude" },
    });
    expect(
      bodyOf(
        await handler.handle(request("POST", "/v1/managers/a_1/send", cookie, { text: "more" })),
      ),
    ).toEqual({
      ok: true,
    });
    expect(bodyOf(await handler.handle(request("POST", "/v1/managers/a_1/stop", cookie)))).toEqual({
      ok: true,
    });
    // the options of the next turns: the model, the effort or both; nothing else
    const both = request("POST", "/v1/managers/a_1/options", cookie, {
      model: "opus",
      effort: "high",
    });
    expect(bodyOf(await handler.handle(both))).toEqual({ ok: true });
    expect(calls).toContain("model a_1 opus");
    expect(calls).toContain("effort a_1 high");
    expect(audit.some((line) => line.includes("set the model and effort of the manager a_1"))).toBe(
      true,
    );
    for (const bad of [{}, { effort: "turbo" }, { model: "-x" }, { model: "opus", extra: 1 }]) {
      const answer = await handler.handle(request("POST", "/v1/managers/a_1/options", cookie, bad));
      expect([JSON.stringify(bad), answer.status]).toEqual([JSON.stringify(bad), 400]);
    }
    // what the audit keeps is who and how long, never the words
    expect(audit.join("\n")).not.toContain("more");
    expect(audit.some((line) => line.includes("sent a message to the manager a_1"))).toBe(true);
  });

  test("mgro_node_manager_settings_are_read_and_saved_and_the_audit_keeps_no_word", async () => {
    let saved = { instructions: "", idle_stop_s: 900, wake: true };
    const { service } = fake({
      settings: async () => saved,
      setSettings: async (change) => {
        saved = {
          instructions: change.instructions ?? saved.instructions,
          idle_stop_s: change.idle_stop_s ?? saved.idle_stop_s,
          wake: change.wake ?? saved.wake,
        };
        return saved;
      },
    });
    const { handler, cookie, audit } = await node(service);
    expect(bodyOf(await handler.handle(request("GET", "/v1/node/manager", cookie)))).toEqual({
      ok: true,
      settings: saved,
    });
    const set = await handler.handle(
      request("POST", "/v1/node/manager", cookie, {
        instructions: "Answer in Russian, secret-word",
        idle_stop_s: 3600,
        wake: false,
      }),
    );
    expect(bodyOf(set)).toEqual({
      ok: true,
      settings: { instructions: "Answer in Russian, secret-word", idle_stop_s: 3600, wake: false },
    });
    expect(audit.join("\n")).not.toContain("secret-word");
    expect(audit.some((line) => /set the manager's instructions \(\d+ bytes\)/.test(line))).toBe(
      true,
    );
    for (const bad of [
      { idle_stop_s: 5 },
      { wake: "no" },
      { extra: 1 },
      { instructions: "x".repeat(9000) },
    ]) {
      const answer = await handler.handle(request("POST", "/v1/node/manager", cookie, bad));
      expect([JSON.stringify(bad).slice(0, 40), answer.status]).toEqual([
        JSON.stringify(bad).slice(0, 40),
        400,
      ]);
    }
  });

  test("jegn_managers_api_codes", async () => {
    const { service } = fake();
    const { handler, cookie } = await node(service);
    const missing = await handler.handle(request("GET", "/v1/managers/a_none", cookie));
    expect([missing.status, bodyOf(missing).code]).toEqual([404, "not_found"]);
    const interrupt = await handler.handle(request("POST", "/v1/managers/a_1/interrupt", cookie));
    expect([interrupt.status, bodyOf(interrupt).code]).toEqual([409, "not_running"]);
    const dead = await handler.handle(
      request("POST", "/v1/managers/a_1/send", cookie, { text: "dead" }),
    );
    expect([dead.status, bodyOf(dead).code]).toEqual([409, "cannot_resume"]);
    // the error text goes out redacted too
    expect(String(bodyOf(dead).message)).not.toContain(KEY);
    const bad = await handler.handle(request("POST", "/v1/managers", cookie, { refs: [] }));
    expect([bad.status, bodyOf(bad).code]).toEqual([400, "bad_request"]);
    const long = await handler.handle(
      request("POST", "/v1/managers", cookie, { text: "x".repeat(70_000) }),
    );
    expect(long.status).toBe(400);
  });

  test("jegn_managers_api_is_for_a_device_only", async () => {
    const { service } = fake();
    const { handler, cookie } = await node(service);
    for (const [method, path] of [
      ["GET", "/v1/managers/engines"],
      ["GET", "/v1/managers"],
      ["POST", "/v1/managers"],
      ["GET", "/v1/managers/a_1"],
      ["POST", "/v1/managers/a_1/send"],
      ["POST", "/v1/managers/a_1/interrupt"],
      ["POST", "/v1/managers/a_1/stop"],
    ] as const) {
      // no device
      expect((await handler.handle(request(method, path))).status).toBe(401);
      // a token is no device
      const token = await handler.handle(
        request(method, path, undefined, {}, { authorization: "Bearer kodel_abc" }),
      );
      expect([path, token.status]).toEqual([path, 401]);
    }
    // a foreign origin is refused for a write, as everywhere
    const foreign = request("POST", "/v1/managers", cookie, { text: "hi" });
    foreign.headers.origin = "http://evil.example";
    expect((await handler.handle(foreign)).status).toBe(403);
  });

  test("jegn_managers_api_without_a_service_says_no_engine_and_lists_nothing", async () => {
    const { handler, cookie } = await node(undefined);
    expect(bodyOf(await handler.handle(request("GET", "/v1/managers/engines", cookie)))).toEqual({
      ok: true,
      engines: [],
    });
    expect(bodyOf(await handler.handle(request("GET", "/v1/managers", cookie)))).toEqual({
      ok: true,
      managers: [],
    });
    const start = await handler.handle(request("POST", "/v1/managers", cookie, { text: "hi" }));
    expect([start.status, bodyOf(start).code]).toEqual([503, "no_manager_engine"]);
  });
});
