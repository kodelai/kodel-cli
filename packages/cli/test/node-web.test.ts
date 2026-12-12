/**
 * The node's web server (TASK-JEGN): every registered project at one address under `/v1`, each answered
 * with its own API and its own redaction; a person is a paired device, a token opens the MCP endpoint
 * and nothing else; the table of routes is the whole surface. The rules are tested on the handler, with
 * no port; what needs a socket (the streams, MCP, a stop) is skipped with its reason where none can be
 * bound.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "@kodel-ai/local";
import { KodelError, parseWorkspaceId, type WorkspacePlace } from "@kodel-ai/pipeline-core";
import {
  groupRuns,
  inboxLink,
  inboxText,
  isWaiting,
  pickProject,
  projectToOpen,
} from "@kodel-ai/ui/projects";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { runCli } from "../src/cli";
import type { ManagerNodeToken } from "../src/manager-node-server";
import type { GateDetail, Session } from "../src/tui/session";
import type { CardSlot, TasksLoad } from "../src/tui/tasks-load";
import type { AgentStream } from "../src/web/agent";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  HANDLED,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import {
  listenError,
  type NodeProjectView,
  type NodeWebOptions,
  PortTaken,
  startNodeWeb,
} from "../src/web/node-web";
import {
  ADMIN_ROUTES,
  isMcpRoute,
  MCP_ACCESS_ROUTES,
  routeKey,
  SCOPE,
  STREAM_ROUTES,
  TUNNEL_ROUTES,
  UPGRADE_ROUTES,
} from "../src/web/scope";
import { TokenStore } from "../src/web/tokens";
import { at, daemonRunRefused, type FakeProject, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-node-web-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const loopback = await new Promise<string | undefined>((resolve) => {
  const probe = createNetServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(undefined)));
});
if (loopback !== undefined) console.log(`skipped: the node's socket tests: ${loopback}`);
const portTest = test.skipIf(loopback !== undefined);
const daemonTest = test.skipIf(loopback !== undefined || daemonRunRefused !== undefined);

const HOST = "127.0.0.1:4317";
const ASSETS = { html: "<html></html>", js: "app()", css: "body{}" };
const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

function request(
  method: string,
  path: string,
  options: {
    cookie?: string;
    body?: unknown;
    origin?: string;
    headers?: Record<string, string>;
  } = {},
): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  const headers: WebRequest["headers"] = { host: HOST, ...options.headers };
  if (options.cookie !== undefined) headers.cookie = `${COOKIE}=${options.cookie}`;
  if (method !== "GET") {
    headers.origin = options.origin ?? `http://${HOST}`;
    headers["content-type"] = "application/json";
  }
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    body: JSON.stringify(options.body ?? {}),
    ip: "10.0.0.1",
  };
}

const session = (id: string, title: string, status: Session["status"] = "running"): Session => ({
  id,
  title,
  pipeline: "dev",
  status,
  step: "build",
  since: 0,
  steps: [],
  log: [],
});

/** A project whose every text says `text`, and which records what it was made to write. */
async function wordyApi(project: string, text: string, done: string[] = []): Promise<WebApi> {
  const base = await demoApi(Date.now());
  const tasks: TasksLoad = {
    status: "ready",
    rows: [{ key: "T-1", title: `task ${text}`, state: "todo", status: "todo", runCount: 0 }],
    more: false,
    problems: 0,
    todo: [],
    todoCut: false,
  };
  const card: CardSlot = {
    status: "ready",
    card: {
      key: "T-1",
      title: `task ${text}`,
      state: "todo",
      status: "todo",
      runs: [],
      body: `body ${text}`,
      comments: [],
      subtasks: [],
    },
  };
  const detail = {
    kind: "running",
    node: "build",
    attempt: 1,
    position: "step 1 of 1",
    prompt: `do ${text}`,
    visits: [],
    checks: [],
    changes: { files: [] },
    changedAfterChecks: [],
    comments: [],
    metrics: {},
    agentLog: [{ ts: 1, kind: "text", text: `tail ${text}` }],
    journal: [],
  } as unknown as GateDetail;
  return {
    ...base,
    source: "project",
    project,
    sessions: async () => ({ sessions: [session("r_1", `run ${text}`)], proposals: 0 }),
    detail: async () => detail,
    diff: async () => ({ kind: "text", text: `@@ -1,1 +1,1 @@\n-a\n+${text}\n`, truncated: false }),
    tasks: async () => tasks,
    task: async () => card,
    addTaskComment: async (key) => {
      done.push(`comment ${key}`);
    },
    createTask: async () => {
      done.push("create");
      return { key: "T-2" };
    },
    addComment: async (runId) => {
      done.push(`run comment ${runId}`);
    },
    deleteComment: async (runId) => {
      done.push(`run uncomment ${runId}`);
    },
    check: async () => {
      done.push("check");
      return { ok: true } as never;
    },
    decide: async () => {
      done.push("decide");
      return { ok: true } as never;
    },
    ask: async () => {
      done.push("ask");
      return { turns: [] };
    },
    cancel: async (runId) => {
      done.push(`cancel ${runId}`);
      return { ok: false, code: "REFUSED", message: `no: ${text}` };
    },
    startTask: {
      check: async (key) => {
        done.push(`start check ${key}`);
        return { ok: false, result: { status: "refused", why: "x", reason: text } } as never;
      },
      start: async (input) => {
        done.push(`start ${input.key}`);
        return { status: "refused", why: "x", reason: text } as never;
      },
    },
    stopAgent: async (runId) => {
      done.push(`stop ${runId}`);
      return { status: "refused", why: "x", reason: text } as never;
    },
    agentSession: async () => ({
      id: "s-1",
      name: `kw-r_1 ${text}`,
      mode: "sdk",
      state: "running",
      capabilities: {} as never,
    }),
    agentInterrupt: async (runId) => {
      done.push(`interrupt ${runId}`);
      return { ok: true };
    },
    agentSend: async (runId) => {
      done.push(`send ${runId}`);
      return { ok: true };
    },
  };
}

async function paired(projects: FakeProject[], views?: () => NodeProjectView[]) {
  const devices = new DeviceStore(join(dir, "web"));
  const audit: { line: string; project?: string }[] = [];
  const handler = createHandler({
    source: sourceOf(projects, views),
    devices,
    assets: ASSETS,
    secureCookie: false,
    audit: (line, project) => audit.push({ line, ...(project === undefined ? {} : { project }) }),
  });
  const credential =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  return { handler, cookie: credential, audit, devices };
}

const A_SECRET = "ALPHA-SECRET-1";
const B_SECRET = "BRAVO-SECRET-2";
const ruleA = (text: string) => text.replaceAll(A_SECRET, "[A]");
const ruleB = (text: string) => text.replaceAll(B_SECRET, "[B]");
const KEY = `sk-ant-${"q".repeat(10)}${"Z9".repeat(8)}`;

