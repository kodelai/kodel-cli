/**
 * A fake GitHub API for the tests of the bundled GitHub plugin: issues and their comments, pull requests, check runs,
 * commit statuses, branch protection, rulesets, Actions runs and job logs, and the one GraphQL mutation the plugin
 * sends. It accepts only `Bearer <token>` with the current `token`, so a test can sign the node in again.
 */

type Json = Record<string, unknown>;

export interface FakeIssue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: string | null;
  labels: { name: string }[];
  created_at: string;
  updated_at: string;
  html_url: string;
  pull_request?: Json;
  comments: { id: number; body: string; created_at: string; user: { login: string } }[];
}

export interface FakePull {
  number: number;
  node_id: string;
  title: string;
  body: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  draft: boolean;
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  mergeable: boolean | null;
  html_url: string;
}

export interface FakeGitHubState {
  owner: string;
  repo: string;
  defaultBranch: string;
  issues: FakeIssue[];
  pulls: FakePull[];
  checkRuns: Record<string, Json[]>;
  statuses: Record<string, Json[]>;
  /** Branch -> required contexts; a branch absent is not protected; `forbidden` answers 403. */
  protection: Record<string, string[] | "forbidden">;
  rules: Record<string, string[]>;
  workflowRuns: Record<string, Json[]>;
  jobLogs: Record<string, string>;
  reruns: string[];
  /** A path prefix that answers 403 with a used-up rate limit. */
  rateLimited?: string;
  /** The answer of the merge endpoint, when a test wants another than a merge. */
  mergeAnswer?: { status: number; body: Json };
  requests: string[];
}

export interface FakeGitHub {
  url: string;
  token: string | undefined;
  state: FakeGitHubState;
  reset(): void;
  stop(): void;
}

const fresh = (): FakeGitHubState => ({
  owner: "acme",
  repo: "app",
  defaultBranch: "main",
  issues: [],
  pulls: [],
  checkRuns: {},
  statuses: {},
  protection: {},
  rules: {},
  workflowRuns: {},
  jobLogs: {},
  reruns: [],
  requests: [],
});

