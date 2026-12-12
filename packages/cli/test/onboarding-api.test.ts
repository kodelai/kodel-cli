/**
 * The person's commands about the projects of the node's machine as calls (the desktop's onboarding): the six
 * routes of `ADMIN_ROUTES`, who reaches them (the socket and every paired device, from anywhere: TASK-PSBC), in
 * which order a call is refused, what each answers and what the audit says (the socket, this machine or remote). The admin is a fake here (`project-admin.ts` has its own tests); the rules are tested on the
 * handler, and over a real unix socket and a real loopback port where they can be bound (skipped with the reason
 * printed otherwise).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect, createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindNodeSocket } from "@kodel-ai/local";
import type { ProjectView } from "@kodel-ai/node-client";
import { KodelError } from "@kodel-ai/pipeline-core";
import type { AdminFailure, NodeAdmin } from "../src/web/admin";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  HANDLED,
  repeatsAKey,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { adminOnceReady, fixedSource, type NodeProjectView } from "../src/web/node-web";
import { ADMIN_ROUTES, routeKey, SCOPE } from "../src/web/scope";
import { startWebServer } from "../src/web/server";
import { sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-onboarding-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;
const KEY = `sk-ant-${"q".repeat(10)}${"Z9".repeat(8)}`;

/** A registry of ids, and every call that would change it or a project's config. */
function fakeAdmin(over: Partial<NodeAdmin> = {}) {
  const registry = new Map<string, boolean>([["a", false]]);
  const writes: string[] = [];
  const looked: string[] = [];
  const view = (id: string): ProjectView => ({
    id,
    state: "off",
    reason: "the node has not looked at it yet",
  });
  const admin: NodeAdmin = {
    engines: async () => ({
      ok: true,
      engines: [
        { name: "claude", found: true, version: "2.1.4", path: "/usr/local/bin/claude" },
        { name: "codex", found: false, problem: "codex is not on the PATH of the node" },
        { name: "opencode", found: false, problem: "opencode is not on the PATH of the node" },
      ],
    }),
    check: async (path) => ({
      ok: true,
      check: {
        path,
        root: path,
        git: false,
        kodel: false,
        pipelines: [],
        init: { git: true, kodel: true, storage: "home" },
      },
    }),
    add: async (input) => {
      const id = input.id ?? "new-app";
      if (registry.has(id)) {
        return { ok: false, status: 409, code: "id_taken", message: `${id} is taken.` };
      }
      writes.push(`add ${id}`);
      registry.set(id, false);
      return { ok: true, project: view(id), init: { git: true, kodel: true } };
    },
    clone: async (input) => {
      writes.push(`clone ${input.name ?? "repo"}`);
      return { ok: true, path: `${input.path}/${input.name ?? "repo"}`, url: input.url };
    },
    nodeSettings: async () => ({ ok: true, settings: NODE_SETTINGS }),
    setNodeSettings: async (patch) => {
      writes.push(`node settings ${patch.projects_folder}`);
      return { ok: true, settings: NODE_SETTINGS };
    },
    github: async () => ({ ok: true, github: NODE_SETTINGS.github }),
    connectGitHub: async () => ({
      ok: true,
      flow: {
        state: "waiting",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_at: 1,
      },
    }),
    disconnectGitHub: async () => {
      writes.push("disconnect github");
      return { ok: true, github: NODE_SETTINGS.github };
    },
    githubRepos: async () => ({ ok: true, repos: [] }),
    remove: async (id) => {
      writes.push(`remove ${id}`);
      registry.delete(id);
      return { ok: true };
    },
    planDelete: async (id) => {
      writes.push(`plan delete ${id}`);
      return { ok: true, plan: { id, root: `/work/${id}`, worktrees: [`/wt/${id}/r_1`] } };
    },
    deleteFiles: async (plan) => {
      writes.push(`delete files ${plan.id}`);
      return { ok: true, deleted: [...plan.worktrees, plan.root] };
    },
    settings: async () => ({ ok: true, ...SETTINGS_VIEW }),
    setSettings: async (id, patch) => {
      writes.push(`settings ${id} ${patch.tasks?.store}`);
      return { ok: true, ...SETTINGS_VIEW };
    },
    has: async (id) => {
      looked.push(id);
      return { ok: true, known: registry.has(id) };
    },
    ...over,
  };
  return { admin, registry, writes, looked };
}

async function node(
  options: { admin?: NodeAdmin; remoteUrl?: boolean; views?: () => NodeProjectView[] } = {},
) {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const fake = fakeAdmin();
  const admin = options.admin ?? fake.admin;
  const pauses: { project?: string; paused: boolean; by: string }[] = [];
  const handler = createHandler({
    source: sourceOf([{ id: "a", api: await demoApi(Date.now()) }], options.views),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line) => audit.push(line),
    admin,
    ...(options.remoteUrl === undefined ? {} : { remoteUrl: options.remoteUrl }),
    autostart: async ({ project, paused, by, at }) => {
      pauses.push({ ...(project === undefined ? {} : { project }), paused, by });
      return paused ? { by, at } : undefined;
    },
  });
  const paired = await devices.redeemPairing((await devices.createPairing()).code, "phone");
  const cookie = paired?.credential ?? "";
  const deviceId = paired?.device.id ?? "";
  return { handler, cookie, deviceId, audit, pauses, ...fake };
}

interface Call {
  cookie?: string;
  body?: unknown;
  raw?: string;
  origin?: string;
  local?: boolean;
  peer?: string;
  headers?: Record<string, string>;
  json?: boolean;
}

function req(method: string, path: string, options: Call = {}): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  const headers: WebRequest["headers"] = { host: HOST, ...options.headers };
  if (options.cookie !== undefined) headers.cookie = `${COOKIE}=${options.cookie}`;
  if (method !== "GET") {
    if (options.origin !== undefined) headers.origin = options.origin;
    else if (options.local !== true) headers.origin = `http://${HOST}`;
    if (options.json !== false && method !== "DELETE") headers["content-type"] = "application/json";
  }
  const body =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    ...(body === undefined ? {} : { body }),
    ip: options.local === true ? "" : (options.peer ?? "127.0.0.1"),
    ...(options.local === true ? { local: true as const } : { peer: options.peer ?? "127.0.0.1" }),
  };
}