describe("jegn the node's /v1 API", () => {
  test("jegn_api_v1_redacts_with_each_projects_rules", async () => {
    const both = `${A_SECRET} ${B_SECRET}`;
    const { handler, cookie, audit } = await paired(
      [
        { id: "a", api: await wordyApi("a", both), redact: ruleA },
        { id: "b", api: await wordyApi("b", both), redact: ruleB },
      ],
      () => [
        { id: "a", path: "/a", state: "active" },
        { id: "b", path: "/b", state: "active" },
        // The node's words, with the text of an exception that slipped in: the key never leaves.
        { id: "c", path: "/c", state: "error", reason: `cannot be opened: ${KEY}` },
      ],
    );
    const get = async (project: string, rest: string) =>
      String((await handler.handle(request("GET", at(project, rest), { cookie }))).body);
    for (const [project, own, other] of [
      ["a", A_SECRET, B_SECRET],
      ["b", B_SECRET, A_SECRET],
    ] as const) {
      for (const rest of [
        "/runs",
        "/runs/r_1",
        "/runs/r_1/diff?path=a.ts",
        "/tasks",
        "/tasks/T-1",
        "/runs/r_1/agent",
      ]) {
        const raw = await get(project, rest);
        // A diff comes in coloured pieces: its lines are read whole.
        const text = rest.includes("/diff")
          ? (JSON.parse(raw) as { diff: { rows: { segs: { text: string }[] }[] } }).diff.rows
              .map((r) => r.segs.map((g) => g.text).join(""))
              .join("\n")
          : raw;
        expect(text).toContain(project === "a" ? "[A]" : "[B]");
        expect(text).not.toContain(own);
        // Another project's rule is not this one's.
        expect(text).toContain(other);
      }
      // The audit line of a cancel names the reason through the project's own rule.
      const checked = bodyOf(
        await handler.handle(
          request("POST", at(project, "/runs/r_1/cancel/check"), {
            cookie,
            body: { reason: `a duplicate of ${own}` },
          }),
        ),
      );
      const refused = await handler.handle(
        request("POST", at(project, "/runs/r_1/cancel/decide"), {
          cookie,
          body: { flow: checked.flow },
        }),
      );
      expect(String(refused.body)).not.toContain(own);
      const line = audit.at(-1);
      expect(line?.project).toBe(project);
      expect(line?.line).toContain("cancel r_1");
      expect(line?.line).not.toContain(own);
    }
    const projects = String(
      (await handler.handle(request("GET", "/v1/projects", { cookie }))).body,
    );
    expect(projects).toContain('"state":"error"');
    expect(projects).not.toContain(KEY);
    // A project with no runtime serves nothing.
    expect((await handler.handle(request("GET", at("c", "/runs"), { cookie }))).status).toBe(404);
  });

  test("jegn_inbox_lists_every_project", async () => {
    const { handler, cookie } = await paired([
      {
        id: "a",
        api: await wordyApi("a", "x"),
        inbox: [{ kind: "gate", run_id: "r_a", node_slug: "approve", command: "kodel gate r_a" }],
      },
      {
        id: "b",
        api: await wordyApi("b", "y"),
        inbox: [{ kind: "task_approval", key: "T-7", title: "a task an agent made" }],
      },
    ]);
    const answer = bodyOf(await handler.handle(request("GET", "/v1/inbox", { cookie })));
    expect(answer.entries).toEqual([
      {
        project: "a",
        kind: "gate",
        run_id: "r_a",
        node_slug: "approve",
        command: "kodel gate r_a",
      },
      { project: "b", kind: "task_approval", key: "T-7", title: "a task an agent made" },
    ]);
    expect((await handler.handle(request("GET", "/v1/inbox"))).status).toBe(401);
  });

  test("jegn_api_v1_redacts_with_each_projects_rules: an error of a project's route is redacted by its rules", async () => {
    const api = await wordyApi("a", "x");
    const { handler, cookie } = await paired([
      {
        id: "a",
        api: {
          ...api,
          sessions: async () => {
            throw new Error(`the runs cannot be read: ${A_SECRET}`);
          },
        },
        redact: ruleA,
        inbox: [],
      },
    ]);
    const answer = await handler.handle(request("GET", at("a", "/runs"), { cookie }));
    expect(answer.status).toBe(500);
    expect(String(answer.body)).not.toContain(A_SECRET);
    expect(String(answer.body)).toContain("[A]");
  });

  test("jegn_every_turn_on_is_announced: the shared list names a project the node acts in", async () => {
    const { handler, cookie } = await paired(
      [{ id: "a", api: await wordyApi("a", "x"), inbox: [] }],
      () => [{ id: "a", path: "/code/a", state: "active", serving_since: 1_000 }],
    );
    const answer = bodyOf(await handler.handle(request("GET", "/v1/inbox", { cookie })));
    expect(answer.entries).toEqual([
      {
        project: "a",
        kind: "node_serving",
        since: 1_000,
        title: "the node starts tasks here on its own since 1970-01-01T00:00:01.000Z",
      },
    ]);
  });

  test("jegn_api_refuses_person_acts_without_a_paired_device", async () => {
    const done: string[] = [];
    const { handler, cookie } = await paired([{ id: "a", api: await wordyApi("a", "x", done) }]);
    const tokens = new TokenStore(join(dir, "web"));
    const full = (await tokens.add({ name: "laptop", rights: "all", projects: "all" })).token;
    const reader = (await tokens.add({ name: "phone", rights: ["see"], projects: "all" })).token;
    const pathOf = (pattern: string) =>
      pattern.replace("{id}", "a").replace("{run}", "r_1").replace("{key}", "T-1");
    const writes = SCOPE.filter((r) => r.method !== "GET" && r.auth === "device");
    expect(writes.length).toBeGreaterThan(10);
    for (const route of writes) {
      const path = pathOf(route.path);
      const body = { text: "hi", reason: "a long enough reason", flow: 1, title: "t" };
      for (const token of [full, reader]) {
        const answer = await handler.handle(
          request(route.method, path, { body, headers: { authorization: `Bearer ${token}` } }),
        );
        expect([route.path, answer.status]).toEqual([route.path, 401]);
      }
      expect((await handler.handle(request(route.method, path, { body }))).status).toBe(401);
      const foreign = await handler.handle(
        request(route.method, path, { body, cookie, origin: "https://evil.example" }),
      );
      expect([route.path, foreign.status]).toEqual([route.path, 403]);
    }
    // A token reads nothing either.
    for (const route of SCOPE.filter((r) => r.method === "GET" && r.auth === "device")) {
      if (STREAM_ROUTES.has(routeKey(route)) || TUNNEL_ROUTES.has(routeKey(route))) continue;
      const answer = await handler.handle(
        request("GET", pathOf(route.path), { headers: { authorization: `Bearer ${full}` } }),
      );
      expect([route.path, answer.status]).toEqual([route.path, 401]);
    }
    expect(done).toEqual([]);
  });

  test("jegn_api_scope_table_is_pinned", async () => {
    const PINNED = [
      "GET / none",
      "GET /index.html none",
      "GET /app.js none",
      "GET /app.css none",
      "GET /manifest.webmanifest none",
      "GET /icon.svg none",
      "GET /healthz none",
      "POST /v1/pair none",
      "POST /v1/pair/code device",
      "GET /v1/node device",
      "GET /v1/node/readiness device",
      "GET /v1/projects device",
      "POST /v1/node/autostart device",
      "POST /v1/projects/{id}/autostart device",
      "GET /v1/inbox device",
      "GET /v1/events device",
      "GET /v1/managers/engines device",
      "GET /v1/managers device",
      "POST /v1/managers device",
      "GET /v1/managers/{manager} device",
      "GET /v1/managers/{manager}/events device",
      "POST /v1/managers/{manager}/send device",
      "POST /v1/managers/{manager}/interrupt device",
      "POST /v1/managers/{manager}/options device",
      "GET /v1/node/manager device",
      "POST /v1/node/manager device",
      "POST /v1/managers/{manager}/stop device",
      "GET /v1/managers/{manager}/voice device",
      "GET /v1/voice device",
      "GET /v1/managers/{manager}/voice/talks device",
      "GET /v1/node/voice device",
      "POST /v1/node/voice device",
      "POST /v1/node/voice/{provider} device",
      "DELETE /v1/node/voice/{provider} device",
      "POST /v1/node/voice/{provider}/sample device",
      "POST /v1/node/voice/{provider}/models device",
      "GET /v1/engines device",
      "GET /v1/node/settings device",
      "POST /v1/node/settings device",
      "GET /v1/node/github device",
      "POST /v1/node/github/connect device",
      "POST /v1/node/github/disconnect device",
      "GET /v1/node/github/repos device",
      "GET /v1/node/update device",
      "POST /v1/node/update device",
      "POST /v1/projects/check device",
      "POST /v1/projects/clone device",
      "POST /v1/projects device",
      "DELETE /v1/projects/{id} device",
      "GET /v1/projects/{id}/settings device",
      "POST /v1/projects/{id}/settings device",
      "GET /v1/projects/{id}/plugins device",
      "POST /v1/projects/{id}/plugins device",
      "DELETE /v1/projects/{id}/plugins/{plugin} device",
      "POST /v1/projects/{id}/plugins/{plugin}/update device",
      "POST /v1/projects/{id}/plugins/{plugin}/options device",
      "POST /v1/projects/{id}/plugins/{plugin}/trust device",
      "POST /v1/projects/{id}/plugins/{plugin}/untrust device",
      "GET /v1/node/connectors device",
      "POST /v1/node/connectors device",
      "DELETE /v1/node/connectors/{connector} device",
      "POST /v1/node/connectors/{connector}/probe device",
      "POST /v1/node/connectors/{connector}/approve device",
      "POST /v1/node/connectors/{connector}/unapprove device",
      "POST /v1/node/connectors/{connector}/manager device",
      "DELETE /v1/node/connectors/{connector}/manager device",
      "GET /v1/node/plugins/proposals device",
      "DELETE /v1/node/plugins/proposals/{proposal} device",
      "GET /v1/node/plugins/dev device",
      "POST /v1/node/plugins/dev device",
      "GET /v1/node/plugins/dev/{plugin} device",
      "POST /v1/node/plugins/dev/{plugin}/accept device",
      "GET /v1/node/plugins/dev/{plugin}/versions device",
      "POST /v1/node/plugins/dev/{plugin}/restore device",
      "GET /v1/node/plugins/dev/{plugin}/sessions device",
      "POST /v1/node/plugins/dev/{plugin}/sessions device",
      "GET /v1/node/plugins/dev/{plugin}/sessions/{session} device",
      "GET /v1/node/plugins/dev/{plugin}/sessions/{session}/events device",
      "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/send device",
      "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/interrupt device",
      "POST /v1/node/plugins/dev/{plugin}/sessions/{session}/stop device",
      "GET /v1/node/secrets device",
      "POST /v1/node/secrets device",
      "DELETE /v1/node/secrets/{name} device",
      "GET /v1/projects/{id}/connectors device",
      "POST /v1/projects/{id}/connectors/{connector}/grant device",
      "DELETE /v1/projects/{id}/connectors/{connector}/grant device",
      "GET /v1/projects/{id}/plugins/doctor device",
      "POST /v1/projects/{id}/sources/{source}/policies device",
      "GET /v1/projects/{id}/secrets device",
      "POST /v1/projects/{id}/secrets device",
      "DELETE /v1/projects/{id}/secrets/{name} device",
      "GET /v1/projects/{id}/me device",
      "GET /v1/projects/{id}/runs device",
      "GET /v1/projects/{id}/runs/{run} device",
      "GET /v1/projects/{id}/runs/{run}/diff device",
      "GET /v1/projects/{id}/runs/{run}/feed device",
      "GET /v1/projects/{id}/runs/{run}/feed/events device",
      "GET /v1/projects/{id}/runs/{run}/ask device",
      "POST /v1/projects/{id}/runs/{run}/ask device",
      "POST /v1/projects/{id}/runs/{run}/comments device",
      "DELETE /v1/projects/{id}/runs/{run}/comments device",
      "POST /v1/projects/{id}/runs/{run}/decisions/check device",
      "POST /v1/projects/{id}/runs/{run}/decisions device",
      "POST /v1/projects/{id}/runs/{run}/answers/check device",
      "POST /v1/projects/{id}/runs/{run}/answers device",
      "POST /v1/projects/{id}/runs/{run}/ack/check device",
      "POST /v1/projects/{id}/runs/{run}/ack device",
      "POST /v1/projects/{id}/runs/{run}/cancel/check device",
      "POST /v1/projects/{id}/runs/{run}/cancel/decide device",
      "POST /v1/projects/{id}/runs/{run}/stop device",
      "GET /v1/projects/{id}/runs/{run}/task/draft device",
      "POST /v1/projects/{id}/runs/{run}/task device",
      "GET /v1/projects/{id}/runs/{run}/agent device",
      "GET /v1/projects/{id}/runs/{run}/agent/events device",
      "POST /v1/projects/{id}/runs/{run}/agent/stop device",
      "POST /v1/projects/{id}/runs/{run}/agent/restart device",
      "POST /v1/projects/{id}/runs/{run}/agent/interrupt device",
      "POST /v1/projects/{id}/runs/{run}/agent/send device",
      "POST /v1/projects/{id}/runs/{run}/agent/question device",
      "GET /v1/projects/{id}/repositories device",
      "POST /v1/projects/{id}/repositories device",
      "POST /v1/projects/{id}/repositories/{name} device",
      "DELETE /v1/projects/{id}/repositories/{name} device",
      "GET /v1/projects/{id}/forwards device",
      "POST /v1/projects/{id}/forwards/{forward}/link device",
      "POST /v1/projects/{id}/forwards/{forward}/close device",
      "POST /v1/projects/{id}/forwards/{forward}/share device",
      "POST /v1/projects/{id}/forwards/{forward}/unshare device",
      "GET /v1/projects/{id}/forwards/{forward}/tunnel device",
      "GET /v1/projects/{id}/workspaces device",
      "DELETE /v1/projects/{id}/workspaces/{ws} device",
      "GET /v1/projects/{id}/workspaces/{ws} device",
      "GET /v1/projects/{id}/workspaces/{ws}/tree device",
      "GET /v1/projects/{id}/workspaces/{ws}/view device",
      "GET /v1/projects/{id}/workspaces/{ws}/changes device",
      "GET /v1/projects/{id}/workspaces/{ws}/log device",
      "GET /v1/projects/{id}/workspaces/{ws}/commits/{sha} device",
      "GET /v1/projects/{id}/workers device",
      "POST /v1/projects/{id}/workers device",
      "GET /v1/projects/{id}/workers/{wid} device",
      "GET /v1/projects/{id}/workers/{wid}/events device",
      "POST /v1/projects/{id}/workers/{wid}/send device",
      "POST /v1/projects/{id}/workers/{wid}/interrupt device",
      "POST /v1/projects/{id}/workers/{wid}/model device",
      "POST /v1/projects/{id}/workers/{wid}/stop device",
      "GET /v1/projects/{id}/workers/{wid}/task/draft device",
      "POST /v1/projects/{id}/workers/{wid}/task device",
      "GET /v1/projects/{id}/engines device",
      "GET /v1/projects/{id}/pipelines device",
      "POST /v1/projects/{id}/pipelines device",
      "POST /v1/projects/{id}/pipelines/check device",
      "GET /v1/projects/{id}/pipelines/{name} device",
      "GET /v1/projects/{id}/pipelines/{name}/versions/{n} device",
      "GET /v1/projects/{id}/proposals/{name} device",
      "POST /v1/projects/{id}/proposals/{name}/accept device",
      "POST /v1/projects/{id}/proposals/{name}/discard device",
      "GET /v1/projects/{id}/tasks device",
      "POST /v1/projects/{id}/tasks device",
      "GET /v1/projects/{id}/tasks/{key} device",
      "POST /v1/projects/{id}/tasks/{key}/comments device",
      "POST /v1/projects/{id}/tasks/{key}/publish device",
      "POST /v1/projects/{id}/tasks/{key}/approve device",
      "POST /v1/projects/{id}/tasks/{key}/start device",
      "GET /v1/node/mcp-access device",
      "POST /v1/node/mcp-access device",
      "POST /v1/node/mcp-tokens device",
      "POST /v1/node/mcp-tokens/{token} device",
      "DELETE /v1/node/mcp-tokens/{token} device",
      "POST /v1/node/mcp token",
      "GET /v1/node/mcp token",
      "DELETE /v1/node/mcp token",
    ];
    expect(SCOPE.map((r) => `${r.method} ${r.path} ${r.auth}`)).toEqual(PINNED);
    // Every route is served by the handler, a stream, an MCP endpoint or a tunnel, and nothing else is.
    for (const route of SCOPE) {
      const key = routeKey(route);
      const served = [
        HANDLED.has(key),
        STREAM_ROUTES.has(key),
        isMcpRoute(key),
        TUNNEL_ROUTES.has(key),
        UPGRADE_ROUTES.has(key),
      ];
      expect([key, served.filter(Boolean).length]).toEqual([key, 1]);
    }
    // Each route the handler serves has its own answer, not the one of a path it does not know.
    const { handler, cookie } = await paired([{ id: "a", api: await wordyApi("a", "x") }]);
    for (const route of SCOPE) {
      const key = routeKey(route);
      if (!HANDLED.has(key) || route.auth !== "device") continue;
      const path = route.path
        .replace("{id}", "a")
        .replace("{run}", "r_1")
        .replace("{key}", "T-1")
        .replace("{wid}", "w00000001");
      const answer = await handler.handle(request(route.method, path, { cookie }));
      expect([key, String(answer.body).includes("No such thing.")]).toEqual([key, false]);
    }
    // What no table names is not found: the old paths, and any way to the registry file, devices or tokens. The
    // person's commands about the projects are in the table, and a node with no admin (this one) finds none of them.
    for (const [method, path] of [
      ["GET", "/api/me"],
      ["GET", "/api/sessions"],
      ["POST", "/api/pair"],
      ["GET", at("a", "/sessions")],
      ["GET", at("a", "/runs/r_1/detail")],
      ["POST", at("a", "/logout")],
      ["POST", "/v1/logout"],
      ["POST", "/v1/projects"],
      ["DELETE", "/v1/projects/a"],
      ["GET", "/v1/projects/a"],
      ["PUT", "/v1/projects/a"],
      ["POST", at("a", "/config")],
      ["GET", "/v1/devices"],
      ["POST", "/v1/devices"],
      ["GET", "/v1/tokens"],
      ["POST", "/v1/tokens"],
      ["GET", "/v1/pair"],
      ["POST", "/v1/pairing"],
      ["POST", "/v1/registry"],
    ] as const) {
      const answer = await handler.handle(request(method, path, { cookie }));
      expect([method, path, answer.status === 404 || answer.status === 405]).toEqual([
        method,
        path,
        true,
      ]);
    }
    for (const route of SCOPE) {
      const path: string = route.path;
      // The tokens of MCP clients are made in the window (a paired device is the person): those paths and no others.
      if (MCP_ACCESS_ROUTES.has(routeKey(route))) {
        expect(route.auth).toBe("device");
        continue;
      }
      expect(path).not.toMatch(/device|token|pairing|registry|revoke|logout/);
      // Redeeming a code, and a code made by a paired device for another one (TASK-PSBC): nothing else pairs.
      if (path.includes("pair")) {
        expect(["POST /v1/pair", "POST /v1/pair/code"]).toContain(`${route.method} ${path}`);
      }
      // A path that changes the projects of this machine is one of the person's commands.
      if (route.method !== "GET" && (path === "/v1/projects" || path === "/v1/projects/{id}")) {
        expect(ADMIN_ROUTES.has(routeKey(route))).toBe(true);
      }
    }
    // Another version of the API is named as such; every answer says which one this is.
    const v2 = await handler.handle(request("GET", "/v2/projects", { cookie }));
    expect([v2.status, bodyOf(v2).code]).toEqual([404, "unknown_api_version"]);
    expect(v2.headers["kodel-api"]).toBe("1");
  });

  test("jegn_unregistered_project_is_not_served", async () => {
    const { handler, cookie } = await paired([{ id: "a", api: await wordyApi("a", "x") }], () => [
      { id: "a", path: "/a", state: "active" },
      { id: "gone", path: "/gone", state: "missing", reason: "the folder is gone" },
    ]);
    for (const id of ["nope", "gone"]) {
      for (const rest of ["/me", "/runs", "/tasks", "/runs/r_1"]) {
        const answer = await handler.handle(request("GET", at(id, rest), { cookie }));
        expect([id, rest, answer.status, bodyOf(answer).code]).toEqual([
          id,
          rest,
          404,
          "unknown_project",
        ]);
      }
    }
    // Without a device, an unknown project is not told apart from a known one.
    expect((await handler.handle(request("GET", at("nope", "/runs")))).status).toBe(401);
  });

  test("jegn_events_and_inbox_are_redacted", async () => {
    const { handler, cookie } = await paired([
      {
        id: "a",
        api: await wordyApi("a", A_SECRET),
        redact: ruleA,
        inbox: [{ kind: "gate", run_id: "r_1", title: `fix ${A_SECRET}` }],
      },
    ]);
    const inbox = String((await handler.handle(request("GET", "/v1/inbox", { cookie }))).body);
    expect(inbox).toContain("fix [A]");
    expect(inbox).not.toContain(A_SECRET);
  });

  test("jegn_page_groups_runs_by_project", () => {
    const projects = [
      { id: "web", state: "active" as const },
      { id: "api", state: "idle" as const },
      { id: "old", state: "missing" as const, reason: "the folder is gone" },
    ];
    const runs = new Map([
      ["api", { sessions: [session("r_2", "two")], proposals: 1 }],
      ["web", { sessions: [session("r_1", "one")], proposals: 0 }],
      ["elsewhere", { sessions: [session("r_9", "nine")], proposals: 0 }],
    ]);
    const groups = groupRuns(projects, runs);
    // The registry's order, not the order the runs came in; a project the node no longer lists is out.
    expect(groups.map((g) => g.project)).toEqual(["web", "api", "old"]);
    expect(groups.map((g) => g.sessions?.map((s) => s.id))).toEqual([["r_1"], ["r_2"], undefined]);
    expect(groups[1]?.proposals).toBe(1);
    expect(groups[2]).toMatchObject({ state: "missing", reason: "the folder is gone" });
    // The project remembered is opened while the node serves it; else the first one served.
    expect(pickProject(projects, "api")).toBe("api");
    expect(pickProject(projects, "old")).toBe("web");
    expect(pickProject(projects, undefined)).toBe("web");
    expect(pickProject([], "x")).toBeUndefined();
    expect(inboxLink({ project: "api", kind: "gate", run_id: "r_2" })).toBe("#/run/r_2");
    expect(inboxLink({ project: "api", kind: "task_approval", key: "T-1" })).toBe("#/task/T-1");
  });

  test("jegn_a_node_whose_projects_are_all_broken_opens_none", () => {
    const broken = [
      { id: "shop", state: "error" as const, reason: "settings.yaml: version 2" },
      { id: "old", state: "missing" as const },
    ];
    // pickProject still names one; the page opens none of them (each shows its reason from the left column).
    expect(pickProject(broken, "shop")).toBe("shop");
    expect(projectToOpen(broken, "shop")).toBeUndefined();
    expect(projectToOpen(broken, undefined)).toBeUndefined();
    // One project served beside them: that one opens, whatever was remembered.
    const mixed = [...broken, { id: "web", state: "idle" as const }];
    expect(projectToOpen(mixed, "shop")).toBe("web");
  });

  test("jegn_turn_on_is_announced: the page shows node_serving apart, not as waiting", () => {
    const serving = {
      project: "web",
      kind: "node_serving",
      title: "the node starts and resumes agents here",
    };
    const gate = { project: "api", kind: "gate", run_id: "r_2" };
    // Only what waits for the person is counted (the tab's badge, the page's title); the turn-on is shown apart.
    expect([serving, gate].filter(isWaiting)).toEqual([gate]);
    expect(inboxText(serving)).toBe("Agents start here · the node starts and resumes agents here");
    expect(inboxText(gate)).toBe("Approve · r_2");
  });

  test("jegn_node_refuses_a_taken_port", async () => {
    const taken = listenError(
      Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }),
      "127.0.0.1",
      4317,
    );
    expect(taken).toBeInstanceOf(PortTaken);
    expect(taken.message).toContain("--port");
    expect(taken.message).toContain("4317");
    expect((taken as PortTaken).code).toBe("PORT_TAKEN");
    const other = listenError(new Error("EACCES"), "127.0.0.1", 80);
    expect(other).not.toBeInstanceOf(PortTaken);
    if (loopback !== undefined) return;
    const holder = createNetServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = holder.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      await expect(
        startNodeWeb(
          { out: () => undefined, err: () => undefined, interactive: false },
          {
            source: sourceOf([{ api: await demoApi(Date.now()) }]),
            base: dir,
            host: "127.0.0.1",
            port,
            mcp: false,
            assets: ASSETS,
          },
        ),
      ).rejects.toBeInstanceOf(PortTaken);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });
});

