/**
 * The bundled GitHub plugin (`plugins/github/plugin.ts`) set up in-process against a scripted `fetch`: what it asks
 * GitHub for, how it pages, how it maps GitHub's errors, and the checks a merge relies on (required checks,
 * statuses, the approved head). The process host is covered by `ghcode-plugin.test.ts`; here every answer of
 * GitHub is exact, so the edge cases (a 404, a 31st status, the 1001st issue) can be written down.
 */
import { describe, expect, test } from "bun:test";
import type { RepoRef } from "@kodel-ai/pipeline-core";
import plugin from "../../../plugins/github/plugin";
import type {
  PluginCodeHost,
  PluginHost,
  PluginTracker,
} from "../../pipeline-core/src/plugins/api";

const API = "https://api.test";
const TOKEN = "gho_review_token_value";
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const REPO: RepoRef = { host: "github.com", owner: "acme", name: "app" };
const o = () => ({ signal: new AbortController().signal });

interface Seen {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  text?: string;
}

type Route = (req: Seen) => Answer | undefined;

interface Harness {
  tracker: PluginTracker;
  code: PluginCodeHost;
  seen: Seen[];
  /** `METHOD /path` of every request, without the query. */
  calls(): string[];
  setToken(token: string | undefined): void;
}

function harness(
  route: Route,
  opts: { options?: Record<string, unknown>; prefix?: string; repos?: string[] } = {},
): Harness {
  const seen: Seen[] = [];
  let token: string | undefined = TOKEN;
  let tracker: PluginTracker | undefined;
  let code: PluginCodeHost | undefined;
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    const raw = init?.body;
    const req: Seen = {
      method: init?.method ?? "GET",
      url,
      path: url.startsWith(API) ? url.slice(API.length) : url,
      headers,
      body: typeof raw === "string" ? JSON.parse(raw) : undefined,
    };
    seen.push(req);
    const a = route(req) ?? { status: 404, body: { message: "Not Found" } };
    if (a.text !== undefined) {
      return new Response(a.text, {
        status: a.status ?? 200,
        headers: { "content-type": "text/plain", ...a.headers },
      });
    }
    return new Response(JSON.stringify(a.body ?? {}), {
      status: a.status ?? 200,
      headers: { "content-type": "application/json; charset=utf-8", ...a.headers },
    });
  };
  const host: PluginHost = {
    options: opts.options ?? { api_url: API },
    prefix: opts.prefix ?? "GH",
    env: () => undefined,
    fetch: fakeFetch as unknown as typeof fetch,
    credentials: { get: async () => token },
    log: () => {},
    storageDir: "/nonexistent",
    tasks: {
      provide: (t) => {
        tracker = t;
      },
    },
    code: {
      provide: (c) => {
        code = c;
      },
    },
    tools: { handle: () => {} },
    project: {
      repos: (opts.repos ?? ["git@github.com:acme/app.git"]).map((url, i) => ({
        remote: i === 0 ? "origin" : `r${i}`,
        url,
      })),
    },
  };
  plugin.setup(host);
  if (!tracker || !code) throw new Error("the plugin provided no tracker or code host");
  return {
    tracker,
    code,
    seen,
    calls: () => seen.map((s) => `${s.method} ${s.path.split("?")[0]}`),
    setToken: (t) => {
      token = t;
    },
  };
}

interface Thrown {
  code?: string;
  message: string;
  details?: Record<string, unknown>;
}

async function failure(work: Promise<unknown>): Promise<Thrown> {
  try {
    await work;
  } catch (e) {
    return e as Thrown;
  }
  throw new Error("did not fail");
}

const query = (req: Seen): URLSearchParams => new URL(req.url).searchParams;

/** A paged listing of `all`, the way GitHub serves `per_page`/`page` (30 a page when neither is given). */
function paged<T>(req: Seen, all: T[]): T[] {
  const q = query(req);
  const per = Number(q.get("per_page") ?? "30");
  const page = Number(q.get("page") ?? "1");
  return all.slice((page - 1) * per, page * per);
}

const issue = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n,
  title: `Issue ${n}`,
  state: "open",
  labels: [],
  html_url: `https://github.com/acme/app/issues/${n}`,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  ...extra,
});

const pull = (extra: Record<string, unknown> = {}) => ({
  number: 7,
  html_url: "https://github.com/acme/app/pull/7",
  head: { sha: SHA, ref: "feature" },
  base: { ref: "main" },
  draft: false,
  state: "open",
  mergeable: true,
  node_id: "PR_node",
  ...extra,
});

// ── requests and errors ──────────────────────────────────────────────────────