/** What the fake admin answers for the node's own settings. */
const NODE_SETTINGS = {
  projects_folder: "~/Projects",
  projects_folder_path: "/Users/me/Projects",
  projects_folder_default: true,
  github: { available: true, connected: false },
};

/** What the fake admin answers for the settings of a project. */
const SETTINGS_VIEW = {
  settings: {
    tasks: {
      store: "home" as const,
      sources: [
        {
          kind: "local",
          name: "local",
          options: {},
          create: "agent" as const,
          transition: "agent" as const,
        },
      ],
      default_create: "local",
    },
    agents: { max_runs: 1, max_parallel: 8 },
    pipelines: { store: "home" as const, chosen: false },
  },
  folder: "~/k",
  tasks_folder: "~/.kodel/checkouts/k/tasks",
  pipelines: { folder: "~/.kodel/checkouts/k/pipelines", in_project: [], on_machine: [] },
  adapters: ["local"],
};

/** The calls of a person about the projects of the machine, each with a body it takes. */
const SIX = [
  { method: "GET", path: "/v1/engines", body: undefined },
  { method: "POST", path: "/v1/projects/check", body: { path: "/Users/me/new-app" } },
  {
    method: "POST",
    path: "/v1/projects/clone",
    body: { url: "https://github.com/me/new-app.git", path: "/Users/me" },
  },
  { method: "POST", path: "/v1/projects", body: { path: "/Users/me/new-app" } },
  { method: "DELETE", path: "/v1/projects/a", body: undefined },
  { method: "GET", path: "/v1/projects/a/settings", body: undefined },
  { method: "POST", path: "/v1/projects/a/settings", body: { tasks: { store: "project" } } },
  { method: "GET", path: "/v1/node/settings", body: undefined },
  { method: "POST", path: "/v1/node/settings", body: { projects_folder: "~/code" } },
  { method: "GET", path: "/v1/node/github", body: undefined },
  { method: "POST", path: "/v1/node/github/connect", body: {} },
  { method: "POST", path: "/v1/node/github/disconnect", body: {} },
  { method: "GET", path: "/v1/node/github/repos", body: undefined },
] as const;