// ── on a socket ─────────────────────────────────────────────────────────────

const silent = { out: () => undefined, err: () => undefined, interactive: false };

async function node(
  projects: FakeProject[],
  mcp: boolean,
  views?: () => NodeProjectView[],
  managerMcp?: NodeWebOptions["managerMcp"],
) {
  const web = await startNodeWeb(silent, {
    source: sourceOf(projects, views),
    base: dir,
    host: "127.0.0.1",
    port: 0,
    mcp,
    ...(managerMcp === undefined ? {} : { managerMcp }),
    pollMs: 30,
    keepAliveMs: 60_000,
    assets: ASSETS,
  });
  const devices = new DeviceStore(join(dir, "web"));
  const credential =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  return { web, cookie: `${COOKIE}=${credential}`, tokens: new TokenStore(join(dir, "web")) };
}

/** A fake manager server of the node: what its token allows, and a slow call when asked. */
const fakeNodeMcp = (slow?: Promise<void>): NonNullable<NodeWebOptions["managerMcp"]> => ({
  catalog: async () => ({ tools: [{ name: "whoami", right: "see" }], connectors: [] }),
  serverFor: async (token: ManagerNodeToken): Promise<McpServer> => {
    const everything = token.snapshot.rights === "all";
    const server = new McpServer({ name: "kodel", version: "test" });
    server.registerTool("whoami", { description: "who" }, async () => ({
      content: [{ type: "text", text: everything ? "everything" : "limited" }],
    }));
    if (everything) {
      server.registerTool("act", { description: "acts" }, async () => ({
        content: [{ type: "text", text: "acted" }],
      }));
    }
    if (slow) {
      server.registerTool("slow", { description: "slow" }, async () => {
        await slow;
        return { content: [{ type: "text", text: "slow done" }] };
      });
    }
    return server;
  },
});