describe("the GitHub plugin's requests", () => {
  test("review_github_sends_the_live_token_only_in_the_authorization_header", async () => {
    const h = harness((req) =>
      req.path.startsWith("/repos/acme/app") ? { body: { default_branch: "main" } } : undefined,
    );
    expect(await h.code.defaultBranch(REPO, o())).toBe("main");
    const req = h.seen[0];
    expect(req?.url).toBe(`${API}/repos/acme/app`);
    expect(req?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req?.headers["x-github-api-version"]).toBe("2022-11-28");
    // Nowhere else: not in the url, not in another header.
    expect(req?.url).not.toContain(TOKEN);
    for (const [name, value] of Object.entries(req?.headers ?? {})) {
      if (name !== "authorization") expect(value).not.toContain(TOKEN);
    }
    // The token is asked again at every request: a new sign-in is used at once.
    h.setToken("gho_second");
    await h.code.defaultBranch(REPO, o());
    expect(h.seen[1]?.headers.authorization).toBe("Bearer gho_second");
  });

  test("review_github_not_signed_in_fails_closed_without_a_request", async () => {
    const h = harness(() => ({ body: {} }));
    h.setToken(undefined);
    const code = await failure(h.code.defaultBranch(REPO, o()));
    expect(code.code).toBe("CODE_AUTH_FAILED");
    const task = await failure(h.tracker.get("GH-1", o()));
    expect(task.code).toBe("TASK_AUTH_FAILED");
    expect(h.seen).toHaveLength(0);
  });

  test("review_github_maps_401_rate_limits_and_404_to_their_codes", async () => {
    let answer: Answer = { status: 401, body: { message: "Bad credentials" } };
    const h = harness(() => answer);
    const auth = await failure(h.code.defaultBranch(REPO, o()));
    expect(auth.code).toBe("CODE_AUTH_FAILED");
    expect(auth.message).toContain("401");
    expect(auth.message).toContain("Bad credentials");

    answer = { status: 429, body: { message: "slow down" }, headers: { "retry-after": "17" } };
    const limited = await failure(h.code.defaultBranch(REPO, o()));
    expect(limited.code).toBe("CODE_RATE_LIMITED");
    expect(limited.details).toEqual({ retry_after_s: 17 });

    const reset = Math.floor(Date.now() / 1000) + 120;
    answer = {
      status: 403,
      body: { message: "forbidden" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
    };
    const primary = await failure(h.tracker.get("GH-1", o()));
    expect(primary.code).toBe("TASK_RATE_LIMITED");
    const after = primary.details?.retry_after_s as number;
    expect(after).toBeGreaterThanOrEqual(110);
    expect(after).toBeLessThanOrEqual(121);

    answer = { status: 403, body: { message: "API rate limit exceeded for user" } };
    expect((await failure(h.code.defaultBranch(REPO, o()))).details).toEqual({
      retry_after_s: 60,
    });

    // A 403 that is not a rate limit is a plain failure, not a retry.
    answer = { status: 403, body: { message: "Resource not accessible by integration" } };
    const denied = await failure(h.code.defaultBranch(REPO, o()));
    expect(denied.code).toBeUndefined();

    answer = { status: 404, body: { message: "Not Found" } };
    expect((await failure(h.code.defaultBranch(REPO, o()))).code).toBe("CODE_NOT_FOUND");
    answer = { status: 500, body: { message: "boom" } };
    const broken = await failure(h.tracker.list({ state: ["todo"], limit: 10 }, o()));
    expect(broken.code).toBeUndefined();
    expect(broken.message).toContain("GitHub answered 500 to GET /repos/acme/app/issues");
    // The query of the path is not repeated in the message.
    expect(broken.message).not.toContain("per_page");
  });

  test("review_github_unreachable_is_a_plain_failure", async () => {
    const h = harness(() => {
      throw new Error("ECONNREFUSED");
    });
    const e = await failure(h.code.defaultBranch(REPO, o()));
    expect(e.code).toBeUndefined();
    expect(e.message).toContain("GitHub cannot be reached: ECONNREFUSED");
  });

  test("review_github_enterprise_api_url_and_graphql_beside_v3", async () => {
    const GHE = "https://ghe.example.com/api/v3";
    let draft = true;
    const h = harness(
      (req) => {
        if (req.url === `${GHE}/repos/acme/app/pulls/7`) return { body: pull({ draft }) };
        if (req.url === "https://ghe.example.com/api/graphql") {
          draft = false;
          return { body: { data: {} } };
        }
        return undefined;
      },
      { options: { api_url: `${GHE}/`, web_host: "GHE.example.com" } },
    );
    expect(await h.code.resolveRepo("git@ghe.example.com:acme/app.git", o())).toEqual({
      host: "ghe.example.com",
      owner: "acme",
      name: "app",
    });
    expect(await h.code.resolveRepo("git@github.com:acme/app.git", o())).toBeUndefined();
    const ready = await h.code.ready(
      { host: "ghe.example.com", owner: "acme", name: "app" },
      7,
      o(),
    );
    expect(ready.draft).toBe(false);
    const graphql = h.seen.find((s) => s.url.endsWith("/graphql"));
    expect(graphql?.body).toMatchObject({ variables: { id: "PR_node" } });
  });

  test("review_github_ready_reports_graphql_errors", async () => {
    const h = harness((req) => {
      if (req.path === "/repos/acme/app/pulls/7") return { body: pull({ draft: true }) };
      if (req.path === "/graphql") return { body: { errors: [{ message: "not allowed" }] } };
      return undefined;
    });
    const e = await failure(h.code.ready(REPO, 7, o()));
    expect(e.message).toContain("did not mark #7 ready: not allowed");
  });

  test("review_github_resolve_repo_refuses_paths_that_are_not_owner_and_name", async () => {
    const h = harness(() => undefined);
    const r = (url: string) => h.code.resolveRepo(url, o());
    expect(await r("https://x-access-token:s@github.com/acme/app.git")).toEqual(REPO);
    expect(await r("ssh://git@github.com:22/acme/app")).toEqual(REPO);
    expect(await r("https://github.com/acme/app/extra")).toBeUndefined();
    expect(await r("https://github.com/../app")).toBeUndefined();
    expect(await r("https://github.com/acme/..")).toBeUndefined();
    expect(await r("https://github.com/ac%2Fme/app")).toBeUndefined();
    expect(await r("https://github.com.evil.example/acme/app")).toBeUndefined();
    expect(await r("/local/path/app")).toBeUndefined();
  });

  test("review_github_code_paths_are_encoded_and_shas_checked_before_any_request", async () => {
    const h = harness(() => ({ body: [] }));
    for (const bad of ["main", "A".repeat(40), `${SHA}/../x`, "a".repeat(39)]) {
      const e = await failure(h.code.checks(REPO, bad, o()));
      expect(e.message).toContain("is not a full commit sha");
      for (const refused of [
        h.code.failedLogs(REPO, bad, o()),
        h.code.rerunFailed(REPO, bad, o()),
        h.code.merge(REPO, 7, { expect_head_sha: bad, method: "merge" }, o()),
      ]) {
        expect((await failure(refused)).message).toContain("is not a full commit sha");
      }
    }
    expect(h.seen).toHaveLength(0);
    const odd = await failure(
      h.code.defaultBranch({ host: "github.com", owner: "a/b", name: "c?d" }, o()),
    );
    expect(odd.message).toContain("named no default branch");
    expect(h.seen[0]?.path).toBe("/repos/a%2Fb/c%3Fd");
  });
});

// ── the tracker ──────────────────────────────────────────────────────────────

describe("the GitHub tracker", () => {
  test("review_github_list_pages_by_100_and_skips_pull_requests", async () => {
    const all = Array.from({ length: 150 }, (_, i) =>
      issue(i + 1, i % 10 === 9 ? { pull_request: {} } : {}),
    );
    const h = harness((req) =>
      req.path.startsWith("/repos/acme/app/issues?") ? { body: paged(req, all) } : undefined,
    );
    const first = await h.tracker.list({ state: ["todo", "progress"], limit: 100 }, o());
    expect(first.truncated).toBe(false);
    expect(first.problems).toEqual([]);
    expect(first.tasks).toHaveLength(100);
    expect(first.tasks.map((t) => t.key)).not.toContain("GH-10");
    expect(first.next).toBe("100");
    const second = await h.tracker.list(
      { state: ["todo", "progress"], limit: 100, cursor: first.next },
      o(),
    );
    expect(second.tasks).toHaveLength(35);
    expect(second.next).toBeUndefined();
    const q = query(h.seen[0] as Seen);
    expect(q.get("state")).toBe("open");
    expect(q.get("per_page")).toBe("100");
    // Two pages for the 150 items (the second is short), per list call.
    expect(h.calls().filter((c) => c === "GET /repos/acme/app/issues")).toHaveLength(4);
  });

  test("review_github_list_asks_for_the_state_the_filter_names", async () => {
    const h = harness((req) =>
      req.path.startsWith("/repos/acme/app/issues?")
        ? {
            body: [
              issue(1),
              issue(2, { labels: [{ name: "in progress" }, { name: "kodel" }] }),
              issue(3, { state: "closed", state_reason: "not_planned" }),
              issue(4, { state: "closed", state_reason: "completed" }),
            ],
          }
        : undefined,
    );
    const done = await h.tracker.list({ state: ["done"], limit: 10 }, o());
    expect(query(h.seen[0] as Seen).get("state")).toBe("closed");
    expect(done.tasks.map((t) => [t.key, t.status])).toEqual([
      ["GH-3", "Not planned"],
      ["GH-4", "Closed"],
    ]);
    const progress = await h.tracker.list({ state: ["progress"], limit: 10 }, o());
    expect(progress.tasks.map((t) => t.key)).toEqual(["GH-2"]);
    expect((progress.tasks[0] as { labels?: string[] }).labels).toEqual(["kodel"]);
    const both = await h.tracker.list({ state: ["todo", "done"], status: "Open", limit: 10 }, o());
    expect(query(h.seen[2] as Seen).get("state")).toBe("all");
    expect(both.tasks.map((t) => t.key)).toEqual(["GH-1"]);
    // Nothing can match a run, a parent or a priority: no request at all.
    const before = h.seen.length;
    for (const extra of [{ run: "r_1" }, { parent: "GH-1" }, { priority: "high" }]) {
      const r = await h.tracker.list({ state: ["todo"], limit: 10, ...extra }, o());
      expect(r.tasks).toEqual([]);
    }
    expect((await h.tracker.list({ state: [], limit: 10 }, o())).tasks).toEqual([]);
    expect(h.seen.length).toBe(before);
  });

  test("review_github_list_of_more_than_1000_issues_says_it_is_truncated", async () => {
    const all = Array.from({ length: 1100 }, (_, i) => issue(i + 1));
    const h = harness((req) =>
      req.path.startsWith("/repos/acme/app/issues?") ? { body: paged(req, all) } : undefined,
    );
    const r = await h.tracker.list({ state: ["todo"], limit: 50 }, o());
    expect(r.truncated).toBe(true);
    expect(r.problems).toEqual([
      { message: "only the first 1000 issues of the repository are read" },
    ]);
    // Ten pages and no more.
    expect(h.seen).toHaveLength(10);
  });

  // Bug (review 2026-12-11): the list reads the 1000 oldest issues (sort=created&direction=asc), so the newest ones are never listed; enable with the fix
  test.skip("review_github_list_of_more_than_1000_issues_keeps_the_newest", async () => {
    const all = Array.from({ length: 1100 }, (_, i) => issue(i + 1));
    const h = harness((req) => {
      if (!req.path.startsWith("/repos/acme/app/issues?")) return undefined;
      const desc = query(req).get("direction") === "desc";
      return { body: paged(req, desc ? [...all].reverse() : all) };
    });
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await h.tracker.list(
        { state: ["todo"], limit: 500, ...(cursor ? { cursor } : {}) },
        o(),
      );
      keys.push(...r.tasks.map((t) => t.key));
      cursor = r.next;
    } while (cursor);
    expect(keys).toContain("GH-1100");
  });

  test("review_github_task_reads_runs_from_marks_and_the_last_20_comments_with_authors", async () => {
    const comments = [
      { body: "<!-- kodel:run r_one -->\nKodel run `r_one`", user: { login: "kodel-bot" } },
      { body: "<!-- kodel:run r_one -->\nagain", user: { login: "kodel-bot" } },
      // A mark that is not at the very start, or with a bad id, is a plain comment.
      { body: "see <!-- kodel:run r_two -->", user: { login: "dev" } },
      { body: "<!-- kodel:run bad id -->", user: { login: "dev" } },
      ...Array.from({ length: 21 }, (_, i) => ({
        body: `note ${i}`,
        user: i === 20 ? undefined : { login: `u${i}` },
        created_at: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      })),
    ];
    const h = harness((req) => {
      if (req.path === "/repos/acme/app/issues/5") return { body: issue(5, { body: "text" }) };
      if (req.path.startsWith("/repos/acme/app/issues/5/comments?"))
        return { body: paged(req, comments) };
      return undefined;
    });
    const got = await h.tracker.get("gh-5", o());
    const task = got?.task;
    expect(task?.key).toBe("GH-5");
    expect(task?.body).toBe("text");
    expect(task?.runs).toEqual(["r_one"]);
    expect(task?.comments).toHaveLength(20);
    expect(task?.comments_truncated).toBe(true);
    expect(task?.comments?.[0]).toEqual({
      text: "note 1",
      at: "2026-02-02T00:00:00Z",
      by: "u1",
    });
    // A comment without a user carries no author.
    expect(task?.comments?.[19]).toEqual({ text: "note 20", at: "2026-02-21T00:00:00Z" });
    expect(task?.comment).toBe("note 20");
  });

  // Bug (review 2026-12-11): a run mark is taken from a comment by any GitHub user, so anyone can attach a run to a task; enable with the fix
  test.skip("review_github_run_marks_by_another_user_are_not_runs", async () => {
    const h = harness((req) => {
      if (req.path === "/user") return { body: { login: "kodel-bot" } };
      if (req.path === "/repos/acme/app/issues/5") return { body: issue(5) };
      if (req.path.startsWith("/repos/acme/app/issues/5/comments?")) {
        return {
          body: [
            { body: "<!-- kodel:run r_mine -->", user: { login: "kodel-bot" } },
            { body: "<!-- kodel:run r_forged -->", user: { login: "stranger" } },
          ],
        };
      }
      return undefined;
    });
    expect((await h.tracker.get("GH-5", o()))?.task.runs).toEqual(["r_mine"]);
  });

  test("review_github_get_of_a_pull_request_or_a_gone_issue_is_undefined", async () => {
    const h = harness((req) => {
      if (req.path === "/repos/acme/app/issues/1") return { body: issue(1, { pull_request: {} }) };
      if (req.path === "/repos/acme/app/issues/2")
        return { status: 410, body: { message: "Gone" } };
      return undefined;
    });
    expect(await h.tracker.get("GH-1", o())).toBeUndefined();
    expect(await h.tracker.get("GH-2", o())).toBeUndefined();
    expect(await h.tracker.get("GH-3", o())).toBeUndefined();
    // Not a key of this source: no request.
    const before = h.seen.length;
    expect(await h.tracker.get("XY-1", o())).toBeUndefined();
    expect(await h.tracker.get("GH-0", o())).toBeUndefined();
    expect(await h.tracker.update("GH-x", { title: "t" }, o())).toBeUndefined();
    expect(h.seen.length).toBe(before);
  });

  test("review_github_resolve_key_takes_only_this_repository", async () => {
    const h = harness(() => undefined, { prefix: "abc" });
    const r = (s: string) => h.tracker.resolveKey(s, o());
    expect(await r(" ABC-12 ")).toBe("ABC-12");
    expect(await r("#12")).toBe("ABC-12");
    expect(await r("#0")).toBeUndefined();
    expect(await r("https://github.com/ACME/App/issues/12#issuecomment-1")).toBe("ABC-12");
    expect(await r("https://github.com/acme/app/pull/12")).toBeUndefined();
    expect(await r("https://github.com/acme/other/issues/12")).toBeUndefined();
    expect(await r("https://evil.example/acme/app/issues/12")).toBeUndefined();
    expect(await r("GH-12")).toBeUndefined();
    const none = harness(() => undefined, { repos: ["https://gitlab.com/acme/app.git"] });
    expect(await none.tracker.resolveKey("https://github.com/acme/app/issues/1", o())).toBe(
      undefined,
    );
    const e = await failure(none.tracker.get("GH-1", o()));
    expect(e.code).toBe("TASK_ADAPTER_FAILED");
    expect(await none.tracker.verify?.(o())).toEqual([
      { message: "the project has no github.com remote: its issues cannot be read" },
    ]);
  });

  test("review_github_takes_the_first_github_remote_of_the_project", async () => {
    const h = harness(
      (req) => (req.path === "/repos/second/repo" ? { body: { has_issues: false } } : undefined),
      { repos: ["https://gitlab.com/x/y.git", "https://github.com/second/repo.git"] },
    );
    expect(await h.tracker.verify?.(o())).toEqual([
      { message: "second/repo has its issues turned off" },
    ]);
  });

  test("review_github_unsupported_input_is_refused_before_any_request", async () => {
    const h = harness(() => ({ body: {} }));
    const cases: [Record<string, unknown>, string][] = [
      [{ priority: "high" }, "INVALID_TASK"],
      [{ type: "bug" }, "INVALID_TASK"],
      [{ fields: { x: 1 } }, "TASK_UNSUPPORTED"],
      [{ parent: "GH-1" }, "TASK_UNSUPPORTED"],
      [{ depends_on: ["GH-1"] }, "TASK_UNSUPPORTED"],
    ];
    for (const [extra, code] of cases) {
      const e = await failure(
        h.tracker.create({ title: "x", ...extra } as Parameters<PluginTracker["create"]>[0], o()),
      );
      expect(e.code).toBe(code);
    }
    expect(h.seen).toHaveLength(0);
  });

  test("review_github_update_refuses_an_unknown_status_and_a_clear_it_cannot_do", async () => {
    const h = harness((req) => {
      if (req.path === "/repos/acme/app/issues/1") return { body: issue(1) };
      return { body: [] };
    });
    const bad = await failure(h.tracker.update("GH-1", { status: "Doing" }, o()));
    expect(bad.code).toBe("INVALID_TASK");
    expect(bad.message).toContain("Open, In progress, Closed, Not planned");
    const clear = await failure(
      h.tracker.update(
        "GH-1",
        { clear: ["assignee"] } as unknown as Parameters<PluginTracker["update"]>[1],
        o(),
      ),
    );
    expect(clear.code).toBe("TASK_UNSUPPORTED");
    expect(h.calls()).not.toContain("PATCH /repos/acme/app/issues/1");
  });

  test("review_github_update_status_keeps_labels_and_adds_a_run_once", async () => {
    let current: Record<string, unknown> = issue(1, {
      labels: [{ name: "bug" }, { name: "in progress" }],
    });
    const posted: unknown[] = [];
    const h = harness((req) => {
      if (req.path === "/repos/acme/app/issues/1" && req.method === "GET") return { body: current };
      if (req.path === "/repos/acme/app/issues/1" && req.method === "PATCH") {
        const b = req.body as { labels?: string[]; state?: string; state_reason?: string };
        current = {
          ...current,
          ...(b.labels ? { labels: b.labels.map((name) => ({ name })) } : {}),
          ...(b.state ? { state: b.state } : {}),
          ...(b.state_reason ? { state_reason: b.state_reason } : {}),
        };
        return { body: current };
      }
      if (req.path === "/repos/acme/app/issues/1/comments" && req.method === "POST") {
        posted.push(req.body);
        return { status: 201, body: {} };
      }
      if (req.path.startsWith("/repos/acme/app/issues/1/comments?")) {
        return {
          body: [{ body: "<!-- kodel:run r_known -->", user: { login: "k" } }],
        };
      }
      return undefined;
    });
    const closed = await h.tracker.update("GH-1", { status: "closed" }, o());
    const patch = h.seen.find((s) => s.method === "PATCH")?.body;
    expect(patch).toEqual({ labels: ["bug"], state: "closed", state_reason: "completed" });
    expect(closed?.task.status).toBe("Closed");
    // In progress is the label beside the task's own, and reopens the issue.
    const progress = await h.tracker.update("GH-1", { status: "In progress" }, o());
    expect(h.seen.filter((s) => s.method === "PATCH")[1]?.body).toEqual({
      labels: ["bug", "in progress"],
      state: "open",
    });
    expect(progress?.task.status).toBe("In progress");
    // A known run, or an id that could not be a mark, posts nothing.
    await h.tracker.update("GH-1", { add_run: "r_known" }, o());
    await h.tracker.update("GH-1", { add_run: "bad id -->" }, o());
    expect(posted).toEqual([]);
    await h.tracker.update("GH-1", { add_run: "r_new" }, o());
    expect(posted).toEqual([{ body: "<!-- kodel:run r_new -->\nKodel run `r_new`" }]);
  });
});

