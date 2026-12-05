/** TASK-PC62: the plugins of a project from the window, `/v1/projects/{id}/plugins…`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateRegistry } from "@kodel-ai/local";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { nodePlugins } from "../src/web/plugins";
import { sourceOf } from "./web-source";

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

let state: string;
let root: string;
let plugin: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-papi-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-papi-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), "");
  plugin = writePlugin(
    join(state, "plugins", "local", "acme"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    {
      env: ["ACME_TOKEN"],
    },
  );
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

async function setup() {
  const audit: string[] = [];
  const devices = new DeviceStore(join(state, "web"));
  const env = { KODEL_STATE_DIR: state, HOME: process.env.HOME ?? "" };
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    plugins: nodePlugins({
      base: state,
      env,
      rootOf: async (id) => (id === "a" ? root : undefined),
    }),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const call = (
    method: string,
    path: string,
    body?: unknown,
    o: { local?: boolean; peer?: string } = {},
  ) => {
    const headers: WebRequest["headers"] = { host: HOST, cookie: `kodel_device=${cookie}` };
    if (method !== "GET") {
      headers.origin = `http://${HOST}`;
      headers["content-type"] = "application/json";
    }
    const url = new URL(path, `http://${HOST}`);
    return handler.handle({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: o.peer ?? "10.0.0.5",
      ...(o.local ? { local: true as const } : { peer: o.peer ?? "10.0.0.5" }),
    } as WebRequest);
  };
  return { call, audit, deviceId: paired?.device.id ?? "" };
}

describe("plugins from the window", () => {
  test("pc62_device_trust_refused_unless_node_allows", async () => {
    const { call, audit, deviceId } = await setup();
    const added = bodyOf(
      await call("POST", "/v1/projects/a/plugins", { folder: plugin, prefix: "ACM" }),
    );
    expect(added.ok).toBe(true);
    const shown = (added.plugin as { summary: { hashes: unknown } }).summary.hashes;
    const secret = await call("POST", "/v1/projects/a/plugins/acme/secrets", {
      name: "ACME_TOKEN",
      value: "s3cr3t-value",
    });
    expect(bodyOf(secret).secrets).toEqual({ ACME_TOKEN: true });
    expect(audit.join("\n")).not.toContain("s3cr3t-value");

    const refused = await call("POST", "/v1/projects/a/plugins/acme/trust", { hashes: shown });
    expect(refused.status).toBe(403);
    expect(bodyOf(refused).code).toBe("plugin_trust_not_allowed");

    await updateRegistry(state, (r) => ({ ...r, plugins: { trust_from_devices: true } }));
    const trusted = await call("POST", "/v1/projects/a/plugins/acme/trust", { hashes: shown });
    expect(trusted.status).toBe(200);
    const list = bodyOf(await call("GET", "/v1/projects/a/plugins"));
    expect(list.trust_from_devices).toBe(true);
    const status = (list.plugins as { state: string; record: { via: unknown } }[])[0];
    expect(status?.state).toBe("trusted");
    expect(status?.record.via).toEqual({ kind: "device", device: deviceId });
  });

  test("pc62_local_call_may_trust_without_the_switch", async () => {
    const { call } = await setup();
    const added = bodyOf(
      await call("POST", "/v1/projects/a/plugins", { folder: plugin, prefix: "ACM" }),
    );
    const shown = (added.plugin as { summary: { hashes: unknown } }).summary.hashes;
    const trusted = await call(
      "POST",
      "/v1/projects/a/plugins/acme/trust",
      { hashes: shown },
      { local: true },
    );
    expect(trusted.status).toBe(200);
    const list = bodyOf(await call("GET", "/v1/projects/a/plugins"));
    expect((list.plugins as { record: { via: unknown } }[])[0]?.record.via).toEqual({
      kind: "local",
    });
  });

  test("pc62_trust_call_refused_when_hashes_changed_since_shown_over_the_api", async () => {
    const { call } = await setup();
    const added = bodyOf(
      await call("POST", "/v1/projects/a/plugins", { folder: plugin, prefix: "ACM" }),
    );
    const shown = (added.plugin as { summary: { hashes: unknown } }).summary.hashes;
    await writeFile(join(plugin, "extra.mjs"), "export const x = 1;");
    const r = await call(
      "POST",
      "/v1/projects/a/plugins/acme/trust",
      { hashes: shown },
      { local: true },
    );
    expect(r.status).toBe(409);
    expect(bodyOf(r).code).toBe("plugin_untrusted");
  });

  test("pc62_bad_bodies_and_unknown_projects", async () => {
    const { call } = await setup();
    expect((await call("POST", "/v1/projects/a/plugins", { prefix: "ACM" })).status).toBe(400);
    expect(
      (
        await call("POST", "/v1/projects/a/plugins", {
          folder: plugin,
          git: { url: "x" },
          prefix: "ACM",
        })
      ).status,
    ).toBe(400);
    expect((await call("GET", "/v1/projects/zz/plugins")).status).toBe(404);
  });
});