const connect = async (url: string, token: string) => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
};

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  },
};
const post = (url: string, headers: Record<string, string>, body: unknown = INIT) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });

const textOf = (answer: unknown) =>
  ((answer as { content: { text: string }[] }).content[0]?.text ?? "") as string;

/** One reader for each stream: a stream read a second time goes on from where the first read stopped. */
type Reader = { read(): Promise<{ done: boolean; value?: Uint8Array }> };
const readers = new WeakMap<Response, Reader>();

/** Reads a stream until `until` holds, the stream ends or the time is up: the text read in this call. */
async function readUntil(
  res: Response,
  until: (text: string) => boolean,
  ms = 5_000,
): Promise<{ text: string; ended: boolean }> {
  let reader = readers.get(res);
  if (reader === undefined) {
    const opened: Reader | undefined = res.body?.getReader();
    if (!opened) throw new Error("no stream");
    readers.set(res, opened);
    reader = opened;
  }
  const decoder = new TextDecoder();
  let text = "";
  const end = Date.now() + ms;
  while (!until(text) && Date.now() < end) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), Math.max(1, end - Date.now()))),
    ]);
    if (chunk === undefined) break;
    if (chunk.done) return { text, ended: true };
    text += decoder.decode(chunk.value, { stream: true });
  }
  return { text, ended: false };
}