// ── the code host ────────────────────────────────────────────────────────────

interface ChecksScene {
  protection?: Answer;
  rules?: Answer;
  commitPulls?: Answer;
  runs?: Record<string, unknown>[];
  statuses?: Record<string, unknown>[];
  defaultBranch?: string;
}

function checksHost(scene: ChecksScene): Harness {
  return harness((req) => {
    const p = req.path.split("?")[0] ?? "";
    if (p === "/repos/acme/app") return { body: { default_branch: scene.defaultBranch ?? "main" } };
    if (p === `/repos/acme/app/commits/${SHA}/pulls`) return scene.commitPulls ?? { body: [] };
    if (/\/branches\/[^/]+\/protection\/required_status_checks$/.test(p))
      return scene.protection ?? { status: 404, body: { message: "Branch not protected" } };
    if (p.startsWith("/repos/acme/app/rules/branches/")) return scene.rules ?? { body: [] };
    if (p === `/repos/acme/app/commits/${SHA}/check-runs`)
      return {
        body: { total_count: scene.runs?.length ?? 0, check_runs: paged(req, scene.runs ?? []) },
      };
    if (p === `/repos/acme/app/commits/${SHA}/status`)
      return {
        body: { state: "pending", statuses: paged(req, scene.statuses ?? []) },
      };
    return undefined;
  });
}