describe("onboard the routes", () => {
  test("onboard_scope_table_lists_the_new_routes", () => {
    const six = [
      "GET /v1/engines",
      "POST /v1/projects/check",
      "POST /v1/projects/clone",
      "POST /v1/projects",
      "DELETE /v1/projects/{id}",
      "GET /v1/projects/{id}/settings",
      "POST /v1/projects/{id}/settings",
      "GET /v1/node/settings",
      "POST /v1/node/settings",
      "GET /v1/node/github",
      "POST /v1/node/github/connect",
      "POST /v1/node/github/disconnect",
      "GET /v1/node/github/repos",
    ];
    expect([...ADMIN_ROUTES].map(String).sort()).toEqual([...six].sort());
    for (const key of six) {
      const route = SCOPE.find((r) => routeKey(r) === key);
      expect([key, route?.auth]).toEqual([key, "device"]);
      expect(HANDLED.has(key as never)).toBe(true);
    }
    // Every local-only route is in the table: the set names nothing else.
    for (const key of ADMIN_ROUTES) {
      expect(SCOPE.some((r) => routeKey(r) === key)).toBe(true);
    }
  });

  test("onboard_every_new_route_follows_the_scope_table_over_tcp_and_the_socket", async () => {
    const { handler, cookie, registry, audit } = await node();
    // What each check answers per route; `pass` is a call that goes through to the admin.
    const TABLE: Record<
      string,
      { bearer: number; noCookie: number; foreignOrigin: number; notJson: number }
    > = {
      "GET /v1/engines": { bearer: 401, noCookie: 401, foreignOrigin: 200, notJson: 200 },
      "POST /v1/projects/check": { bearer: 401, noCookie: 401, foreignOrigin: 403, notJson: 415 },
      "POST /v1/projects/clone": { bearer: 401, noCookie: 401, foreignOrigin: 403, notJson: 415 },
      "POST /v1/projects": { bearer: 401, noCookie: 401, foreignOrigin: 403, notJson: 415 },
      // No body: Origin is asked as of any write, JSON is not.
      "DELETE /v1/projects/a": { bearer: 401, noCookie: 401, foreignOrigin: 403, notJson: 200 },
      "GET /v1/projects/a/settings": {
        bearer: 401,
        noCookie: 401,
        foreignOrigin: 200,
        notJson: 200,
      },
      "POST /v1/projects/a/settings": {
        bearer: 401,
        noCookie: 401,
        foreignOrigin: 403,
        notJson: 415,
      },
      "GET /v1/node/settings": { bearer: 401, noCookie: 401, foreignOrigin: 200, notJson: 200 },
      "POST /v1/node/settings": { bearer: 401, noCookie: 401, foreignOrigin: 403, notJson: 415 },
      "GET /v1/node/github": { bearer: 401, noCookie: 401, foreignOrigin: 200, notJson: 200 },
      "POST /v1/node/github/connect": {
        bearer: 401,
        noCookie: 401,
        foreignOrigin: 403,
        notJson: 415,
      },
      "POST /v1/node/github/disconnect": {
        bearer: 401,
        noCookie: 401,
        foreignOrigin: 403,
        notJson: 415,
      },
      "GET /v1/node/github/repos": {
        bearer: 401,
        noCookie: 401,
        foreignOrigin: 200,
        notJson: 200,
      },
    };
    for (const call of SIX) {
      const name = `${call.method} ${call.path}`;
      const want = TABLE[name];
      if (want === undefined) throw new Error(name);
      const at = async (options: Call) => {
        const answer = await handler.handle(
          req(call.method, call.path, { body: call.body, ...options }),
        );
        // Each call meets the registry as it was: one project, `a`.
        registry.clear();
        registry.set("a", false);
        return answer;
      };
      const bearer = await at({ cookie, headers: { authorization: "Bearer kodel_x" } });
      const noCookie = await at({});
      const foreign = await at({ cookie, origin: "https://evil.example" });
      const notJson = await at({ cookie, json: false });
      expect([name, bearer.status, noCookie.status, foreign.status, notJson.status]).toEqual([
        name,
        want.bearer,
        want.noCookie,
        want.foreignOrigin,
        want.notJson,
      ]);
      // The socket: no cookie, no Origin, and a page of another site changes nothing.
      for (const origin of [undefined, "https://evil.example"]) {
        const socket = await at({ local: true, ...(origin === undefined ? {} : { origin }) });
        expect([name, origin, socket.status]).toEqual([name, origin, 200]);
      }
      // A Bearer token on the socket opens nothing either: the socket takes no token and needs none.
      const tokenOnSocket = await at({ local: true, headers: { authorization: "Bearer kodel_x" } });
      expect([name, tokenOnSocket.status]).toEqual([name, 200]);
    }
    // A 401 is never a line.
    expect(audit.some((l) => l.includes("not_paired"))).toBe(false);
  });

  test("onboard_calls_without_a_node_or_registry_are_refused", async () => {
    // The demo: no admin, the six are not found, on the socket and from this machine alike.
    const devices = new DeviceStore(join(dir, "demo"));
    const demo = createHandler({
      source: fixedSource([]),
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: () => undefined,
    });
    const cookie =
      (await devices.redeemPairing((await devices.createPairing()).code, "x"))?.credential ?? "";
    for (const call of SIX) {
      for (const options of [{ local: true }, { cookie }] as Call[]) {
        const answer = await demo.handle(
          req(call.method, call.path, { body: call.body, ...options }),
        );
        expect([call.path, answer.status, bodyOf(answer).code]).toEqual([
          call.path,
          404,
          "not_found",
        ]);
      }
    }
    // Before the node is made: every call, the registry's lookup included, says the node is starting.
    const fake = fakeAdmin();
    let ready = false;
    const starting = await node({ admin: adminOnceReady(fake.admin, () => ready) });
    for (const call of SIX) {
      const answer = await starting.handler.handle(
        req(call.method, call.path, { body: call.body, local: true }),
      );
      expect([call.path, answer.status, bodyOf(answer).code]).toEqual([
        call.path,
        503,
        "node_starting",
      ]);
    }
    expect(fake.writes).toEqual([]);
    ready = true;
    const now = await starting.handler.handle(req("GET", "/v1/engines", { local: true }));
    expect(now.status).toBe(200);
    // A registry that cannot be read, or is held by another writer: the admin's status and code, as they are.
    for (const failure of [
      { status: 503, code: "registry_unreadable", message: "The registry cannot be read." },
      { status: 503, code: "registry_busy", message: "The registry is being written; try again." },
    ]) {
      const refuse = async (): Promise<AdminFailure> => ({ ok: false, ...failure });
      const broken = await node({
        admin: {
          ...fakeAdmin().admin,
          add: refuse,
          has: refuse,
        },
      });
      // The engines, a check and a clone read no registry.
      for (const call of SIX.filter(
        (c) =>
          c.path !== "/v1/engines" &&
          c.path !== "/v1/projects/check" &&
          c.path !== "/v1/projects/clone" &&
          !c.path.startsWith("/v1/node/"),
      )) {
        const answer = await broken.handler.handle(
          req(call.method, call.path, { body: call.body, local: true }),
        );
        expect([call.path, answer.status, bodyOf(answer).code]).toEqual([
          call.path,
          failure.status,
          failure.code,
        ]);
      }
    }
  });
});

describe("onboard who reaches the six", () => {
  test("psbc_a_paired_device_reaches_the_six_routes_from_anywhere", async () => {
    for (const call of SIX) {
      const name = `${call.method} ${call.path}`;
      const passes = async (options: Call, remoteUrl = false) => {
        const n = await node({ remoteUrl });
        const answer = await n.handler.handle(
          req(call.method, call.path, { body: call.body, cookie: n.cookie, ...options }),
        );
        return { answer, n };
      };
      // The socket, also on a node opened from outside; and TCP from each loopback address with no proxy's header.
      for (const remoteUrl of [false, true]) {
        const { answer } = await passes({ local: true }, remoteUrl);
        expect([name, "socket", remoteUrl, answer.status]).toEqual([
          name,
          "socket",
          remoteUrl,
          200,
        ]);
      }
      for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
        const { answer } = await passes({ peer });
        expect([name, peer, answer.status]).toEqual([name, peer, 200]);
      }
      // A paired device from anywhere has the rights of the socket (TASK-PSBC): behind a proxy, from the network, on a
      // node opened with --url. The line says it came from elsewhere.
      const elsewhere: [string, Call, boolean][] = [];
      for (const header of ["X-Forwarded-For", "Forwarded", "X-Real-IP", "Via"]) {
        elsewhere.push([
          `${header}: 127.0.0.1`,
          { headers: { [header.toLowerCase()]: "127.0.0.1" } },
          false,
        ]);
      }
      elsewhere.push(["a peer of the network", { peer: "100.64.0.7" }, false]);
      elsewhere.push(["an empty peer", { peer: "" }, false]);
      elsewhere.push(["loopback on a node with --url", {}, true]);
      for (const [why, options, remoteUrl] of elsewhere) {
        const { answer, n } = await passes(options, remoteUrl);
        expect([name, why, answer.status]).toEqual([name, why, 200]);
        for (const line of n.audit) expect(line).toStartWith(`device ${n.deviceId} (remote) `);
      }
    }
  });

  test("psbc_a_remote_device_meets_the_registry_like_the_socket", async () => {
    const n = await node();
    for (const path of ["/v1/projects/nope", "/v1/projects/nope/settings"]) {
      const method = path === "/v1/projects/nope" ? "DELETE" : "POST";
      // A DELETE says what goes by its address alone; only the settings carry a body.
      const body = method === "DELETE" ? undefined : { tasks: { store: "home" } };
      // A remote device is the person: an unknown id is looked up in the registry and is not there.
      const remote = await n.handler.handle(
        req(method, path, { body, cookie: n.cookie, peer: "192.168.1.9" }),
      );
      expect([path, remote.status, bodyOf(remote).code]).toEqual([path, 404, "unknown_project"]);
      // An unpaired caller learns nothing at all: 401, from anywhere, and no line.
      for (const peer of ["127.0.0.1", "192.168.1.9"]) {
        const unpaired = await n.handler.handle(req(method, path, { body, peer }));
        expect([path, peer, unpaired.status]).toEqual([path, peer, 401]);
      }
      // From this machine the id is looked up in the registry (not among the runtimes) and is not there.
      const here = await n.handler.handle(req(method, path, { body, cookie: n.cookie }));
      expect([path, here.status, bodyOf(here).code]).toEqual([path, 404, "unknown_project"]);
    }
    expect(n.writes).toEqual([]);
    expect(n.audit.filter((l) => l.includes("not_paired"))).toEqual([]);
    // A project the node has no runtime for (missing, not looked at yet) is still found by the registry.
    n.registry.set("gone", false);
    const removed = await n.handler.handle(req("DELETE", "/v1/projects/gone", { local: true }));
    expect(removed.status).toBe(200);
    expect(n.writes).toEqual(["remove gone"]);
  });
});

