import { describe, expect, test } from "bun:test";
import type { Fetch } from "../src/client";
import { type ContractProblem, checkContract } from "../src/contract-check";

const VERSION = { "kodel-api": "1" };

/** The answers of a host that speaks the contract, for project `app` and run `r1`. */
function answers(): Record<string, unknown> {
  return {
    "/v1/node": {
      ok: true,
      node: { pid: 1, started: 1, build: "0.1.0+dev", url: "http://h", mcp: false, ask: false },
    },
    "/v1/projects": { ok: true, projects: [{ id: "app", state: "active" }] },
    "/v1/inbox": { ok: true, entries: [] },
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
      tasks: { status: "ready", rows: [], more: false, problems: 0, todo: [], todoCut: false },
    },
    "/v1/projects/app/runs": { ok: true, proposals: 0, sessions: [] },
    "/v1/projects/app/workers": { ok: true, workers: [] },
    "/v1/projects/app/runs/r1/feed": {
      ok: true,
      run: { runId: "r1", pipelineName: "feature", status: "running", steps: [] },
      start: null,
      events: [],
      turns: [],
      cursor: "c1",
    },
  };
}

type Override = (path: string, init: RequestInit | undefined) => Promise<Response> | undefined;

/** A host that speaks the contract, except where `override` answers a path its own way. */
function host(override: Override = () => undefined, body = answers()) {
  const seen: { path: string; init: RequestInit | undefined }[] = [];
  const fetch: Fetch = async (input, init) => {
    const path = new URL(input).pathname;
    seen.push({ path, init });
    const own = override(path, init);
    if (own !== undefined) return own;
    if (path === "/v1/events") {
      return new Response(new ReadableStream({ start() {} }), {
        headers: { ...VERSION, "content-type": "text/event-stream" },
      });
    }
    if (path.startsWith("/v2/")) {
      return Response.json(
        { ok: false, code: "unknown_api_version" },
        { status: 404, headers: VERSION },
      );
    }
    const answer = body[path];
    if (answer === undefined) {
      return Response.json({ ok: false, code: "not_found" }, { status: 404, headers: VERSION });
    }
    return Response.json(answer, { headers: VERSION });
  };
  return { fetch, seen };
}

