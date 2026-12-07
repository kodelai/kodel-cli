/**
 * A paired device that sends its credential as `Authorization: Bearer` (the desktop app reaching a node on another
 * machine, `docs/desktop.md`, "A remote node") is the same device as by its cookie: every path for a person opens to
 * it, a write needs no `Origin` (a client, not a page), a page of another site that names one is still refused, an
 * MCP token is still no device, and a revoked device is refused at its next call.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { bearerOf, createHandler, type WebRequest, type WebResponse } from "../src/web/handler";
import { sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-bearer-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "node.example:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const codeOf = (r: WebResponse) => (JSON.parse(String(r.body)) as { code?: string }).code;

async function node() {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }]),
    devices,
    assets: ASSETS,
    secureCookie: true,
    audit: (line) => audit.push(line),
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "laptop");
  if (!paired) throw new Error("the pairing failed");
  return { handler, devices, credential: paired.credential, device: paired.device };
}

function req(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): WebRequest {
  const url = new URL(path, `https://${HOST}`);
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      ...(method === "GET" ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ip: "203.0.113.7",
    peer: "203.0.113.7",
  };
}

describe("a paired device by Authorization: Bearer", () => {
  test("remote_node_bearer_reads_the_bearer_value_only", () => {
    expect(bearerOf("Bearer abc.def")).toBe("abc.def");
    expect(bearerOf("bearer abc.def ")).toBe("abc.def");
    expect(bearerOf("Basic abc")).toBeUndefined();
    expect(bearerOf("Bearer")).toBeUndefined();
    expect(bearerOf("Bearer a b")).toBeUndefined();
    expect(bearerOf(undefined)).toBeUndefined();
  });

  test("remote_node_bearer_device_reads_the_node_and_its_projects", async () => {
    const { handler, credential, device } = await node();
    const auth = { authorization: `Bearer ${credential}` };
    const projects = await handler.handle(req("GET", "/v1/projects", auth));
    expect(projects.status).toBe(200);
    const me = await handler.handle(req("GET", "/v1/projects/a/me", auth));
    expect(me.status).toBe(200);
    expect(String(me.body)).toContain(device.id);
    // The streams pass the same check.
    expect((await handler.authenticate(auth))?.id).toBe(device.id);
  });

  test("remote_node_bearer_device_writes_without_an_origin_but_not_from_another_site", async () => {
    const { handler, credential } = await node();
    const auth = { authorization: `Bearer ${credential}` };
    const path = "/v1/projects/a/runs/r_none/comments";
    const client = await handler.handle(req("POST", path, auth, { text: "hi" }));
    expect(codeOf(client)).not.toBe("foreign_origin");
    expect(client.status).not.toBe(401);
    const page = await handler.handle(
      req("POST", path, { ...auth, origin: "https://evil.example" }, { text: "hi" }),
    );
    expect([page.status, codeOf(page)]).toEqual([403, "foreign_origin"]);
    const own = await handler.handle(
      req("POST", path, { ...auth, origin: `https://${HOST}` }, { text: "hi" }),
    );
    expect(codeOf(own)).not.toBe("foreign_origin");
    // Still JSON only.
    const text = await handler.handle(
      req("POST", path, { ...auth, "content-type": "text/plain" }, { text: "hi" }),
    );
    expect([text.status, codeOf(text)]).toEqual([415, "not_json"]);
    // Without the device, no Origin is no way in.
    const nobody = await handler.handle(req("POST", path, {}, { text: "hi" }));
    expect(nobody.status).toBe(403);
  });

  test("e2e_plugin_remove_a_bodyless_delete_passes_the_json_guard", async () => {
    const { handler, credential } = await node();
    const auth = { authorization: `Bearer ${credential}` };
    // What the node client sends to remove a plugin: a DELETE with no body and no content type.
    const bare: WebRequest = { ...req("DELETE", "/v1/projects/a/plugins/gh", auth) };
    delete bare.headers["content-type"];
    const removed = await handler.handle(bare);
    expect(codeOf(removed)).not.toBe("not_json");
    // A DELETE that carries a body still carries JSON.
    const text = await handler.handle(
      req("DELETE", "/v1/projects/a/plugins/gh", { ...auth, "content-type": "text/plain" }, {}),
    );
    expect([text.status, codeOf(text)]).toEqual([415, "not_json"]);
  });

  test("remote_node_bearer_refuses_an_mcp_token_a_wrong_value_and_a_revoked_device", async () => {
    const { handler, devices, credential, device } = await node();
    for (const value of ["kodel_abc_def", `${device.id}.wrong`, "nothing"]) {
      const answer = await handler.handle(
        req("GET", "/v1/projects", { authorization: `Bearer ${value}` }),
      );
      expect([value, answer.status, codeOf(answer)]).toEqual([value, 401, "not_paired"]);
    }
    const mcp = await handler.handle(
      req("POST", "/v1/projects/a/runs/r_none/comments", { authorization: "Bearer kodel_x_y" }, {}),
    );
    expect([mcp.status, codeOf(mcp)]).toEqual([401, "not_paired"]);
    expect(await devices.revoke(device.id)).toBe(true);
    const revoked = await handler.handle(
      req("GET", "/v1/projects", { authorization: `Bearer ${credential}` }),
    );
    expect(revoked.status).toBe(401);
  });
});