describe("onboard what the calls answer and audit", () => {
  test("onboard_every_call_is_audited_without_the_path", async () => {
    const n = await node();
    const marker = "/Users/me/UNIQUE-MARK-7f3a";
    const run = async (options: Call) => {
      const answers: WebResponse[] = [];
      answers.push(await n.handler.handle(req("GET", "/v1/engines", options)));
      answers.push(
        await n.handler.handle(
          req("POST", "/v1/projects/check", { body: { path: marker }, ...options }),
        ),
      );
      answers.push(
        await n.handler.handle(req("POST", "/v1/projects", { body: { path: marker }, ...options })),
      );
      answers.push(
        await n.handler.handle(
          req("POST", "/v1/projects/new-app/settings", {
            body: { tasks: { store: "project" } },
            ...options,
          }),
        ),
      );
      answers.push(
        await n.handler.handle(
          req("POST", "/v1/projects/new-app/settings", {
            body: { tasks: { store: "home" } },
            ...options,
          }),
        ),
      );
      answers.push(await n.handler.handle(req("DELETE", "/v1/projects/new-app", options)));
      for (const a of answers) expect(a.status).toBe(200);
      return answers;
    };
    const socket = await run({ local: true });
    expect(n.audit.splice(0)).toEqual([
      "local listed engines",
      "local checked a folder",
      "local added project new-app (prepared: git, config)",
      "local changed the settings of new-app",
      "local changed the settings of new-app",
      "local removed project new-app",
    ]);
    // The answers: the shapes of the contract, the path only to who gave it.
    expect(bodyOf(socket[0] as WebResponse).engines).toHaveLength(3);
    expect(bodyOf(socket[2] as WebResponse)).toEqual({
      ok: true,
      project: {
        id: "new-app",
        state: "off",
        reason: "the node has not looked at it yet",
      },
      init: { git: true, kodel: true },
      // A source of fixed projects never opens one added: the answer says it is still opening.
      status: "opening",
    });
    expect(bodyOf(socket[3] as WebResponse)).toEqual({ ok: true, ...SETTINGS_VIEW });
    expect(bodyOf(socket[5] as WebResponse)).toEqual({ ok: true, status: "gone" });
    await run({ cookie: n.cookie });
    const tcp = n.audit.splice(0);
    expect(tcp).toHaveLength(6);
    for (const line of tcp)
      expect(line.startsWith(`device ${n.deviceId} (this machine) `)).toBe(true);
    expect(tcp).toContain(
      `device ${n.deviceId} (this machine) added project new-app (prepared: git, config)`,
    );
    // Refusals: the code, and an id only when it is one.
    const refusedOnes: [WebRequest, string][] = [
      [
        req("POST", "/v1/projects", { body: { path: marker, id: "a" }, local: true }),
        "local was refused: id_taken (add a project)",
      ],
      [
        req("DELETE", `/v1/projects/${encodeURIComponent("../Evil Name")}`, { local: true }),
        "local was refused: unknown_project (remove project <invalid>)",
      ],
      [
        req("POST", "/v1/projects/a/settings", { body: { decisions: {} }, local: true }),
        "local was refused: bad_request (change the settings of a)",
      ],
      [
        req("POST", "/v1/projects/check", { body: { nopath: marker }, local: true }),
        "local was refused: bad_request (check a folder)",
      ],
    ];
    // A clone's line names neither the address, which may hold a secret, nor the folder.
    const cloned = await n.handler.handle(
      req("POST", "/v1/projects/clone", {
        body: { url: "https://u:UNIQUE-MARK@h/o/r.git", path: marker, name: "r" },
        local: true,
      }),
    );
    expect(cloned.status).toBe(200);
    expect(n.audit.splice(0)).toEqual(["local cloned a repository"]);
    for (const [r, line] of refusedOnes) {
      await n.handler.handle(r);
      expect(n.audit.splice(0)).toEqual([line]);
    }
    expect(n.audit).toEqual([]);
    // No line ever holds the path the caller sent.
    const all = [...tcp];
    for (const line of all) expect(line).not.toContain("UNIQUE-MARK");
  });

  test("onboard_every_call_is_audited_without_the_path: a failure's words stay out of the answer and the line", async () => {
    const thrown = await node({
      admin: {
        ...fakeAdmin().admin,
        add: async () => {
          throw new KodelError("INVALID_ARGUMENTS", `cannot write /Users/me/x with ${KEY}`);
        },
        check: async () => ({
          ok: false,
          status: 422,
          code: "path_not_usable",
          message: `the folder cannot be read (${KEY})`,
        }),
      },
    });
    const answer = await thrown.handler.handle(
      req("POST", "/v1/projects", { body: { path: "/Users/me/x" }, local: true }),
    );
    expect(answer.status).toBe(500);
    expect(String(answer.body)).not.toContain(KEY);
    const refused = await thrown.handler.handle(
      req("POST", "/v1/projects/check", { body: { path: "/Users/me/x" }, local: true }),
    );
    expect([refused.status, bodyOf(refused).code]).toEqual([422, "path_not_usable"]);
    expect(String(refused.body)).not.toContain(KEY);
    expect(thrown.audit).toEqual([
      "local was refused: failed (add a project)",
      "local was refused: path_not_usable (check a folder)",
    ]);
    for (const line of thrown.audit) expect(line).not.toContain("/Users/me/x");
  });

  test("onboard_settings_audit_lines", async () => {
    const results: AdminFailure[] = [
      {
        ok: false,
        status: 422,
        code: "settings_invalid",
        message: "tasks.sources: unknown",
      },
      { ok: false, status: 422, code: "settings_unusable", message: "Cannot be written." },
    ];
    let next = 0;
    const n = await node({
      admin: {
        ...fakeAdmin().admin,
        setSettings: async () => results[next++] ?? { ok: true, ...SETTINGS_VIEW },
      },
    });
    const set = (body: unknown, options: Call = { local: true }) =>
      n.handler.handle(req("POST", "/v1/projects/a/settings", { body, ...options }));
    const home = { tasks: { store: "home" } };
    expect((await set(home)).status).toBe(422);
    expect((await set(home)).status).toBe(422);
    expect((await set({ tasks: "yes" })).status).toBe(400);
    expect((await set(home, { cookie: n.cookie, peer: "10.1.2.3" })).status).toBe(200);
    expect((await set(home)).status).toBe(200);
    expect((await set(home, { cookie: n.cookie })).status).toBe(200);
    expect(n.audit).toEqual([
      "local was refused: settings_invalid (change the settings of a)",
      "local was refused: settings_unusable (change the settings of a)",
      "local was refused: bad_request (change the settings of a)",
      `device ${n.deviceId} (remote) changed the settings of a`,
      "local changed the settings of a",
      `device ${n.deviceId} (this machine) changed the settings of a`,
    ]);
  });

  test("onboard_settings_takes_only_the_allow_list", async () => {
    const n = await node();
    const set = (raw: string, options: Call = { local: true }) =>
      n.handler.handle(req("POST", "/v1/projects/a/settings", { raw, ...options }));
    for (const ok of [
      '{"tasks":{"store":"project"}}',
      '{"tasks":{"store":"home"}}',
      // The window's Agents section: how many runs and agents at once.
      '{"agents":{"max_runs":2}}',
    ]) {
      expect([ok, (await set(ok)).status]).toEqual([ok, 200]);
    }
    expect(n.writes).toEqual(["settings a project", "settings a home", "settings a undefined"]);
    n.writes.splice(0);
    const huge = JSON.stringify({ tasks: true, pad: "x".repeat(60_000) });
    for (const bad of [
      "{}",
      "[]",
      "null",
      '{"tasks":null}',
      '{"tasks":1}',
      '{"tasks":"yes"}',
      '{"decisions":{}}',
      '{"storage":"project"}',
      '{"project_id":"x"}',
      '{"serve":{}}',
      '{"mcp":{}}',
      '{"engines":{}}',
      '{"tasks":true}',
      '{"tasks":{},"serve":{}}',
      '{"tasks\\u0000\\u001b[31m":true}',
      '{"tasks":true,"tasks":false}',
      '{"tasks":true,"t\\u0061sks":false}',
      "{tasks:true}",
      huge,
    ]) {
      const answer = await set(bad);
      expect([bad.slice(0, 40), answer.status, bodyOf(answer).code]).toEqual([
        bad.slice(0, 40),
        400,
        "bad_request",
      ]);
      // The answer names no key the caller sent.
      for (const word of ["decisions", "storage", "project_id", "engines", "pad"]) {
        expect(String(answer.body)).not.toContain(word);
      }
    }
    expect(n.writes).toEqual([]);
    const notJson = await set('{"tasks":{"store":"home"}}', { local: true, json: false });
    expect(notJson.status).toBe(415);
    const unknown = await n.handler.handle(
      req("POST", "/v1/projects/nope/settings", {
        body: { tasks: { store: "home" } },
        local: true,
      }),
    );
    expect([unknown.status, bodyOf(unknown).code]).toEqual([404, "unknown_project"]);
    const remote = await set('{"tasks":{"store":"home"}}', { cookie: n.cookie, peer: "10.0.0.2" });
    expect(remote.status).toBe(200);
    expect(n.writes).toEqual(["settings a home"]);
  });

  test("onboard_settings_takes_only_the_allow_list: a repeated key is found in any object", () => {
    expect(repeatsAKey('{"a":1,"b":{"a":2},"c":[{"a":1},{"a":2}]}')).toBe(false);
    expect(repeatsAKey('{"a":"\\"a\\":","b":1}')).toBe(false);
    expect(repeatsAKey('{"a":1,"a":2}')).toBe(true);
    expect(repeatsAKey('{"x":{"a":1,"\\u0061":2}}')).toBe(true);
    expect(repeatsAKey('[{"a":1},{"b":{"c":1,"c":1}}]')).toBe(true);
  });
});