const run = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  status: "completed",
  conclusion: "success",
  html_url: `https://github.com/acme/app/runs/${id}`,
  ...extra,
});

describe("the GitHub code host's checks", () => {
  test("review_github_required_checks_come_from_protection_and_rulesets", async () => {
    const h = checksHost({
      protection: { body: { contexts: ["lint"], checks: [{ context: "test" }] } },
      rules: {
        body: [
          { type: "pull_request", parameters: {} },
          {
            type: "required_status_checks",
            parameters: { required_status_checks: [{ context: "e2e" }] },
          },
        ],
      },
      runs: [
        run(1, "lint"),
        run(2, "test", { status: "in_progress", conclusion: null }),
        run(3, "e2e", { conclusion: "weird" }),
        run(4, "docs", { status: "waiting" }),
      ],
      statuses: [
        { id: 9, context: "deploy", state: "error", target_url: "https://ci/9" },
        { id: 10, context: "e2e", state: "pending" },
      ],
    });
    const r = await h.code.checks(REPO, SHA, o());
    expect(r.required_known).toBe(true);
    expect(r.checks).toEqual([
      {
        id: "run:1",
        name: "lint",
        status: "completed",
        required: true,
        conclusion: "success",
        url: "https://github.com/acme/app/runs/1",
      },
      {
        id: "run:2",
        name: "test",
        status: "in_progress",
        required: true,
        url: "https://github.com/acme/app/runs/2",
      },
      // An unknown conclusion is left out rather than guessed.
      {
        id: "run:3",
        name: "e2e",
        status: "completed",
        required: true,
        url: "https://github.com/acme/app/runs/3",
      },
      {
        id: "run:4",
        name: "docs",
        status: "queued",
        required: false,
        url: "https://github.com/acme/app/runs/4",
      },
      {
        id: "status:9",
        name: "deploy",
        status: "completed",
        required: false,
        conclusion: "failure",
        url: "https://ci/9",
      },
      { id: "status:10", name: "e2e", status: "in_progress", required: true },
    ]);
  });

  test("review_github_required_checks_are_read_on_the_base_of_the_commits_pull_request", async () => {
    const h = checksHost({
      commitPulls: { body: [{ number: 7, base: { ref: "release/1.x" } }] },
      protection: { body: { contexts: ["ci"] } },
    });
    await h.code.checks(REPO, SHA, o());
    expect(h.calls()).toContain(
      "GET /repos/acme/app/branches/release%2F1.x/protection/required_status_checks",
    );
    expect(h.calls()).toContain("GET /repos/acme/app/rules/branches/release%2F1.x");
    // No pull request: the default branch.
    const d = checksHost({ commitPulls: { status: 422, body: {} }, defaultBranch: "trunk" });
    await d.code.checks(REPO, SHA, o());
    expect(d.calls()).toContain(
      "GET /repos/acme/app/branches/trunk/protection/required_status_checks",
    );
  });

  test("review_github_unreadable_protection_says_required_is_unknown", async () => {
    const h = checksHost({
      protection: { status: 403, body: { message: "Must have admin rights" } },
      runs: [run(1, "ci")],
    });
    const r = await h.code.checks(REPO, SHA, o());
    expect(r.required_known).toBe(false);
    expect(r.checks[0]?.required).toBe(false);
    // The rulesets are not asked once protection is unreadable.
    expect(h.calls().some((c) => c.includes("/rules/branches/"))).toBe(false);
    const rules = checksHost({ rules: { status: 403, body: {} } });
    expect((await rules.code.checks(REPO, SHA, o())).required_known).toBe(false);
  });

  test("review_github_unprotected_branch_has_nothing_required_but_is_known", async () => {
    const h = checksHost({ runs: [run(1, "ci", { conclusion: "failure" })] });
    const r = await h.code.checks(REPO, SHA, o());
    expect(r.required_known).toBe(true);
    expect(r.checks).toHaveLength(1);
    expect(r.checks[0]?.required).toBe(false);
  });

  test("review_github_check_runs_are_read_past_the_first_page", async () => {
    const runs = Array.from({ length: 130 }, (_, i) => run(i + 1, `job ${i + 1}`));
    const h = checksHost({ runs });
    const r = await h.code.checks(REPO, SHA, o());
    expect(r.checks).toHaveLength(130);
  });

  // Bug (review 2026-12-11): 404 from the rulesets drops the required checks of branch protection (required_known false, nothing required); enable with the fix
  test.skip("review_github_rulesets_404_keeps_the_required_checks_of_protection", async () => {
    const h = checksHost({
      protection: { body: { contexts: ["ci"] } },
      rules: { status: 404, body: { message: "Not Found" } },
      runs: [run(1, "ci", { conclusion: "failure" })],
    });
    const r = await h.code.checks(REPO, SHA, o());
    expect(r.required_known).toBe(true);
    expect(r.checks[0]?.required).toBe(true);
  });

  // Bug (review 2026-12-11): only the first 30 commit statuses are read (no per_page or paging on /status); enable with the fix
  test.skip("review_github_commit_statuses_are_read_past_the_first_30", async () => {
    const statuses = Array.from({ length: 35 }, (_, i) => ({
      id: i + 1,
      context: `ctx ${i + 1}`,
      state: i === 34 ? "failure" : "success",
    }));
    const h = checksHost({ statuses });
    const r = await h.code.checks(REPO, SHA, o());
    expect(r.checks.filter((c) => c.id.startsWith("status:"))).toHaveLength(35);
    expect(r.checks.find((c) => c.name === "ctx 35")?.conclusion).toBe("failure");
  });

  // Bug (review 2026-12-11): a required check that has not reported is not listed, so the checks look all passed; enable with the fix
  test.skip("review_github_required_check_that_has_not_reported_is_listed_as_pending", async () => {
    const h = checksHost({
      protection: { body: { contexts: ["ci", "deploy"] } },
      runs: [run(1, "ci")],
    });
    const r = await h.code.checks(REPO, SHA, o());
    const deploy = r.checks.find((c) => c.name === "deploy");
    expect(deploy?.required).toBe(true);
    expect(deploy?.conclusion).toBeUndefined();
    expect(deploy?.status).not.toBe("completed");
  });

  test("review_github_failed_logs_take_the_tail_of_actions_logs_and_the_output_of_others", async () => {
    const long = `${"x".repeat(70 * 1024)}THE END`;
    const runs = [
      run(1, "actions job", { conclusion: "failure", app: { slug: "github-actions" } }),
      run(2, "other app", {
        conclusion: "timed_out",
        app: { slug: "circleci" },
        output: { title: "T", summary: "S", text: null },
      }),
      run(3, "ok", { conclusion: "success" }),
      run(4, "actions no log", {
        conclusion: "failure",
        app: { slug: "github-actions" },
        output: { summary: "from output" },
      }),
    ];
    const h = harness((req) => {
      const p = req.path.split("?")[0];
      if (p === `/repos/acme/app/commits/${SHA}/check-runs`)
        return { body: { check_runs: paged(req, runs) } };
      if (p === "/repos/acme/app/actions/jobs/1/logs") return { text: long };
      if (p === "/repos/acme/app/actions/jobs/4/logs") return { status: 410, body: {} };
      if (p === `/repos/acme/app/commits/${SHA}/status`)
        return {
          body: {
            statuses: [
              {
                id: 1,
                context: "ext",
                state: "failure",
                description: "it broke",
                target_url: "https://ci/1",
              },
              { id: 2, context: "fine", state: "success" },
            ],
          },
        };
      return undefined;
    });
    const logs = await h.code.failedLogs(REPO, SHA, o());
    expect(logs.map((l) => l.name)).toEqual(["actions job", "other app", "actions no log", "ext"]);
    expect(logs[0]?.log).toHaveLength(64 * 1024);
    expect(logs[0]?.log.endsWith("THE END")).toBe(true);
    expect(logs[1]?.log).toBe("T\n\nS");
    expect(logs[2]?.log).toBe("from output");
    expect(logs[3]).toEqual({ name: "ext", url: "https://ci/1", log: "it broke" });
  });

  test("review_github_failed_logs_are_at_most_ten", async () => {
    const runs = Array.from({ length: 12 }, (_, i) =>
      run(i + 1, `j${i + 1}`, { conclusion: "failure" }),
    );
    const h = harness((req) => {
      const p = req.path.split("?")[0];
      if (p === `/repos/acme/app/commits/${SHA}/check-runs`) return { body: { check_runs: runs } };
      if (p === `/repos/acme/app/commits/${SHA}/status`)
        return { body: { statuses: [{ id: 1, context: "s", state: "error" }] } };
      return undefined;
    });
    expect(await h.code.failedLogs(REPO, SHA, o())).toHaveLength(10);
  });

  test("review_github_rerun_only_completed_failed_workflow_runs", async () => {
    const runs = [
      { id: 1, status: "completed", conclusion: "failure" },
      { id: 2, status: "completed", conclusion: "timed_out" },
      { id: 3, status: "completed", conclusion: "cancelled" },
      { id: 4, status: "completed", conclusion: "success" },
      { id: 5, status: "in_progress", conclusion: null },
    ];
    const h = harness((req) => {
      if (req.path.startsWith("/repos/acme/app/actions/runs?")) {
        expect(query(req).get("head_sha")).toBe(SHA);
        return { body: { workflow_runs: runs } };
      }
      if (req.method === "POST" && req.path.endsWith("/rerun-failed-jobs"))
        return { status: 201, body: {} };
      return undefined;
    });
    expect(await h.code.rerunFailed(REPO, SHA, o())).toEqual({ rerun: 3 });
    expect(h.calls().filter((c) => c.startsWith("POST"))).toEqual([
      "POST /repos/acme/app/actions/runs/1/rerun-failed-jobs",
      "POST /repos/acme/app/actions/runs/2/rerun-failed-jobs",
      "POST /repos/acme/app/actions/runs/3/rerun-failed-jobs",
    ]);
  });
});

