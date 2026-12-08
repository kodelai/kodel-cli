import { describe, expect, test } from "bun:test";
import type { Fetch } from "../src/client";
import { CONTRACT_CALLS, checkContract } from "../src/contract-check";

/** The answers of a host that speaks the contract: one project with a task, a run and nothing else. */
function answers(): Record<string, unknown> {
  return {
    "/v1/node": {
      ok: true,
      node: { pid: 1, started: 1, build: "0.1.0+dev", url: "http://h", mcp: false, ask: false },
    },
    "/v1/projects": {
      ok: true,
      projects: [
        {
          id: "app",
          uuid: "u",
          state: "active",
          repositories: [{ name: "app", default_branch: "main", primary: true }],
          autostart: { on: false, setting: true, paused: { by: "device d", at: 1 } },
          extra: "a host may say more",
        },
      ],
    },
    "/v1/inbox": { ok: true, entries: [{ project: "app", kind: "gate", run_id: "r1" }] },
    "/v1/managers": { ok: true, managers: [] },
    "/v1/projects/app/me": {
      ok: true,
      device: { id: "d", name: "laptop" },
      project: "app",
      source: "project",
      canDecide: true,
      canComment: true,
      canAsk: true,
      canCommentTask: true,
      canCreateTask: true,
      canCancel: true,
      canStartTask: true,
      canStopAgent: true,
      canChat: true,
    },
    "/v1/projects/app/tasks": {
      ok: true,
      tasks: {
        status: "ready",
        rows: [{ key: "APP-1", title: "Say hello", state: "todo", status: "Todo", runCount: 0 }],
        more: false,
        problems: 0,
        todo: [],
        todoCut: false,
      },
    },
    "/v1/projects/app/runs": {
      ok: true,
      proposals: 0,
      sessions: [
        { id: "r1", title: "t", pipeline: "feature", status: "running", step: "plan", since: 1 },
      ],
    },
    "/v1/projects/app/workers": {
      ok: true,
      workers: [
        {
          id: "kx-1",
          name: "kx-1",
          mode: "sdk",
          state: "running",
          capabilities: { setModel: true },
          wid: "w1",
          title: "t",
          branch: "kodel/w1",
          shared: false,
          started_at: 1,
          last_at: 1,
        },
      ],
    },
    "/v1/projects/app/runs/r1/feed": {
      ok: true,
      run: {
        runId: "r1",
        pipelineName: "feature",
        status: "running",
        steps: [{ slug: "plan", name: "Plan", status: "running", attempt: 1, holder: null }],
      },
      start: null,
      events: [
        {
          seq: 1,
          ts: "2026-12-08T00:00:00Z",
          type: "run_started",
          task_id: null,
          run_id: "r1",
          node_slug: null,
          payload: {},
        },
      ],
      turns: [],
      cursor: "c1",
    },
  };
}

/** A host over `fetch`: `answers` by path, the stream, the refusal of another version; `headerless` paths lack it. */
function host(body = answers(), headerless: string[] = []) {
  const seen: { path: string; auth: string | null }[] = [];
  const fetch: Fetch = async (input, init) => {
    const path = new URL(input).pathname;
    seen.push({ path, auth: new Headers(init?.headers).get("authorization") });
    const version: Record<string, string> = headerless.includes(path) ? {} : { "kodel-api": "1" };
    if (path === "/v1/events") {
      return new Response(new ReadableStream({ start() {} }), {
        headers: { ...version, "content-type": "text/event-stream" },
      });
    }
    if (path.startsWith("/v2/")) {
      return Response.json(
        { ok: false, code: "unknown_api_version", message: "v1 only" },
        { status: 404, headers: version },
      );
    }
    const answer = body[path];
    if (answer === undefined) {
      return Response.json({ ok: false, code: "not_found" }, { status: 404, headers: version });
    }
    return Response.json(answer, { headers: version });
  };
  return { fetch, seen };
}

const target = (fetch: Fetch) => ({
  baseUrl: "http://host/",
  token: "cred",
  fetch,
  project: "app",
  run: "r1",
});

describe("the contract of /v1 as a check", () => {
  test("a host that speaks it has no problem, and every call is made with the credential", async () => {
    const { fetch, seen } = host();
    expect(await checkContract(target(fetch))).toEqual([]);
    expect(new Set(seen.map((s) => s.auth))).toEqual(new Set(["Bearer cred"]));
    expect(seen.map((s) => s.path)).toContain("/v1/events");
    expect(CONTRACT_CALLS.length).toBe(11);
  });

  test("a field of the wrong type, a value outside an enum and a missing field are named by their path", async () => {
    const body = answers();
    (body["/v1/node"] as { node: Record<string, unknown> }).node.build = 7;
    (body["/v1/projects"] as { projects: Record<string, unknown>[] }).projects[0]!.state =
      "sleeping";
    delete (body["/v1/projects/app/me"] as Record<string, unknown>).canChat;
    const problems = await checkContract(target(host(body).fetch));
    expect(problems.map((p) => `${p.call} ${p.problem.split(":")[0]}`)).toEqual([
      "GET /v1/node node.build",
      "GET /v1/projects projects.0.state",
      "GET /v1/projects/{id}/me canChat",
    ]);
  });

  test("an answer without the version of the API, and a refusal that is not ok, are problems", async () => {
    const body = answers();
    body["/v1/inbox"] = { ok: false, code: "nope", message: "no" };
    const problems = await checkContract(target(host(body, ["/v1/managers"]).fetch));
    expect(problems).toEqual([
      { call: "GET /v1/inbox", problem: 'answered 200: {"ok":false,"code":"nope","message":"no"}' },
      { call: "GET /v1/managers", problem: "kodel-api is missing, not 1" },
    ]);
  });

  test("a host that serves another version of the API as if it were this one fails the refusal", async () => {
    const { fetch } = host();
    const lenient: Fetch = (input, init) => fetch(input.replace("/v2/", "/v1/"), init);
    const problems = await checkContract(target(lenient));
    expect(problems).toEqual([
      { call: "GET /v2/projects", problem: "answered 200 undefined, not 404 unknown_api_version" },
    ]);
  });

  test("without a run the feed is not read", async () => {
    const { fetch, seen } = host();
    expect(await checkContract({ ...target(fetch), run: undefined })).toEqual([]);
    expect(seen.some((s) => s.path.endsWith("/feed"))).toBe(false);
  });
});