// ── real sockets ────────────────────────────────────────────────────────────

function shortDir(): string {
  for (const root of ["/tmp", process.env.TMPDIR ?? ""].filter((r) => r !== "")) {
    try {
      const made = mkdtempSync(join(root, "kob-"));
      if (Buffer.byteLength(join(made, "run", "node.sock")) <= 100) return made;
      rmSync(made, { recursive: true, force: true });
    } catch {
      // the next root
    }
  }
  throw new Error("no short folder that can be written");
}

const unixProbe = await new Promise<string | undefined>((resolve) => {
  let base: string;
  try {
    base = shortDir();
  } catch (error) {
    resolve(`a unix socket cannot be bound here (${(error as Error).message})`);
    return;
  }
  const probe = createNetServer();
  probe.once("error", (error) => {
    rmSync(base, { recursive: true, force: true });
    resolve(`a unix socket cannot be bound here (${error.message})`);
  });
  probe.listen(join(base, "p.sock"), () =>
    probe.close(() => {
      rmSync(base, { recursive: true, force: true });
      resolve(undefined);
    }),
  );
});
const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createNetServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
for (const why of [unixProbe, loopback]) {
  if (why !== undefined) console.log(`skipped: the onboarding tests on real sockets: ${why}`);
}
const unavailable = unixProbe ?? loopback;
// As the other socket tests: where CI sets KODEL_REQUIRE_SOCKET, a skip is a failure.
const realTest: typeof test =
  unavailable !== undefined && process.env.KODEL_REQUIRE_SOCKET === "1"
    ? (((name: string) =>
        test(name, () => {
          throw new Error(`KODEL_REQUIRE_SOCKET=1: a skip is a failure (${unavailable})`);
        })) as unknown as typeof test)
    : test.skipIf(unavailable !== undefined);