let clock = Date.parse("2026-12-01T00:00:00Z");
const now = (): string => {
  clock += 1000;
  return new Date(clock).toISOString();
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

const notFound = () => json(404, { message: "Not Found" });

export function startFakeGitHub(): FakeGitHub {
  const fake: FakeGitHub = {
    url: "",
    token: "gho_first_token_value",
    state: fresh(),
    reset() {
      fake.state = fresh();
    },
    stop() {
      server.stop(true);
    },
  };

  const issueOut = (i: FakeIssue) => {
    const { comments, ...rest } = i;
    return { ...rest, comments: comments.length };
  };

  const handle = async (req: Request): Promise<Response> => {
    const s = fake.state;
    const url = new URL(req.url);
    const path = url.pathname;
    s.requests.push(`${req.method} ${path}${url.search}`);
    if (fake.token === undefined || req.headers.get("authorization") !== `Bearer ${fake.token}`) {
      return json(401, { message: "Bad credentials" });
    }
    if (s.rateLimited && path.startsWith(s.rateLimited)) {
      return json(
        403,
        { message: "API rate limit exceeded" },
        {
          "x-ratelimit-remaining": "0",
          "retry-after": "42",
        },
      );
    }
    const body = req.method === "GET" ? undefined : ((await req.json().catch(() => ({}))) as Json);
    if (path === "/graphql") {
      const id = (body?.variables as Json | undefined)?.id;
      const pr = s.pulls.find((p) => p.node_id === id);
      if (!pr) return json(200, { errors: [{ message: "Could not resolve to a node" }] });
      pr.draft = false;
      return json(200, {
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
      });
    }
    // The sign-in is the one who writes the comments (and so the marks of runs).
    if (path === "/user" && req.method === "GET") return json(200, { login: "someone" });
    const prefix = `/repos/${s.owner}/${s.repo}`;
    if (!path.startsWith(prefix)) return notFound();
    const rest = path.slice(prefix.length);
    const page = Number(url.searchParams.get("page") ?? "1");
    const per = Number(url.searchParams.get("per_page") ?? "30");
    const paged = <T>(items: T[]): T[] => items.slice((page - 1) * per, page * per);

    if (rest === "" && req.method === "GET") {
      return json(200, {
        full_name: `${s.owner}/${s.repo}`,
        default_branch: s.defaultBranch,
        has_issues: true,
      });
    }

    // ── issues
    if (rest === "/issues" && req.method === "POST") {
      const n = s.issues.length + s.pulls.length + 1;
      const at = now();
      const issue: FakeIssue = {
        number: n,
        title: String(body?.title ?? ""),
        body: typeof body?.body === "string" ? body.body : null,
        state: "open",
        state_reason: null,
        labels: Array.isArray(body?.labels)
          ? (body.labels as string[]).map((name) => ({ name }))
          : [],
        created_at: at,
        updated_at: at,
        html_url: `https://github.com/${s.owner}/${s.repo}/issues/${n}`,
        comments: [],
      };
      s.issues.push(issue);
      return json(201, issueOut(issue));
    }
    if (rest === "/issues" && req.method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const list = s.issues
        .filter((i) => state === "all" || i.state === state)
        .sort((a, b) => a.number - b.number);
      return json(200, paged(list).map(issueOut));
    }
    let m = /^\/issues\/(\d+)$/.exec(rest);
    if (m) {
      const issue = s.issues.find((i) => i.number === Number(m?.[1]));
      if (!issue) return notFound();
      if (req.method === "GET") return json(200, issueOut(issue));
      if (req.method === "PATCH") {
        if (typeof body?.title === "string") issue.title = body.title;
        if (typeof body?.body === "string") issue.body = body.body === "" ? null : body.body;
        if (body?.state === "open" || body?.state === "closed") {
          issue.state = body.state;
          issue.state_reason =
            body.state === "closed" ? String(body.state_reason ?? "completed") : "reopened";
        }
        if (Array.isArray(body?.labels)) {
          issue.labels = (body.labels as string[]).map((name) => ({ name }));
        }
        issue.updated_at = now();
        return json(200, issueOut(issue));
      }
    }
    m = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (m) {
      const issue = s.issues.find((i) => i.number === Number(m?.[1]));
      if (!issue) return notFound();
      if (req.method === "GET") return json(200, paged(issue.comments));
      const comment = {
        id: issue.comments.length + 1,
        body: String(body?.body ?? ""),
        created_at: now(),
        user: { login: "someone" },
      };
      issue.comments.push(comment);
      issue.updated_at = comment.created_at;
      return json(201, comment);
    }

    // ── pull requests
    if (rest === "/pulls" && req.method === "GET") {
      const head = url.searchParams.get("head");
      const list = s.pulls.filter(
        (p) => p.state === "open" && (head === null || `${s.owner}:${p.head.ref}` === head),
      );
      return json(200, list);
    }
    if (rest === "/pulls" && req.method === "POST") {
      const head = String(body?.head ?? "");
      if (s.pulls.some((p) => p.state === "open" && p.head.ref === head)) {
        return json(422, { message: "Validation Failed: A pull request already exists" });
      }
      const n = s.issues.length + s.pulls.length + 1;
      const pr: FakePull = {
        number: n,
        node_id: `PR_${n}`,
        title: String(body?.title ?? ""),
        body: String(body?.body ?? ""),
        head: { ref: head, sha: "a".repeat(40) },
        base: { ref: String(body?.base ?? s.defaultBranch) },
        draft: body?.draft === true,
        state: "open",
        merged: false,
        merged_at: null,
        merge_commit_sha: null,
        mergeable: null,
        html_url: `https://github.com/${s.owner}/${s.repo}/pull/${n}`,
      };
      s.pulls.push(pr);
      return json(201, pr);
    }
    m = /^\/pulls\/(\d+)$/.exec(rest);
    if (m && req.method === "GET") {
      const pr = s.pulls.find((p) => p.number === Number(m?.[1]));
      return pr ? json(200, pr) : notFound();
    }
    m = /^\/pulls\/(\d+)\/merge$/.exec(rest);
    if (m && req.method === "PUT") {
      const pr = s.pulls.find((p) => p.number === Number(m?.[1]));
      if (!pr) return notFound();
      if (s.mergeAnswer) return json(s.mergeAnswer.status, s.mergeAnswer.body);
      if (body?.sha !== pr.head.sha) {
        return json(409, { message: "Head branch was modified. Review and try the merge again." });
      }
      pr.state = "closed";
      pr.merged = true;
      pr.merged_at = now();
      pr.merge_commit_sha = "c".repeat(40);
      return json(200, { merged: true, sha: pr.merge_commit_sha, message: "Pull Request merged" });
    }

    // ── commits, checks, protection
    m = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(rest);
    if (m)
      return json(
        200,
        s.pulls.filter((p) => p.head.sha === m?.[1]),
      );
    m = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(rest);
    if (m) {
      const runs = s.checkRuns[m[1] as string] ?? [];
      return json(200, { total_count: runs.length, check_runs: paged(runs) });
    }
    m = /^\/commits\/([0-9a-f]{40})\/status$/.exec(rest);
    if (m) return json(200, { state: "pending", statuses: s.statuses[m[1] as string] ?? [] });
    m = /^\/branches\/([^/]+)\/protection\/required_status_checks$/.exec(rest);
    if (m) {
      const p = s.protection[decodeURIComponent(m[1] as string)];
      if (p === undefined) return json(404, { message: "Branch not protected" });
      if (p === "forbidden")
        return json(403, { message: "Resource not accessible by integration" });
      return json(200, { strict: false, contexts: p, checks: p.map((context) => ({ context })) });
    }
    m = /^\/rules\/branches\/([^/]+)$/.exec(rest);
    if (m) {
      const contexts = s.rules[decodeURIComponent(m[1] as string)] ?? [];
      return json(
        200,
        contexts.length === 0
          ? []
          : [
              {
                type: "required_status_checks",
                parameters: { required_status_checks: contexts.map((context) => ({ context })) },
              },
            ],
      );
    }

    // ── Actions
    if (rest === "/actions/runs" && req.method === "GET") {
      const runs = s.workflowRuns[url.searchParams.get("head_sha") ?? ""] ?? [];
      return json(200, { total_count: runs.length, workflow_runs: paged(runs) });
    }
    m = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest);
    if (m && req.method === "POST") {
      s.reruns.push(m[1] as string);
      return json(201, {});
    }
    m = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest);
    if (m) {
      const log = s.jobLogs[m[1] as string];
      if (log === undefined) return notFound();
      return new Response(log, { status: 200, headers: { "content-type": "text/plain" } });
    }
    return notFound();
  };

  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handle });
  fake.url = `http://127.0.0.1:${server.port}`;
  return fake;
}