describe("rwsp where a run works, over the node's /v1 API", () => {
  const RUN = "r_0my3abcde_k2p9";
  const PLACE: WorkspacePlace = {
    id: `run:${RUN}`,
    kind: "run",
    machine: { kind: "worktree", host: "kodel-box", user: "kodel", os: "linux 6.8" },
    root: `/home/kodel/.kodel/projects/a/work/${RUN}-${A_SECRET}`,
    repos: [
      {
        name: "shop",
        path: "",
        branch: "kodel/GH-12",
        head: "9c04e7b",
        base: { ref: "main", commit: "3a9f1c2" },
        ahead: 3,
        behind: 0,
        uncommitted: 2,
        changes: { files: 3, added: 48, removed: 6 },
      },
    ],
    task: "GH-12",
    state: "waiting",
    capabilities: { files: "read", git: true, terminal: false },
  };
  const known = (id: string) => {
    const ref = parseWorkspaceId(id);
    if (ref.kind !== "run" || ref.runId !== RUN) {
      throw new KodelError("UNKNOWN_WORKSPACE", `there is no workspace ${id} in this project`);
    }
  };
  const withWorkspace = async (asked: string[]) => ({
    ...(await wordyApi("a", "words")),
    workspaces: {
      place: async (id: string) => {
        asked.push(id);
        known(id);
        return PLACE;
      },
      tree: async (id: string, dir: string) => {
        asked.push(`tree ${id} ${dir}`);
        known(id);
        return {
          path: dir,
          entries: [{ name: `notes-${A_SECRET}.md`, kind: "file" as const, change: "?" as const }],
          truncated: false,
          hidden: 1,
          ignored: 0,
        };
      },
      view: async (id: string, input: { path: string; sha?: string }) => {
        asked.push(`view ${id} ${input.path} ${input.sha ?? ""}`);
        known(id);
        if (input.path === ".env") throw new KodelError("PATH_REFUSED", ".env is not read here");
        if (input.path === "logo.png") return { kind: "binary" as const, bytes: 10 };
        return {
          kind: "text" as const,
          text: `--- a/${input.path}\n+++ b/${input.path}\n@@ -1,1 +1,1 @@\n-old\n+${A_SECRET}\n`,
          truncated: false,
        };
      },
      changes: async (id: string) => {
        known(id);
        return { against: "3a9f1c2", files: [], truncated: false };
      },
      log: async (id: string, page: { skip: number; limit: number }) => {
        asked.push(`log ${id} ${page.skip} ${page.limit}`);
        known(id);
        return { commits: [], more: false };
      },
      show: async (id: string, sha: string) => {
        known(id);
        throw new KodelError("INVALID_ARGUMENTS", `"${sha}" is not a commit`);
      },
    },
  });

  test("rwsp_a_paired_device_reads_where_a_run_works_redacted", async () => {
    const asked: string[] = [];
    const { handler, cookie } = await paired([
      { id: "a", api: await withWorkspace(asked), redact: ruleA },
    ]);
    const answer = await handler.handle(
      request("GET", at("a", `/workspaces/run%3A${RUN}`), { cookie }),
    );
    expect(answer.status).toBe(200);
    const body = bodyOf(answer) as { ok: boolean; workspace: WorkspacePlace };
    expect(asked).toEqual([`run:${RUN}`]);
    expect(body.workspace.repos[0]?.branch).toBe("kodel/GH-12");
    expect(body.workspace.machine.host).toBe("kodel-box");
    // The folder's name went through the project's rules, as every answer does.
    expect(body.workspace.root).toContain("[A]");
    expect(String(answer.body)).not.toContain(A_SECRET);
  });

  test("tws_a_paired_device_reads_adds_and_takes_out_repositories_and_the_node_audits_it", async () => {
    let repos = [{ name: "shop", default_branch: "main", primary: true }] as {
      name: string;
      clone_url?: string;
      default_branch: string;
      primary: boolean;
    }[];
    const api = {
      ...(await wordyApi("a", "words")),
      repositories: {
        list: async () => repos,
        add: async (r: { name: string; clone_url: string; default_branch: string }) => {
          if (repos.some((x) => x.name === r.name)) {
            throw new KodelError(
              "INVALID_ARGUMENTS",
              `the project has a repository "${r.name}" already`,
            );
          }
          repos = [...repos, { ...r, primary: false }];
          return repos;
        },
        update: async (name: string, change: { lazy?: boolean; add?: "ask" | "agent" }) => {
          repos = repos.map((r) => (r.name === name ? { ...r, ...change } : r));
          return repos;
        },
        remove: async (name: string) => {
          repos = repos.filter((r) => r.name !== name);
          return repos;
        },
      },
    };
    const { handler, cookie, audit } = await paired([{ id: "a", api, redact: ruleA }]);
    const body = {
      name: "lib",
      clone_url: `https://example.com/${A_SECRET}/lib.git`,
      default_branch: "main",
    };
    const added = await handler.handle(request("POST", at("a", "/repositories"), { cookie, body }));
    expect(added.status).toBe(200);
    expect(String(added.body)).not.toContain(A_SECRET);
    const again = await handler.handle(request("POST", at("a", "/repositories"), { cookie, body }));
    expect(again.status).toBe(400);
    expect(String(again.body)).toContain("already");
    const unknownKey = await handler.handle(
      request("POST", at("a", "/repositories"), {
        cookie,
        body: { name: "x", clone_url: "u", default_branch: "main", primary: true },
      }),
    );
    expect(unknownKey.status).toBe(400);
    const listed = await handler.handle(request("GET", at("a", "/repositories"), { cookie }));
    expect((bodyOf(listed).repositories as { name: string }[]).map((r) => r.name)).toEqual([
      "shop",
      "lib",
    ]);
    const changed = await handler.handle(
      request("POST", at("a", "/repositories/lib"), {
        cookie,
        body: { lazy: true, add: "agent" },
      }),
    );
    expect(changed.status).toBe(200);
    expect(
      (bodyOf(changed).repositories as { name: string; lazy?: boolean; add?: string }[]).find(
        (r) => r.name === "lib",
      ),
    ).toMatchObject({ lazy: true, add: "agent" });
    const badChange = await handler.handle(
      request("POST", at("a", "/repositories/lib"), { cookie, body: { add: "anyone" } }),
    );
    expect(badChange.status).toBe(400);
    const removed = await handler.handle(
      request("DELETE", at("a", "/repositories/lib"), { cookie }),
    );
    expect(removed.status).toBe(200);
    const lines = audit.map((a) => a.line).join("\n");
    expect(lines).toContain("changed the repository lib (lazy true, add agent)");
    expect(lines).toContain("added the repository lib");
    expect(lines).not.toContain(A_SECRET);
    expect(lines).toContain("took the repository lib out of the project");
    expect((await handler.handle(request("GET", at("a", "/repositories"), {}))).status).toBe(401);
  });

  test("tws_a_paired_device_lists_and_removes_workspaces_and_the_node_audits_it", async () => {
    const ID = "3f2a9c1e-5b7d-4e2a-9c1e-5b7d4e2a9c1e";
    const removed: string[] = [];
    const api = {
      ...(await wordyApi("a", "words")),
      workspaces: {
        ...(await withWorkspace([])).workspaces,
        list: async () => [
          {
            id: ID,
            status: "ready" as const,
            path: `/x/${A_SECRET}/wt`,
            owner: "run:r_0my3k2abc_7f1q",
            created_at: "2026-12-08T10:00:00.000Z",
            last_activity_at: "2026-12-08T10:00:00.000Z",
            in_use_by: ["run:r_0my3k2abc_7f1q"],
          },
        ],
        remove: async (id: string, options: { force?: boolean; deleteBranch?: boolean }) => {
          if (options.force !== true) {
            return { ok: false as const, code: "in_use" as const, message: `${id} is in use` };
          }
          removed.push(`${id} ${options.deleteBranch === true ? "branch" : "keep"}`);
          return { ok: true as const };
        },
      },
    };
    const { handler, cookie, audit } = await paired([{ id: "a", api, redact: ruleA }]);
    const listed = await handler.handle(request("GET", at("a", "/workspaces"), { cookie }));
    expect(listed.status).toBe(200);
    expect(String(listed.body)).not.toContain(A_SECRET);
    expect((bodyOf(listed).workspaces as { id: string }[])[0]?.id).toBe(ID);
    const busy = await handler.handle(
      request("DELETE", at("a", `/workspaces/ws%3A${ID}`), { cookie }),
    );
    expect(busy.status).toBe(409);
    expect(bodyOf(busy).code).toBe("in_use");
    const bad = await handler.handle(
      request("DELETE", at("a", "/workspaces/run%3Ar_0my3k2abc_7f1q"), { cookie }),
    );
    expect(bad.status).toBe(400);
    const done = await handler.handle(
      request("DELETE", at("a", `/workspaces/ws%3A${ID}?force=1&delete_branch=1`), { cookie }),
    );
    expect(done.status).toBe(200);
    expect(removed).toEqual([`${ID} branch`]);
    const lines = audit.map((a) => a.line).join("\n");
    expect(lines).toContain(`tried to remove workspace ${ID}: refused (in_use)`);
    expect(lines).toContain(`removed workspace ${ID} (force) with its branch`);
    // Without a cookie nothing is listed.
    const anonymous = await handler.handle(request("GET", at("a", "/workspaces"), {}));
    expect(anonymous.status).toBe(401);
  });

  test("rwsp_an_unknown_or_malformed_workspace_is_refused_by_its_code", async () => {
    const { handler, cookie } = await paired([
      { id: "a", api: await withWorkspace([]), redact: ruleA },
    ]);
    const unknown = await handler.handle(
      request("GET", at("a", "/workspaces/run%3Ar_0gone0000_0000"), { cookie }),
    );
    expect(unknown.status).toBe(404);
    expect(bodyOf(unknown).code).toBe("unknown_workspace");
    const malformed = await handler.handle(
      request("GET", at("a", "/workspaces/..%2Fetc"), { cookie }),
    );
    expect(malformed.status).toBe(400);
    expect(bodyOf(malformed).code).toBe("bad_request");
  });

  test("rwsp_a_device_reads_a_folder_a_file_and_the_log_through_the_projects_rules", async () => {
    const asked: string[] = [];
    const { handler, cookie } = await paired([
      { id: "a", api: await withWorkspace(asked), redact: ruleA },
    ]);
    const get = (rest: string) =>
      handler.handle(request("GET", at("a", `/workspaces/run%3A${RUN}${rest}`), { cookie }));
    const tree = await get("/tree?path=docs");
    expect(tree.status).toBe(200);
    expect(String(tree.body)).toContain("[A]");
    expect(String(tree.body)).not.toContain(A_SECRET);
    const view = await get("/view?path=a.ts&sha=9c04e7b");
    expect(view.status).toBe(200);
    const diff = (bodyOf(view) as { diff: { kind: string; rows: { segs: { text: string }[] }[] } })
      .diff;
    expect(diff.kind).toBe("rows");
    expect(diff.rows.map((row) => row.segs.map((g) => g.text).join("")).join("\n")).toContain(
      "[A]",
    );
    expect(String(view.body)).not.toContain(A_SECRET);
    const binary = bodyOf(await get("/view?path=logo.png")) as { diff: { kind: string } };
    expect(binary.diff.kind).toBe("error");
    expect((await get("/view")).status).toBe(400);
    const refused = await get("/view?path=.env");
    expect(refused.status).toBe(403);
    expect(bodyOf(refused).code).toBe("path_refused");
    expect((await get("/log?skip=30&limit=30")).status).toBe(200);
    expect((await get("/log?skip=-1")).status).toBe(400);
    expect((await get("/changes")).status).toBe(200);
    const commit = await get("/commits/HEAD~1");
    expect(commit.status).toBe(400);
    expect(asked).toEqual([
      `tree run:${RUN} docs`,
      `view run:${RUN} a.ts 9c04e7b`,
      `view run:${RUN} logo.png `,
      `view run:${RUN} .env `,
      `log run:${RUN} 30 30`,
    ]);
  });

  test("rwsp_no_device_no_place_and_a_node_without_working_copies_says_so", async () => {
    const { handler, cookie } = await paired([
      { id: "a", api: await withWorkspace([]), redact: ruleA },
      { id: "b", api: await wordyApi("b", "words"), redact: ruleB },
    ]);
    const stranger = await handler.handle(request("GET", at("a", `/workspaces/run%3A${RUN}`)));
    expect(stranger.status).toBe(401);
    const none = await handler.handle(
      request("GET", at("b", `/workspaces/run%3A${RUN}`), { cookie }),
    );
    expect(none.status).toBe(404);
  });
});