/** One request at a unix socket or a TCP port. */
function call(
  to: { socketPath: string } | { port: number },
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const text = options.body === undefined ? undefined : JSON.stringify(options.body);
    const r = httpRequest(
      {
        ...("socketPath" in to
          ? { socketPath: to.socketPath }
          : { host: "127.0.0.1", port: to.port }),
        method,
        path,
        headers: {
          ...(text === undefined ? {} : { "content-type": "application/json" }),
          ...options.headers,
        },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    r.on("error", reject);
    r.end(text);
  });
}

describe("onboard over real sockets", () => {
  let base: string;
  beforeEach(() => {
    if (unixProbe === undefined) base = shortDir();
  });
  afterEach(() => {
    if (base !== undefined) rmSync(base, { recursive: true, force: true });
  });

  async function serve(
    options: { remoteUrl?: boolean; views?: () => NodeProjectView[]; pollMs?: number } = {},
  ) {
    const devices = new DeviceStore(join(base, "web"));
    const audit: string[] = [];
    const fake = fakeAdmin();
    const source = sourceOf([{ id: "a", api: await demoApi(Date.now()) }], options.views);
    const handler = createHandler({
      source,
      devices,
      assets: ASSETS,
      secureCookie: false,
      audit: (line) => audit.push(line),
      admin: fake.admin,
      ...(options.remoteUrl === undefined ? {} : { remoteUrl: options.remoteUrl }),
    });
    const web = startWebServer({
      handler,
      source,
      pollMs: options.pollMs ?? 20,
      keepAliveMs: 1_000,
    });
    const bound = await bindNodeSocket(web.localServer, { base });
    if (!bound.ok) throw new Error(bound.reason);
    await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", resolve));
    const address = web.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const cookie =
      (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ??
      "";
    const tcpHeaders = (extra: Record<string, string> = {}) => ({
      cookie: `${COOKIE}=${cookie}`,
      origin: `http://127.0.0.1:${port}`,
      ...extra,
    });
    const close = async () => {
      await web.close(50);
      bound.close();
    };
    return { web, socket: { socketPath: bound.path }, port, tcpHeaders, audit, close, ...fake };
  }

  realTest("psbc_a_paired_device_reaches_the_six_routes: a real socket and port", async () => {
    for (const remoteUrl of [false, true]) {
      const node = await serve({ remoteUrl });
      try {
        for (const c of SIX) {
          // The socket passes, also on a node with --url, with no cookie and no Origin.
          const reset = () => {
            node.registry.clear();
            node.registry.set("a", false);
          };
          const bySocket = await call(node.socket, c.method, c.path, { body: c.body });
          expect([remoteUrl, c.path, bySocket.status]).toEqual([remoteUrl, c.path, 200]);
          reset();
          const before = [...node.writes];
          // The loopback port with the device's cookie: in, also on a node opened from outside.
          const byPort = await call({ port: node.port }, c.method, c.path, {
            body: c.body,
            headers: node.tcpHeaders(),
          });
          expect([remoteUrl, c.path, byPort.status]).toEqual([remoteUrl, c.path, 200]);
          reset();
          expect(node.writes.length).toBeGreaterThanOrEqual(before.length);
          // Behind a proxy the device is still the person: in, and the line says remote.
          for (const headers of [
            { "x-forwarded-for": "127.0.0.1" },
            { forwarded: "for=127.0.0.1" },
            { "x-real-ip": "127.0.0.1" },
            { via: "1.1 proxy" },
            { via: "1.1 a, 1.1 b" },
          ] as Record<string, string>[]) {
            const proxied = await call({ port: node.port }, c.method, c.path, {
              body: c.body,
              headers: node.tcpHeaders(headers),
            });
            expect([c.path, headers, proxied.status]).toEqual([c.path, headers, 200]);
            expect(node.audit.at(-1)).toMatch(/^device \S+ \(remote\) /);
            reset();
          }
          // Unpaired from the loopback port: 401.
          const unpaired = await call({ port: node.port }, c.method, c.path, {
            body: c.body,
            headers: { origin: `http://127.0.0.1:${node.port}` },
          });
          expect([c.path, unpaired.status]).toEqual([c.path, 401]);
        }
      } finally {
        await node.close();
      }
    }
  });

  realTest("onboard_known_gap_tcp_forward_without_headers_is_local", async () => {
    // A forward that adds no header (`ssh -L`, a TCP proxy) comes from the loopback and looks local: the known gap
    // (docs/web.md). Since TASK-PSBC it decides nothing (a device reaches the six from anywhere), only what the
    // line says. This test turns red when the gap is closed, and then says so.
    const node = await serve();
    const forward: NetServer = createNetServer((client) => {
      const upstream = connect(node.port, "127.0.0.1");
      client.pipe(upstream).pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    try {
      await new Promise<void>((resolve) => forward.listen(0, "127.0.0.1", resolve));
      const address = forward.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const answer = await call({ port }, "POST", "/v1/projects/check", {
        body: { path: "/Users/me/new-app" },
        // The page's own origin as the forwarded port shows it: what a browser at the far end would send.
        headers: { ...node.tcpHeaders(), origin: `http://127.0.0.1:${port}` },
      });
      expect(answer.status).toBe(200);
      expect(node.audit.at(-1)).toMatch(/^device \S+ \(this machine\) checked a folder$/);
    } finally {
      forward.close();
      await node.close();
    }
  });

  realTest("onboard_change_is_announced_by_the_next_look_of_the_node", async () => {
    // What the node has looked at: the handler's calls never change it, only a look does (the node's loop).
    let seen: NodeProjectView[] = [{ id: "a", path: "/a", state: "active" }];
    const node = await serve({ views: () => seen });
    const text: string[] = [];
    try {
      const stream = await new Promise<IncomingMessage>((resolve, reject) => {
        const r = httpRequest(
          { socketPath: node.socket.socketPath, method: "GET", path: "/v1/events" },
          resolve,
        );
        r.on("error", reject);
        r.end();
      });
      stream.on("data", (chunk: Buffer) => text.push(chunk.toString("utf8")));
      await new Promise((r) => setTimeout(r, 60));
      const added = await call(node.socket, "POST", "/v1/projects", {
        body: { path: "/Users/me/new-app" },
      });
      // The answer comes from the admin, without waiting for the node.
      expect(added.status).toBe(200);
      expect(JSON.parse(added.body).project.id).toBe("new-app");
      // Several ticks of the stream: nothing about the new project until the node looks.
      await new Promise((r) => setTimeout(r, 120));
      expect(text.join("")).not.toContain("new-app");
      // A page of the new project is not served before the node opens it.
      const early = await call(node.socket, "GET", "/v1/projects/new-app/runs");
      expect([early.status, JSON.parse(early.body).code]).toEqual([404, "unknown_project"]);
      // The node's next look: the list changes, and the stream says so with `event: node`.
      seen = [...seen, { id: "new-app", path: "/Users/me/new-app", state: "off" }];
      await new Promise((r) => setTimeout(r, 120));
      const after = text.join("");
      expect(after).toMatch(/event: node\ndata: [^\n]*"new-app"/);
      expect(after).not.toContain("/Users/me/new-app");
      stream.destroy();
    } finally {
      await node.close();
    }
  });
});

describe("zdxq the queue's Start and Stop", () => {
  test("zdxq_any_paired_device_pauses_a_queue_from_afar_and_a_token_cannot", async () => {
    const n = await node();
    const remote = { cookie: n.cookie, peer: "192.168.1.9" };
    const stop = await n.handler.handle(
      req("POST", "/v1/projects/a/autostart", { body: { paused: true }, ...remote }),
    );
    expect(stop.status).toBe(200);
    expect(bodyOf(stop)).toEqual({ ok: true, paused: { by: "phone", at: expect.any(Number) } });
    const start = await n.handler.handle(
      req("POST", "/v1/node/autostart", { body: { paused: false }, ...remote }),
    );
    expect(bodyOf(start)).toEqual({ ok: true });
    expect(n.pauses).toEqual([
      { project: "a", paused: true, by: "phone" },
      { paused: false, by: "phone" },
    ]);
    expect(n.audit).toEqual([
      `device ${n.deviceId} "phone" paused the queue of a`,
      `device ${n.deviceId} "phone" resumed the node's queue`,
    ]);
    // The local socket is the device `local`.
    await n.handler.handle(
      req("POST", "/v1/node/autostart", { body: { paused: true }, local: true }),
    );
    expect(n.pauses.at(-1)).toEqual({ paused: true, by: "local" });
    // An MCP token is no device; an unpaired caller neither.
    const asked: Record<string, string>[] = [
      { authorization: "Bearer kodel_abcdefabcdefabcdefabcdef" },
      {},
    ];
    for (const headers of asked) {
      const answer = await n.handler.handle(
        req("POST", "/v1/node/autostart", { body: { paused: true }, headers, peer: "192.168.1.9" }),
      );
      expect(answer.status).toBe(401);
    }
    // A project the node does not serve, and a body it does not read.
    const unknown = await n.handler.handle(
      req("POST", "/v1/projects/nope/autostart", { body: { paused: true }, ...remote }),
    );
    expect(unknown.status).toBe(404);
    const bad = await n.handler.handle(
      req("POST", "/v1/node/autostart", { body: { paused: "yes" }, ...remote }),
    );
    expect(bad.status).toBe(400);
    expect(n.pauses).toHaveLength(3);
  });
});

describe("psbc a remote node set up from the window", () => {
  test("psbc_a_remote_device_clones_with_a_token_the_audit_never_holds", async () => {
    const seen: Parameters<NodeAdmin["clone"]>[0][] = [];
    const n = await node({
      remoteUrl: true,
      admin: {
        ...fakeAdmin().admin,
        clone: async (input) => {
          seen.push(input);
          return { ok: true, path: `${input.path}/r`, url: input.url };
        },
      },
    });
    const token = "github_pat_UNIQUEMARK0123456789";
    const answer = await n.handler.handle(
      req("POST", "/v1/projects/clone", {
        body: {
          url: "https://github.com/o/r.git",
          path: "/srv",
          token,
          token_env: "GITHUB_TOKEN",
        },
        cookie: n.cookie,
        peer: "100.64.0.7",
      }),
    );
    expect(answer.status).toBe(200);
    expect(seen).toEqual([
      { url: "https://github.com/o/r.git", path: "/srv", token, token_env: "GITHUB_TOKEN" },
    ]);
    expect(n.audit).toEqual([`device ${n.deviceId} (remote) cloned a repository`]);
    expect(String(answer.body)).not.toContain("UNIQUEMARK");
    // A field the API does not name is refused, as before.
    const extra = await n.handler.handle(
      req("POST", "/v1/projects/clone", {
        body: { url: "https://github.com/o/r.git", path: "/srv", password: token },
        cookie: n.cookie,
        peer: "100.64.0.7",
      }),
    );
    expect(extra.status).toBe(400);
  });

  test("psbc_a_paired_device_issues_a_pairing_code_for_another", async () => {
    const n = await node({ remoteUrl: true });
    const issued = await n.handler.handle(
      req("POST", "/v1/pair/code", { body: {}, cookie: n.cookie, peer: "100.64.0.7" }),
    );
    expect(issued.status).toBe(200);
    expect(issued.headers["cache-control"]).toBe("no-store");
    const code = String(bodyOf(issued).code);
    expect(code.length).toBeGreaterThan(10);
    expect(Number(bodyOf(issued).expires_at)).toBeGreaterThan(Date.now());
    expect(n.audit).toEqual([`device ${n.deviceId} (remote) issued a pairing code`]);
    expect(n.audit.join("\n")).not.toContain(code);
    // The code pairs a new device, once.
    const paired = await n.handler.handle(
      req("POST", "/v1/pair", { body: { code, name: "laptop" }, peer: "100.64.0.8" }),
    );
    expect(paired.status).toBe(200);
    const again = await n.handler.handle(
      req("POST", "/v1/pair", { body: { code, name: "laptop" }, peer: "100.64.0.8" }),
    );
    expect(again.status).toBe(403);
    // The socket may issue one too; an unpaired caller and an MCP token may not.
    const bySocket = await n.handler.handle(
      req("POST", "/v1/pair/code", { body: {}, local: true }),
    );
    expect(bySocket.status).toBe(200);
    const unpaired = await n.handler.handle(
      req("POST", "/v1/pair/code", { body: {}, peer: "100.64.0.7" }),
    );
    expect(unpaired.status).toBe(401);
    const token = await n.handler.handle(
      req("POST", "/v1/pair/code", {
        body: {},
        peer: "100.64.0.7",
        headers: { authorization: "Bearer kodel_abc_def" },
      }),
    );
    expect(token.status).toBe(401);
    // A page of another site cannot make a browser ask for one.
    const foreign = await n.handler.handle(
      req("POST", "/v1/pair/code", {
        body: {},
        cookie: n.cookie,
        peer: "100.64.0.7",
        origin: "https://evil.example",
      }),
    );
    expect(foreign.status).toBe(403);
  });
});

describe("remove with the files", () => {
  test("rmfiles_the_files_go_after_the_remove_and_the_answer_and_audit_say_so", async () => {
    const n = await node();
    n.registry.set("new-app", false);
    const answer = await n.handler.handle(
      req("DELETE", "/v1/projects/new-app?files=1", { cookie: n.cookie }),
    );
    expect(answer.status).toBe(200);
    expect(bodyOf(answer)).toEqual({
      ok: true,
      status: "gone",
      deleted: ["/wt/new-app/r_1", "/work/new-app"],
    });
    expect(n.writes).toEqual(["plan delete new-app", "remove new-app", "delete files new-app"]);
    // Who, and that files were deleted; the lines name no path.
    expect(n.audit).toEqual([
      `device ${n.deviceId} (this machine) removed project new-app`,
      `device ${n.deviceId} (this machine) deleted the files of removed project new-app from the node's disk: its folder and 1 worktree`,
    ]);
    // Without the flag nothing is planned or deleted; a flag of another value is not understood.
    n.registry.set("other", false);
    n.writes.splice(0);
    const plain = await n.handler.handle(req("DELETE", "/v1/projects/other", { local: true }));
    expect(bodyOf(plain)).toEqual({ ok: true, status: "gone" });
    expect(n.writes).toEqual(["remove other"]);
    n.registry.set("other", false);
    const odd = await n.handler.handle(
      req("DELETE", "/v1/projects/other?files=yes", { local: true }),
    );
    expect(odd.status).toBe(400);
  });

  test("rmfiles_a_refused_plan_removes_nothing_and_says_why", async () => {
    const f = fakeAdmin({
      planDelete: async () => ({
        ok: false,
        status: 409,
        code: "agents_at_work",
        message: "agents of the project are at work (kw-r_1)",
      }),
    });
    const n = await node({ admin: f.admin });
    f.registry.set("busy", false);
    const answer = await n.handler.handle(
      req("DELETE", "/v1/projects/busy?files=1", { local: true }),
    );
    expect(answer.status).toBe(409);
    expect(bodyOf(answer)).toMatchObject({ code: "agents_at_work" });
    expect(String(bodyOf(answer).message)).toContain("kw-r_1");
    expect(f.writes).toEqual([]);
    expect(f.registry.has("busy")).toBe(true);
    expect(n.audit).toEqual(["local was refused: agents_at_work (remove project busy)"]);
  });

  test("rmfiles_a_delete_that_fails_after_the_remove_says_the_project_is_removed", async () => {
    const f = fakeAdmin({
      deleteFiles: async () => ({
        ok: false,
        status: 500,
        code: "delete_failed",
        message: "/work/x could not be deleted",
      }),
    });
    const n = await node({ admin: f.admin });
    f.registry.set("x", false);
    const answer = await n.handler.handle(req("DELETE", "/v1/projects/x?files=1", { local: true }));
    expect(answer.status).toBe(500);
    expect(bodyOf(answer).message).toBe(
      "the project is removed from the node, but its files were not deleted: /work/x could not be deleted",
    );
    expect(f.registry.has("x")).toBe(false);
    expect(n.audit).toEqual([
      "local removed project x",
      "local was refused: delete_failed (remove project x)",
    ]);
  });
});