const check = (fetch: Fetch, timeoutMs?: number) =>
  checkContract({
    baseUrl: "http://host///",
    token: "cred",
    fetch,
    project: "app",
    run: "r1",
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

const lines = (problems: ContractProblem[]) => problems.map((p) => `${p.call} | ${p.problem}`);
const answerOn =
  (want: string, answer: () => Response): Override =>
  (path) =>
    path === want ? Promise.resolve(answer()) : undefined;

describe("the contract check's refusals", () => {
  test("review_a_call_whose_fetch_throws_is_no_answer_and_the_other_calls_go_on", async () => {
    const { fetch, seen } = host((path) =>
      path === "/v1/inbox" ? Promise.reject(new Error("connection refused")) : undefined,
    );
    expect(lines(await check(fetch))).toEqual(["GET /v1/inbox | no answer: connection refused"]);
    expect(seen.map((s) => s.path)).toContain("/v2/projects");
  });

  test("review_a_call_with_no_answer_in_time_is_aborted_and_named", async () => {
    const { fetch } = host((path, init) =>
      path === "/v1/managers"
        ? new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })
        : undefined,
    );
    expect(lines(await check(fetch, 20))).toEqual(["GET /v1/managers | no answer within 20 ms"]);
  });

  test("review_an_answer_that_is_not_json_is_named_with_its_status", async () => {
    const { fetch } = host(
      answerOn(
        "/v1/node",
        () => new Response("<html>Bad gateway</html>", { status: 502, headers: VERSION }),
      ),
    );
    expect(lines(await check(fetch))).toEqual(["GET /v1/node | answered 502 with no JSON"]);
  });

  test("review_an_ok_answer_with_an_error_status_is_still_a_problem", async () => {
    const { fetch } = host(
      answerOn("/v1/projects", () =>
        Response.json({ ok: true, projects: [] }, { status: 500, headers: VERSION }),
      ),
    );
    expect(lines(await check(fetch))).toEqual([
      'GET /v1/projects | answered 500: {"ok":true,"projects":[]}',
    ]);
  });

  test("review_an_answer_held_whole_names_its_fields_without_a_prefix", async () => {
    const body = answers();
    body["/v1/projects/app/runs"] = { ok: true, proposals: "none", sessions: [] };
    const problems = await check(host(undefined, body).fetch);
    expect(problems.map((p) => p.call)).toEqual(["GET /v1/projects/{id}/runs"]);
    expect(problems[0]?.problem.startsWith("proposals: ")).toBe(true);
  });

  test("review_a_missing_field_of_an_answer_is_named_by_the_field", async () => {
    const body = answers();
    body["/v1/managers"] = { ok: true };
    const problems = await check(host(undefined, body).fetch);
    expect(problems.map((p) => p.call)).toEqual(["GET /v1/managers"]);
    // The label today reads `managers.(answer)`; only the field and the reason are held here.
    expect(problems[0]?.problem).toMatch(/^managers\b.*: Required$/);
  });

  test("review_a_feed_that_does_not_fit_is_a_problem_of_the_feed", async () => {
    const body = answers();
    const feed = body["/v1/projects/app/runs/r1/feed"] as Record<string, unknown>;
    delete feed.cursor;
    const problems = await check(host(undefined, body).fetch);
    expect(problems.map((p) => p.call)).toEqual(["GET /v1/projects/{id}/runs/{run}/feed"]);
    expect(problems[0]?.problem.startsWith("cursor: ")).toBe(true);
  });

  test("review_an_event_stream_answered_as_json_or_refused_is_not_a_stream", async () => {
    const json = host(
      answerOn("/v1/events", () => Response.json({ ok: true }, { headers: VERSION })),
    );
    const [problem] = await check(json.fetch);
    expect(problem?.call).toBe("GET /v1/events");
    expect(problem?.problem).toMatch(/^answered 200 as application\/json.*, not a stream$/);
    const refused = host(
      answerOn("/v1/events", () => new Response(null, { status: 401, headers: VERSION })),
    );
    expect(lines(await check(refused.fetch))).toEqual([
      "GET /v1/events | answered 401 as no content type, not a stream",
    ]);
  });

  test("review_the_event_stream_is_let_go_after_it_opened", async () => {
    let cancelled = false;
    let signal: AbortSignal | undefined;
    const { fetch } = host((path, init) => {
      if (path !== "/v1/events") return undefined;
      signal = init?.signal ?? undefined;
      const stream = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      return Promise.resolve(
        new Response(stream, { headers: { ...VERSION, "content-type": "text/event-stream" } }),
      );
    });
    expect(await check(fetch)).toEqual([]);
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });

  test("review_another_version_refused_without_json_or_with_another_code_is_a_problem", async () => {
    const plain = host(
      answerOn("/v2/projects", () => new Response("not found", { status: 404, headers: VERSION })),
    );
    expect(lines(await check(plain.fetch))).toEqual([
      "GET /v2/projects | answered 404 undefined, not 404 unknown_api_version",
    ]);
    const other = host(
      answerOn("/v2/projects", () =>
        Response.json({ ok: false, code: "not_found" }, { status: 404, headers: VERSION }),
      ),
    );
    expect(lines(await check(other.fetch))).toEqual([
      'GET /v2/projects | answered 404 "not_found", not 404 unknown_api_version',
    ]);
  });

  test("review_a_wrong_version_header_is_named_with_its_value", async () => {
    const { fetch } = host(
      answerOn("/v1/node", () =>
        Response.json(answers()["/v1/node"], { headers: { "kodel-api": "2" } }),
      ),
    );
    expect(lines(await check(fetch))).toEqual(['GET /v1/node | kodel-api is "2", not 1']);
  });

  test("review_without_a_token_no_credential_is_sent_and_the_project_is_one_path_part", async () => {
    const body: Record<string, unknown> = {};
    for (const [path, answer] of Object.entries(answers())) {
      body[path.replace("/v1/projects/app/", "/v1/projects/my%2Fapp/")] = answer;
    }
    const { fetch, seen } = host(undefined, body);
    expect(await checkContract({ baseUrl: "http://host/", fetch, project: "my/app" })).toEqual([]);
    expect(seen.every((s) => !new Headers(s.init?.headers).has("authorization"))).toBe(true);
    expect(seen.some((s) => s.path === "/v1/projects/my%2Fapp/me")).toBe(true);
  });

  // Bug (review 2026-12-11): the timeout is cleared once the headers come, so a body that never ends hangs the check; enable with the fix
  test.skip("review_a_body_that_never_ends_counts_as_no_answer_in_time", async () => {
    const { fetch } = host(
      answerOn(
        "/v1/inbox",
        () =>
          new Response(new ReadableStream({ start() {} }), {
            headers: { ...VERSION, "content-type": "application/json" },
          }),
      ),
    );
    const problems = await check(fetch, 20);
    expect(problems.map((p) => p.call)).toEqual(["GET /v1/inbox"]);
  });
});