describe("the GitHub code host's pull requests and merges", () => {
  test("review_github_pull_request_state_is_read_from_merged_and_state", async () => {
    let body: Record<string, unknown> = pull();
    const h = harness((req) => (req.path === "/repos/acme/app/pulls/7" ? { body } : undefined));
    expect(await h.code.getPr(REPO, 7, o())).toEqual({
      number: 7,
      url: "https://github.com/acme/app/pull/7",
      head_sha: SHA,
      head_ref: "feature",
      base_ref: "main",
      draft: false,
      state: "open",
      mergeable: true,
    });
    body = pull({
      state: "closed",
      merged_at: "2026-01-01T00:00:00Z",
      merge_commit_sha: OTHER_SHA,
      mergeable: "unknown",
    });
    expect(await h.code.getPr(REPO, 7, o())).toMatchObject({
      state: "merged",
      merged_sha: OTHER_SHA,
      mergeable: null,
    });
    // An open pull request's test merge commit is not a merged sha.
    body = pull({ merge_commit_sha: OTHER_SHA });
    expect((await h.code.getPr(REPO, 7, o()))?.merged_sha).toBeUndefined();
    body = pull({ state: "closed" });
    expect((await h.code.getPr(REPO, 7, o()))?.state).toBe("closed");
    expect(await h.code.getPr(REPO, 8, o())).toBeUndefined();
  });

  test("review_github_find_pr_asks_for_the_owners_branch", async () => {
    const h = harness((req) =>
      req.path.startsWith("/repos/acme/app/pulls?") ? { body: [pull()] } : undefined,
    );
    expect((await h.code.findPr(REPO, "kodel/run 1", o()))?.number).toBe(7);
    const q = query(h.seen[0] as Seen);
    expect(q.get("head")).toBe("acme:kodel/run 1");
    expect(q.get("state")).toBe("open");
  });

  test("review_github_open_pr_422_finds_the_open_one_else_fails", async () => {
    let existing: unknown[] = [pull()];
    const h = harness((req) => {
      if (req.method === "POST" && req.path === "/repos/acme/app/pulls")
        return { status: 422, body: { message: "A pull request already exists" } };
      if (req.path.startsWith("/repos/acme/app/pulls?")) return { body: existing };
      return undefined;
    });
    const input = { head_ref: "feature", base_ref: "main", title: "t", body: "b", draft: true };
    expect((await h.code.openPr(REPO, input, o())).number).toBe(7);
    expect(h.seen[0]?.body).toEqual({
      title: "t",
      body: "b",
      head: "feature",
      base: "main",
      draft: true,
    });
    existing = [];
    const e = await failure(h.code.openPr(REPO, input, o()));
    expect(e.message).toContain("GitHub answered 422 to POST /repos/acme/app/pulls");
    expect(e.message).toContain("already exists");
  });

  // Bug (review 2026-12-11): openPr on 422 returns the open pull request of the branch even when its base is another branch; enable with the fix
  test.skip("review_github_open_pr_422_does_not_return_a_pull_request_into_another_base", async () => {
    const h = harness((req) => {
      if (req.method === "POST" && req.path === "/repos/acme/app/pulls")
        return { status: 422, body: { message: "A pull request already exists" } };
      if (req.path.startsWith("/repos/acme/app/pulls?"))
        return { body: [pull({ base: { ref: "develop" } })] };
      return undefined;
    });
    const input = { head_ref: "feature", base_ref: "main", title: "t", body: "b", draft: false };
    const e = await failure(h.code.openPr(REPO, input, o()));
    expect(e.message).toContain("develop");
  });

  function mergeHost(prBody: Record<string, unknown>, put: Answer): Harness {
    return harness((req) => {
      if (req.path === "/repos/acme/app/pulls/7" && req.method === "GET") return { body: prBody };
      if (req.path === "/repos/acme/app/pulls/7/merge" && req.method === "PUT") return put;
      return undefined;
    });
  }
  const approve = { expect_head_sha: SHA, method: "squash" as const };

  test("review_github_merge_refuses_a_moved_head_without_merging", async () => {
    const h = mergeHost(pull({ head: { sha: OTHER_SHA, ref: "feature" } }), {
      body: { merged: true, sha: SHA },
    });
    const r = await h.code.merge(REPO, 7, approve, o());
    expect(r).toMatchObject({ merged: false, reason: "head_moved" });
    expect(h.calls()).not.toContain("PUT /repos/acme/app/pulls/7/merge");
  });

  test("review_github_merge_sends_the_approved_sha_and_reads_the_answer", async () => {
    const ok = mergeHost(pull(), { body: { merged: true, sha: OTHER_SHA } });
    expect(await ok.code.merge(REPO, 7, approve, o())).toEqual({ merged: true, sha: OTHER_SHA });
    expect(ok.seen.find((s) => s.method === "PUT")?.body).toEqual({
      sha: SHA,
      merge_method: "squash",
    });

    const cases: [Answer, string][] = [
      [{ status: 409, body: { message: "Head branch was modified" } }, "head_moved"],
      [{ status: 405, body: { message: "Pull Request is not mergeable" } }, "not_mergeable"],
      [{ status: 422, body: { message: "Required status check is failing" } }, "refused"],
      [{ status: 403, body: { message: "Resource not accessible" } }, "refused"],
      // A 200 that does not say merged is not a merge.
      [{ status: 200, body: { merged: false, message: "nope" } }, "refused"],
    ];
    for (const [put, reason] of cases) {
      const r = await mergeHost(pull(), put).code.merge(REPO, 7, approve, o());
      expect(r).toMatchObject({ merged: false, reason });
    }
    const limited = await failure(
      mergeHost(pull(), { status: 403, body: { message: "API rate limit exceeded" } }).code.merge(
        REPO,
        7,
        approve,
        o(),
      ),
    );
    expect(limited.code).toBe("CODE_RATE_LIMITED");
    // Any other status is a failure, not a quiet refusal.
    const broken = await failure(
      mergeHost(pull(), { status: 500, body: { message: "boom" } }).code.merge(
        REPO,
        7,
        approve,
        o(),
      ),
    );
    expect(broken.message).toContain("500");
  });

  test("review_github_merge_of_a_merged_or_closed_pull_request_does_not_put", async () => {
    const merged = mergeHost(pull({ state: "closed", merged: true, merge_commit_sha: OTHER_SHA }), {
      body: {},
    });
    expect(await merged.code.merge(REPO, 7, approve, o())).toEqual({
      merged: true,
      sha: OTHER_SHA,
    });
    const closed = mergeHost(pull({ state: "closed" }), { body: {} });
    expect(await closed.code.merge(REPO, 7, approve, o())).toMatchObject({
      merged: false,
      reason: "refused",
      message: "#7 is closed",
    });
    for (const h of [merged, closed])
      expect(h.calls().some((c) => c.startsWith("PUT"))).toBe(false);
  });
});