describe("jegn the node's web server on a socket", () => {
  portTest(
    "mcpa_mcp_access_is_one_endpoint_the_person_switches",
    async () => {
      const n = await node(
        [{ id: "a", api: await wordyApi("a", "x") }],
        false,
        undefined,
        fakeNodeMcp(),
      );
      try {
        const full = (await n.tokens.add({ name: "laptop", rights: "all", projects: "all" })).token;
        const reader = (await n.tokens.add({ name: "phone", rights: ["see"], projects: "all" }))
          .token;
        const base = n.web.url;
        const endpoint = `${base}/v1/node/mcp`;
        // Off (no --mcp, never switched): not found, a token or not.
        expect((await post(endpoint, { authorization: `Bearer ${full}` })).status).toBe(404);
        // The person switches it on from the window.
        const on = await fetch(`${base}/v1/node/mcp-access`, {
          method: "POST",
          headers: { cookie: n.cookie, "content-type": "application/json", origin: base },
          body: JSON.stringify({ enabled: true }),
        });
        expect(on.status).toBe(200);
        expect(
          ((await on.json()) as { access: { enabled: boolean; url: string } }).access,
        ).toMatchObject({
          enabled: true,
          url: endpoint,
        });
        // A token is needed, and a page of another site is refused.
        expect((await post(endpoint, {})).status).toBe(401);
        expect(
          (
            await post(endpoint, {
              authorization: `Bearer ${full}`,
              origin: "https://evil.example",
            })
          ).status,
        ).toBe(403);
        const a = await connect(endpoint, full);
        expect((await a.listTools()).tools.map((t) => t.name).sort()).toEqual(["act", "whoami"]);
        expect(textOf(await a.callTool({ name: "whoami", arguments: {} }))).toBe("everything");
        await a.close();
        const ro = await connect(endpoint, reader);
        expect((await ro.listTools()).tools.map((t) => t.name)).toEqual(["whoami"]);
        await ro.close();
        // The addresses of a project are gone.
        for (const path of ["/v1/projects/a/mcp", "/mcp"]) {
          expect((await post(`${base}${path}`, { authorization: `Bearer ${full}` })).status).toBe(
            404,
          );
        }
        // A token opens nothing of a person's: neither the pages nor its own tokens.
        for (const path of ["/v1/projects", "/v1/node/mcp-access"]) {
          expect(
            (await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${full}` } }))
              .status,
          ).toBe(401);
        }
        // Off again: the endpoint is gone at the next call.
        await fetch(`${base}/v1/node/mcp-access`, {
          method: "POST",
          headers: { cookie: n.cookie, "content-type": "application/json", origin: base },
          body: JSON.stringify({ enabled: false }),
        });
        expect((await post(endpoint, { authorization: `Bearer ${full}` })).status).toBe(404);
      } finally {
        await n.web.close(100);
      }
    },
    30_000,
  );

  portTest("mcpa_the_window_makes_changes_and_revokes_tokens", async () => {
    const n = await node(
      [{ id: "a", api: await wordyApi("a", "x") }],
      true,
      undefined,
      fakeNodeMcp(),
    );
    try {
      const base = n.web.url;
      const call = (method: string, path: string, body?: unknown) =>
        fetch(`${base}${path}`, {
          method,
          headers: { cookie: n.cookie, "content-type": "application/json", origin: base },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const made = await call("POST", "/v1/node/mcp-tokens", {
        name: "MacBook",
        rights: "all",
        projects: "all",
      });
      expect(made.status).toBe(200);
      const { token, info } = (await made.json()) as { token: string; info: { id: string } };
      expect(token.startsWith("kodel_")).toBe(true);
      // The secret is shown once: the list has the token, never its secret.
      const view = await (await call("GET", "/v1/node/mcp-access")).text();
      expect(view).toContain(info.id);
      expect(view).not.toContain(token);
      expect(view).toContain("See runs and tasks");
      // A group that does not exist is refused, and nothing changes.
      expect(
        (await call("POST", `/v1/node/mcp-tokens/${info.id}`, { rights: ["root"] })).status,
      ).toBe(400);
      const changed = await call("POST", `/v1/node/mcp-tokens/${info.id}`, {
        rights: ["tasks"],
        projects: ["a"],
      });
      expect(((await changed.json()) as { info: unknown }).info).toMatchObject({
        rights: ["tasks"],
        projects: ["a"],
      });
      expect((await call("DELETE", `/v1/node/mcp-tokens/${info.id}`)).status).toBe(200);
      expect((await call("DELETE", `/v1/node/mcp-tokens/${info.id}`)).status).toBe(404);
      expect((await post(`${base}/v1/node/mcp`, { authorization: `Bearer ${token}` })).status).toBe(
        401,
      );
    } finally {
      await n.web.close(100);
    }
  });

  portTest("jegn_unregistered_project_is_not_served (retire)", async () => {
    let closed = 0;
    let ended: (() => void) | undefined;
    const api: WebApi = {
      ...(await wordyApi("a", "x")),
      agentEvents: async () =>
        ({
          agent: { id: "s-1", name: "kw-r_1", mode: "sdk", state: "running", capabilities: {} },
          onEvent: () => undefined,
          onEnd: (l: () => void) => {
            ended = l;
          },
          close: () => {
            closed++;
            ended?.();
          },
        }) as unknown as AgentStream,
    };
    const n = await node([{ id: "a", api }], false);
    try {
      const stream = await fetch(`${n.web.url}${at("a", "/runs/r_1/agent/events")}`, {
        headers: { cookie: n.cookie },
      });
      expect((await readUntil(stream, (t) => t.includes("event: agent"))).text).toContain(
        "event: agent",
      );
      await n.web.retireProject("a", 200);
      // The project's stream ends.
      expect((await readUntil(stream, () => false, 3_000)).ended).toBe(true);
      expect(closed).toBe(1);
    } finally {
      await n.web.close(100);
    }
  });

  portTest("jegn_events_and_inbox_are_redacted (the stream)", async () => {
    const n = await node(
      [{ id: "a", api: await wordyApi("a", A_SECRET), redact: ruleA }],
      false,
      () => [
        { id: "a", path: "/a", state: "active" },
        { id: "c", path: "/c", state: "error", reason: `config: ${KEY}` },
      ],
    );
    try {
      const res = await fetch(`${n.web.url}/v1/events`, { headers: { cookie: n.cookie } });
      expect(res.status).toBe(200);
      const first = await readUntil(
        res,
        (t) => t.includes("event: runs") && t.includes("event: node"),
      );
      expect(first.text).toContain('"project":"a"');
      expect(first.text).toContain("run [A]");
      n.web.projectChanged("a");
      const more = await readUntil(res, (t) => t.includes("event: node"));
      for (const text of [first.text, more.text]) {
        expect(text).not.toContain(A_SECRET);
        expect(text).not.toContain(KEY);
      }
      expect(more.text).toContain("event: node");
    } finally {
      await n.web.close(100);
    }
  });

  portTest("jegn_stop_and_build_change_drain_the_same_way", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api: WebApi = {
      ...(await wordyApi("a", "x")),
      // One call that is answered a little later, and one that never is.
      detail: (runId) =>
        runId === "r_slow"
          ? new Promise((r) => setTimeout(() => r({ kind: "running" } as GateDetail), 150))
          : new Promise(() => undefined),
    };
    const n = await node([{ id: "a", api }], true, undefined, fakeNodeMcp(slow));
    const full = (await n.tokens.add({ name: "laptop", rights: "all", projects: "all" })).token;
    // An MCP call in flight is answered before the stop ends its session.
    const client = await connect(`${n.web.url}/v1/node/mcp`, full);
    const call = client.callTool({ name: "slow", arguments: {} });

    // A stop: the same, for the page's calls and its streams.
    const events = await fetch(`${n.web.url}/v1/events`, { headers: { cookie: n.cookie } });
    await readUntil(events, (t) => t.includes("event: node"));
    const answered = fetch(`${n.web.url}${at("a", "/runs/r_slow")}`, {
      headers: { cookie: n.cookie },
    });
    const hung = fetch(`${n.web.url}${at("a", "/runs/r_hang")}`, { headers: { cookie: n.cookie } });
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    setTimeout(release, 100);
    await n.web.close(400);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(textOf(await call)).toBe("slow done");
    expect((await answered).status).toBe(200);
    const cut = await hung;
    expect(cut.status).toBe(503);
    expect(((await cut.json()) as { code: string }).code).toBe("stopping");
    expect((await readUntil(events, () => false, 2_000)).ended).toBe(true);
  });

  describe("kodel daemon run --mcp", () => {
    let child: ChildProcess | undefined;
    afterEach(() => {
      child?.kill("SIGKILL");
      child = undefined;
    });

    daemonTest(
      "jegn_mcp_http_never_shows_a_dialog",
      async () => {
        // A project that turns the dialog on, with a run at a gate.
        const root = join(dir, "project");
        await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: root, stdio: "ignore" });
        git("init", "-q");
        git("config", "user.email", "t@example.com");
        git("config", "user.name", "T");
        await writeFile(
          join(root, ".kodel", "pipelines", "one.yaml"),
          [
            "name: one",
            "nodes:",
            "  - { slug: write, kind: agent, prompt: write }",
            "  - { slug: approve, kind: human, prompt: fine? }",
            "edges:",
            "  - { from: write, to: approve }",
            "  - { from: approve, to: write, when: rejected }",
            "",
          ].join("\n"),
        );
        await writeFile(
          join(root, ".kodel", "config.yaml"),
          "version: 1\nworktree:\n  mode: off\ndecisions:\n  dialog: true\n",
        );
        await writeFile(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
        git("add", "-A");
        git("commit", "-q", "-m", "initial");
        const state = join(dir, "state");
        const full = (
          await new TokenStore(join(state, "web")).add({
            name: "laptop",
            rights: "all",
            projects: "all",
          })
        ).token;
        expect(
          await runCli(["--root", root, "project", "add"], {
            cwd: root,
            out: () => undefined,
            err: () => undefined,
            interactive: true,
            environment: { KODEL_STATE_DIR: state },
            select: async () => [],
            confirm: async () => true,
          }),
        ).toBe(0);
        // A registered project keeps its runs in its folder under the state base.
        const h = new LocalPipelineHost({
          root,
          storeRoot: join(state, "projects", "project"),
          heartbeatMs: 0,
          environment: { KODEL_STATE_DIR: state },
        });
        const run = (await h.start({ pipeline: "one", task: "t", restart: false })).run as LocalRun;
        await run.completeStep("write", 1);
        await run.waitForRest(5_000);
        const main = join(import.meta.dir, "..", "src", "main.ts");
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !k.startsWith("KODEL_")),
        );
        child = spawn(
          "bun",
          [main, "daemon", "run", "--mcp", "--port", "0", "--host", "127.0.0.1"],
          {
            env: { ...env, KODEL_STATE_DIR: state },
            stdio: "pipe",
          },
        );
        let out = "";
        child.stdout?.on("data", (d: Buffer) => {
          out += d.toString();
        });
        child.stderr?.on("data", (d: Buffer) => {
          out += d.toString();
        });
        const base = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`no address: ${out}`)), 20_000);
          const look = setInterval(() => {
            const m = /MCP \(the node's manager\): (\S+)\/v1\/node\/mcp/.exec(out);
            if (m?.[1]) {
              clearTimeout(timer);
              clearInterval(look);
              resolve(m[1]);
            }
          }, 50);
        });
        // A client that could show a form: it is never asked to.
        const asked: unknown[] = [];
        const client = new Client(
          { name: "test", version: "1" },
          { capabilities: { elicitation: {} } },
        );
        client.setRequestHandler(ElicitRequestSchema, async (request) => {
          asked.push(request);
          return { action: "decline" };
        });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${base}/v1/node/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${full}` } },
          }),
        );
        const tools = (await client.listTools()).tools.map((t) => t.name);
        expect(tools).toContain("manager_inbox");
        const inbox = await client.callTool({
          name: "manager_inbox",
          arguments: { project: "project" },
        });
        expect(JSON.stringify(inbox.content)).toContain(run.runId);
        await client.close();
        expect(asked).toEqual([]);
      },
      60_000,
    );
  });
});
