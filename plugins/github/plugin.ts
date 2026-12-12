/**
 * The GitHub plugin bundled with kodel (`from: builtin:github`). It serves two surfaces:
 *
 * - `tasks`: the issues of the project's own repository (the GitHub remote of its checkout, `origin` first) as a
 *   task source. Open, In progress (the label `in progress`), Closed and Not planned; labels are the task's labels;
 *   the runs of a task are kept as marked comments.
 * - `code`: the code host contract (pull requests, their checks, a merge of exactly the approved commit).
 *
 * It asks the node for its GitHub sign-in at every request (`host.credentials.get("github")`), so a person who signs
 * in again is seen at once, and keeps no token. Plain erasable TypeScript, no imports: Node runs it as it is.
 */
import type {
  CheckRun,
  NewPullRequest,
  PullRequest,
  RepoRef,
} from "../../packages/pipeline-core/src/code";
import type { KodelPlugin, PluginHost } from "../../packages/pipeline-core/src/plugins";
import type {
  CallOptions,
  NewTask,
  StatusInfo,
  Task,
  TaskFilter,
  TaskPatch,
  TaskSchema,
  TaskSummary,
} from "../../packages/pipeline-core/src/tasks";

const DEFAULT_API = "https://api.github.com";
const PROGRESS_LABEL = "in progress";
const LOG_TAIL = 64 * 1024;
const MAX_PAGES = 10;
const MAX_LOGS = 10;
const COMMENTS_SHOWN = 20;
const RUN_MARK = /^<!-- kodel:run ([A-Za-z0-9_-]{1,64}) -->/;

const STATUSES: StatusInfo[] = [
  { name: "Open", state: "todo", description: "an open issue" },
  {
    name: "In progress",
    state: "progress",
    description: `an open issue with the label "${PROGRESS_LABEL}"`,
  },
  { name: "Closed", state: "done", description: "closed as completed" },
  { name: "Not planned", state: "done", description: "closed as not planned" },
];

type Json = Record<string, unknown>;
type Surface = "TASK" | "CODE";

class PluginError extends Error {
  code: string | undefined;
  details: Record<string, unknown> | undefined;
  constructor(code: string | undefined, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The host and the `owner/name` of a remote url on `webHost`, or undefined. */
function repoOf(url: string, webHost: string): RepoRef | undefined {
  const text = url.trim();
  const full = /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?([a-zA-Z0-9.-]+)(?::\d+)?\/([^\s]+)$/.exec(
    text,
  );
  const scp = /^(?:[^@/\s]+@)?([a-zA-Z0-9.-]+):(?!\/\/)([^\s]+)$/.exec(text);
  const m = full ?? scp;
  if (!m) return undefined;
  const host = (m[1] as string).toLowerCase();
  if (host !== webHost.toLowerCase()) return undefined;
  const parts = (m[2] as string)
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/");
  if (parts.length !== 2) return undefined;
  const [owner, name] = parts as [string, string];
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) return undefined;
  if (owner === "." || owner === ".." || name === "." || name === "..") return undefined;
  return { host, owner, name };
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

interface Reply {
  status: number;
  headers: Headers;
  body: unknown;
}

/** GitHub's REST and GraphQL API with the node's live sign-in. */
class GitHub {
  readonly api: string;
  readonly webHost: string;
  private readonly host: PluginHost;

  // No parameter properties: Node strips types only, it does not transform.
  constructor(host: PluginHost) {
    this.host = host;
    const o = host.options as { api_url?: string; web_host?: string };
    // The node's sign-in goes in every request: an API given in the options (trusted by the person with the source)
    // is reached over https only. The variable is set by kodel for its own tests (a fake GitHub).
    if (o.api_url && !/^https:\/\/[^/\s]/i.test(o.api_url)) {
      throw new PluginError(
        "PLUGIN_INVALID",
        `api_url must be an https address (the node's GitHub sign-in is sent there): ${o.api_url}`,
      );
    }
    this.api = (o.api_url || process.env.KODEL_GITHUB_API || DEFAULT_API).replace(/\/+$/, "");
    this.webHost = (o.web_host || "github.com").toLowerCase();
  }

  get graphqlUrl(): string {
    // api.github.com/graphql; a GitHub Enterprise server has it at /api/graphql beside /api/v3.
    return /\/api\/v3$/.test(this.api)
      ? this.api.replace(/\/v3$/, "/graphql")
      : `${this.api}/graphql`;
  }

  async token(surface: Surface): Promise<string> {
    const token = await this.host.credentials.get("github");
    if (!token) {
      throw new PluginError(
        `${surface}_AUTH_FAILED`,
        "the node is not signed in to GitHub: connect GitHub on the node",
      );
    }
    return token;
  }

  async request(
    surface: Surface,
    method: string,
    path: string,
    o: CallOptions,
    body?: unknown,
    accept = "application/vnd.github+json",
  ): Promise<Reply> {
    const url = path.startsWith("/") ? `${this.api}${path}` : path;
    // Only the API's own host: the sign-in is never sent to an address an answer named.
    const api = originOf(this.api);
    if (!path.startsWith("/") && (api === undefined || originOf(url) !== api)) {
      throw new PluginError(undefined, `${path.split("?")[0]} is not an address of the GitHub API`);
    }
    const token = await this.token(surface);
    let res: Response;
    try {
      res = await this.host.fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept,
          "x-github-api-version": "2022-11-28",
          "user-agent": "kodel",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: o.signal,
      });
    } catch (e) {
      throw new PluginError(undefined, `GitHub cannot be reached: ${(e as Error).message}`);
    }
    const text = await res.text();
    let parsed: unknown = text;
    if ((res.headers.get("content-type") ?? "").includes("json") && text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, headers: res.headers, body: parsed };
  }

  /** The reply, or the error that says what went wrong; `allow` lists statuses the caller reads itself. */
  async call(
    surface: Surface,
    method: string,
    path: string,
    o: CallOptions,
    body?: unknown,
    allow: number[] = [],
  ): Promise<Reply> {
    const r = await this.request(surface, method, path, o, body);
    if ((r.status >= 200 && r.status < 300) || allow.includes(r.status)) return r;
    throw this.failure(surface, method, path, r);
  }

  failure(surface: Surface, method: string, path: string, r: Reply): PluginError {
    const said = isRecord(r.body) && typeof r.body.message === "string" ? r.body.message : "";
    const what = `GitHub answered ${r.status} to ${method} ${path.split("?")[0]}${said ? `: ${said}` : ""}`;
    if (r.status === 401) {
      return new PluginError(
        `${surface}_AUTH_FAILED`,
        `${what}; the node's GitHub sign-in is not accepted: connect GitHub again`,
      );
    }
    const remaining = r.headers.get("x-ratelimit-remaining");
    if (r.status === 429 || (r.status === 403 && (remaining === "0" || /rate limit/i.test(said)))) {
      const after = Number(r.headers.get("retry-after"));
      const reset = Number(r.headers.get("x-ratelimit-reset"));
      const retry =
        Number.isFinite(after) && after > 0
          ? after
          : Number.isFinite(reset) && reset > 0
            ? Math.max(1, Math.ceil(reset - Date.now() / 1000))
            : 60;
      return new PluginError(`${surface}_RATE_LIMITED`, what, { retry_after_s: retry });
    }
    if (r.status === 404 && surface === "CODE") return new PluginError("CODE_NOT_FOUND", what);
    return new PluginError(undefined, what);
  }

  /** The login of the node's sign-in (asked at each use, like the token). */
  async login(surface: Surface, o: CallOptions): Promise<string> {
    const r = await this.call(surface, "GET", "/user", o);
    const login = isRecord(r.body) ? str(r.body.login) : undefined;
    if (!login) throw new PluginError(undefined, "GitHub did not say whose the sign-in is");
    return login;
  }

  /** Every item of a listing, page by page (100 each), at most `MAX_PAGES` pages. */
  async pages(
    surface: Surface,
    path: string,
    o: CallOptions,
    pick: (body: unknown) => unknown[] = (b) => (Array.isArray(b) ? b : []),
  ): Promise<{ items: unknown[]; truncated: boolean }> {
    const items: unknown[] = [];
    const join = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const r = await this.call(surface, "GET", `${path}${join}per_page=100&page=${page}`, o);
      const got = pick(r.body);
      items.push(...got);
      if (got.length < 100) return { items, truncated: false };
    }
    return { items, truncated: true };
  }
}

// ── tasks: the issues of the project's repository ───────────────────────────

class IssueTracker {
  private readonly prefix: string;
  private readonly gh: GitHub;
  private readonly host: PluginHost;

  constructor(gh: GitHub, host: PluginHost) {
    this.gh = gh;
    this.host = host;
    this.prefix = (host.prefix ?? "GH").toUpperCase();
  }

  private repo(): RepoRef {
    for (const r of this.host.project.repos) {
      const repo = repoOf(r.url, this.gh.webHost);
      if (repo) return repo;
    }
    throw new PluginError(
      "TASK_ADAPTER_FAILED",
      `the project has no ${this.gh.webHost} remote: its issues cannot be read`,
    );
  }

  private base(): string {
    const r = this.repo();
    return `/repos/${r.owner}/${r.name}`;
  }

  private numberOf(key: string): number | undefined {
    const m = new RegExp(`^${this.prefix}-(\\d{1,9})$`, "i").exec(key.trim());
    if (!m) return undefined;
    const n = Number(m[1]);
    return n > 0 ? n : undefined;
  }

  private keyOf(n: number): string {
    return `${this.prefix}-${n}`;
  }

  async resolveKey(input: string): Promise<string | undefined> {
    const text = input.trim();
    if (text === "") return undefined;
    const n = this.numberOf(text);
    if (n !== undefined) return this.keyOf(n);
    const hash = /^#(\d{1,9})$/.exec(text);
    if (hash && Number(hash[1]) > 0) return this.keyOf(Number(hash[1]));
    const url =
      /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/issues\/(\d{1,9})\/?(?:[#?].*)?$/.exec(text);
    if (url) {
      let repo: RepoRef | undefined;
      try {
        repo = this.repo();
      } catch {
        return undefined;
      }
      if (
        (url[1] as string).toLowerCase() === this.gh.webHost &&
        (url[2] as string).toLowerCase() === repo.owner.toLowerCase() &&
        (url[3] as string).toLowerCase() === repo.name.toLowerCase() &&
        Number(url[4]) > 0
      ) {
        return this.keyOf(Number(url[4]));
      }
    }
    return undefined;
  }

  async schema(): Promise<TaskSchema> {
    return { statuses: STATUSES.map((s) => ({ ...s })), fields: [] };
  }

  private statusOf(issue: Json): StatusInfo {
    if (issue.state === "closed") {
      return (issue.state_reason === "not_planned" ? STATUSES[3] : STATUSES[2]) as StatusInfo;
    }
    return (labelsOf(issue).includes(PROGRESS_LABEL) ? STATUSES[1] : STATUSES[0]) as StatusInfo;
  }

  private summary(issue: Json): TaskSummary & { labels: string[] } {
    const status = this.statusOf(issue);
    const s: TaskSummary & { labels: string[] } = {
      key: this.keyOf(issue.number as number),
      title: str(issue.title) ?? "",
      status: status.name,
      state: status.state,
      labels: labelsOf(issue).filter((l) => l !== PROGRESS_LABEL),
    };
    const url = str(issue.html_url);
    if (url) s.url = url;
    const created = str(issue.created_at);
    if (created) s.created_at = created;
    const updated = str(issue.updated_at);
    if (updated) s.updated_at = updated;
    return s;
  }

  /** The issue of a number, or undefined when there is none (a pull request is not an issue). */
  private async issue(n: number, o: CallOptions): Promise<Json | undefined> {
    const r = await this.gh.call(
      "TASK",
      "GET",
      `${this.base()}/issues/${n}`,
      o,
      undefined,
      [404, 410],
    );
    if (r.status !== 200 || !isRecord(r.body) || r.body.pull_request !== undefined)
      return undefined;
    return r.body;
  }

  private async task(issue: Json, o: CallOptions): Promise<Task & { labels: string[] }> {
    const n = issue.number as number;
    const { items } = await this.gh.pages("TASK", `${this.base()}/issues/${n}/comments`, o);
    const marks: { run: string; by: string | undefined }[] = [];
    const comments: { text: string; at: string; by?: string }[] = [];
    for (const c of items) {
      if (!isRecord(c)) continue;
      const text = str(c.body) ?? "";
      const by = isRecord(c.user) ? str(c.user.login) : undefined;
      const run = RUN_MARK.exec(text);
      if (run) {
        marks.push({ run: run[1] as string, by });
        continue;
      }
      comments.push({ text, at: str(c.created_at) ?? "", ...(by ? { by } : {}) });
    }
    // A mark is the node's only when the node's sign-in wrote it: anyone may comment on an issue.
    const me = marks.length > 0 ? (await this.gh.login("TASK", o)).toLowerCase() : "";
    const runs: string[] = [];
    for (const m of marks) {
      if (m.by?.toLowerCase() === me && !runs.includes(m.run)) runs.push(m.run);
    }
    const s = this.summary(issue);
    const task: Task & { labels: string[] } = {
      key: s.key,
      title: s.title,
      status: s.status,
      state: s.state,
      runs,
      labels: s.labels,
      created_at: str(issue.created_at) ?? new Date(0).toISOString(),
      updated_at: str(issue.updated_at) ?? str(issue.created_at) ?? new Date(0).toISOString(),
    };
    const body = str(issue.body);
    if (body) task.body = body;
    if (s.url) task.url = s.url;
    const shown = comments.slice(-COMMENTS_SHOWN);
    if (shown.length > 0) {
      task.comments = shown;
      task.comment = shown[shown.length - 1]?.text;
      if (comments.length > shown.length) task.comments_truncated = true;
    }
    return task;
  }

  private refuseUnsupported(input: NewTask | TaskPatch): void {
    if (input.priority !== undefined) {
      throw new PluginError(
        "INVALID_TASK",
        "GitHub issues have no priorities here; leave priority out",
      );
    }
    if (input.type !== undefined) {
      throw new PluginError("INVALID_TASK", "GitHub issues have no types here; leave type out");
    }
    if (input.fields !== undefined && Object.keys(input.fields).length > 0) {
      throw new PluginError("TASK_UNSUPPORTED", "GitHub issues have no fields here");
    }
    if (input.parent !== undefined) {
      throw new PluginError("TASK_UNSUPPORTED", "GitHub issues have no subtasks here");
    }
    if (input.depends_on !== undefined || input.conflicts_with !== undefined) {
      throw new PluginError("TASK_UNSUPPORTED", "GitHub issues have no links here");
    }
  }

  private async comment(n: number, text: string, o: CallOptions): Promise<void> {
    await this.gh.call("TASK", "POST", `${this.base()}/issues/${n}/comments`, o, { body: text });
  }

  private async addRun(n: number, run: string, known: string[], o: CallOptions): Promise<void> {
    if (known.includes(run) || !/^[A-Za-z0-9_-]{1,64}$/.test(run)) return;
    await this.comment(n, `<!-- kodel:run ${run} -->\nKodel run \`${run}\``, o);
  }

  async create(input: NewTask, o: CallOptions): Promise<Task> {
    this.refuseUnsupported(input);
    const r = await this.gh.call("TASK", "POST", `${this.base()}/issues`, o, {
      title: input.title,
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.labels === undefined ? {} : { labels: ownLabels(input.labels) }),
    });
    const n = (r.body as Json).number as number;
    if (input.comment !== undefined) await this.comment(n, input.comment, o);
    if (input.run !== undefined) await this.addRun(n, input.run, [], o);
    const issue = await this.issue(n, o);
    if (!issue) throw new PluginError(undefined, `GitHub did not keep the issue #${n}`);
    return this.task(issue, o);
  }

  async get(key: string, o: CallOptions) {
    const n = this.numberOf(key);
    if (n === undefined) return undefined;
    const issue = await this.issue(n, o);
    if (!issue) return undefined;
    return { task: await this.task(issue, o), subtasks: [] };
  }

  async list(filter: TaskFilter, o: CallOptions) {
    const states = new Set(filter.state);
    const open = states.has("todo") || states.has("progress");
    const closed = states.has("done");
    // A run or a parent cannot be searched here (runs: attach, no subtasks): nothing matches them.
    if (
      (!open && !closed) ||
      filter.run !== undefined ||
      filter.parent !== undefined ||
      filter.priority !== undefined
    ) {
      return { tasks: [], truncated: false, problems: [] };
    }
    const state = open && closed ? "all" : open ? "open" : "closed";
    // Newest first, so a repository past the limit keeps its newest issues; listed oldest first.
    const { items, truncated } = await this.gh.pages(
      "TASK",
      `${this.base()}/issues?state=${state}&sort=created&direction=desc`,
      o,
    );
    const all = items
      .filter(
        (i): i is Json =>
          isRecord(i) && i.pull_request === undefined && typeof i.number === "number",
      )
      .sort((a, b) => (a.number as number) - (b.number as number))
      .map((i) => this.summary(i))
      .filter(
        (s) =>
          states.has(s.state) &&
          (filter.status === undefined || s.status === filter.status) &&
          (filter.label === undefined || s.labels.includes(filter.label)),
      );
    const start =
      filter.cursor !== undefined && /^\d{1,6}$/.test(filter.cursor) ? Number(filter.cursor) : 0;
    const tasks = all.slice(start, start + filter.limit);
    const end = start + tasks.length;
    return {
      tasks,
      ...(end < all.length ? { next: String(end) } : {}),
      truncated,
      problems: truncated
        ? [{ message: `only the newest ${MAX_PAGES * 100} issues of the repository are read` }]
        : [],
    };
  }

  async update(key: string, patch: TaskPatch, o: CallOptions) {
    const n = this.numberOf(key);
    if (n === undefined) return undefined;
    const issue = await this.issue(n, o);
    if (!issue) return undefined;
    this.refuseUnsupported(patch);
    const change: Json = {};
    if (patch.title !== undefined) change.title = patch.title;
    if (patch.body !== undefined) change.body = patch.body;
    for (const name of patch.clear ?? []) {
      if (name === "body") change.body = "";
      else throw new PluginError("TASK_UNSUPPORTED", `GitHub issues have no ${name} to clear here`);
    }
    // The labels the task keeps besides the status's own (`in progress`), which only the status sets.
    const kept = patch.labels === undefined ? undefined : ownLabels(patch.labels);
    if (kept !== undefined) {
      change.labels = labelsOf(issue).includes(PROGRESS_LABEL) ? [...kept, PROGRESS_LABEL] : kept;
    }
    if (patch.status !== undefined) {
      const status = STATUSES.find((s) => s.name.toLowerCase() === patch.status?.toLowerCase());
      if (!status) {
        throw new PluginError(
          "INVALID_TASK",
          `"${patch.status}" is not a status of GitHub issues: ${STATUSES.map((s) => s.name).join(", ")}`,
        );
      }
      const labels = kept ?? labelsOf(issue).filter((l) => l !== PROGRESS_LABEL);
      if (status.name === "In progress") labels.push(PROGRESS_LABEL);
      change.labels = labels;
      if (status.state === "done") {
        change.state = "closed";
        change.state_reason = status.name === "Not planned" ? "not_planned" : "completed";
      } else {
        change.state = "open";
      }
    }
    if (Object.keys(change).length > 0) {
      await this.gh.call("TASK", "PATCH", `${this.base()}/issues/${n}`, o, change);
    }
    if (patch.comment !== undefined) await this.comment(n, patch.comment, o);
    if (patch.add_run !== undefined) {
      const now = await this.task(issue, o);
      await this.addRun(n, patch.add_run, now.runs, o);
    }
    const after = await this.issue(n, o);
    if (!after) return undefined;
    return { task: await this.task(after, o) };
  }

  async verify(o: CallOptions) {
    let repo: RepoRef;
    try {
      repo = this.repo();
    } catch (e) {
      return [{ message: (e as Error).message }];
    }
    try {
      const r = await this.gh.call(
        "TASK",
        "GET",
        `/repos/${repo.owner}/${repo.name}`,
        o,
        undefined,
        [404],
      );
      if (r.status === 404) {
        return [
          {
            message: `${repo.owner}/${repo.name} is not found, or the node's GitHub sign-in cannot see it`,
          },
        ];
      }
      if (isRecord(r.body) && r.body.has_issues === false) {
        return [{ message: `${repo.owner}/${repo.name} has its issues turned off` }];
      }
      return [];
    } catch (e) {
      return [{ message: (e as Error).message }];
    }
  }
}

/** The labels a caller gives, without the one the status keeps. */
const ownLabels = (labels: string[]): string[] => labels.filter((l) => l !== PROGRESS_LABEL);

const labelsOf = (issue: Json): string[] =>
  (Array.isArray(issue.labels) ? issue.labels : [])
    .map((l) => (typeof l === "string" ? l : isRecord(l) ? str(l.name) : undefined))
    .filter((l): l is string => l !== undefined);

// ── code: pull requests, checks, merges ─────────────────────────────────────

const CONCLUSIONS = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
]);

class CodeHost {
  private readonly gh: GitHub;

  constructor(gh: GitHub) {
    this.gh = gh;
  }

  private base(repo: RepoRef): string {
    if (!isRecord(repo) || typeof repo.owner !== "string" || typeof repo.name !== "string") {
      throw new PluginError(undefined, "a repository is {host, owner, name}");
    }
    return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  }

  private pr(p: Json): PullRequest {
    const head = isRecord(p.head) ? p.head : {};
    const base = isRecord(p.base) ? p.base : {};
    const merged = p.merged === true || typeof p.merged_at === "string";
    const pr: PullRequest = {
      number: p.number as number,
      url: str(p.html_url) ?? "",
      head_sha: str(head.sha) ?? "",
      head_ref: str(head.ref) ?? "",
      base_ref: str(base.ref) ?? "",
      draft: p.draft === true,
      state: merged ? "merged" : p.state === "closed" ? "closed" : "open",
      mergeable: typeof p.mergeable === "boolean" ? p.mergeable : null,
    };
    const sha = str(p.merge_commit_sha);
    if (merged && sha) pr.merged_sha = sha;
    return pr;
  }

  async resolveRepo(remoteUrl: string): Promise<RepoRef | undefined> {
    return repoOf(remoteUrl, this.gh.webHost);
  }

  async defaultBranch(repo: RepoRef, o: CallOptions): Promise<string> {
    const r = await this.gh.call("CODE", "GET", this.base(repo), o);
    const branch = isRecord(r.body) ? str(r.body.default_branch) : undefined;
    if (!branch) throw new PluginError(undefined, "GitHub named no default branch");
    return branch;
  }

  async findPr(repo: RepoRef, headRef: string, o: CallOptions): Promise<PullRequest | undefined> {
    const head = encodeURIComponent(`${repo.owner}:${headRef}`);
    const r = await this.gh.call(
      "CODE",
      "GET",
      `${this.base(repo)}/pulls?state=open&head=${head}`,
      o,
    );
    const first = Array.isArray(r.body) ? r.body.find(isRecord) : undefined;
    return first ? this.pr(first) : undefined;
  }

  async openPr(repo: RepoRef, input: NewPullRequest, o: CallOptions): Promise<PullRequest> {
    const r = await this.gh.call(
      "CODE",
      "POST",
      `${this.base(repo)}/pulls`,
      o,
      {
        title: input.title,
        body: input.body,
        head: input.head_ref,
        base: input.base_ref,
        draft: input.draft,
      },
      [422],
    );
    if (r.status === 422) {
      // One pull request per branch: a second open finds the first, if it goes where this one would.
      const existing = await this.findPr(repo, input.head_ref, o);
      if (existing && existing.base_ref === input.base_ref) return existing;
      const failure = this.gh.failure("CODE", "POST", `${this.base(repo)}/pulls`, r);
      if (existing) {
        failure.message = `${failure.message}; the open pull request #${existing.number} of ${input.head_ref} goes into ${existing.base_ref}, not ${input.base_ref}`;
      }
      throw failure;
    }
    return this.pr(r.body as Json);
  }

  async getPr(repo: RepoRef, number: number, o: CallOptions): Promise<PullRequest | undefined> {
    const r = await this.gh.call(
      "CODE",
      "GET",
      `${this.base(repo)}/pulls/${number}`,
      o,
      undefined,
      [404],
    );
    return r.status === 404 ? undefined : this.pr(r.body as Json);
  }

  /** The names of the checks a branch requires, from its protection and its rulesets; undefined when not readable. */
  private async required(
    repo: RepoRef,
    branch: string,
    o: CallOptions,
  ): Promise<Set<string> | undefined> {
    const names = new Set<string>();
    const b = encodeURIComponent(branch);
    const protection = await this.gh.call(
      "CODE",
      "GET",
      `${this.base(repo)}/branches/${b}/protection/required_status_checks`,
      o,
      undefined,
      [403, 404],
    );
    // 404: the branch is not protected (or the token cannot see protection: then the rules below say so too).
    if (protection.status === 403) return undefined;
    if (protection.status === 200 && isRecord(protection.body)) {
      for (const c of Array.isArray(protection.body.contexts) ? protection.body.contexts : []) {
        if (typeof c === "string") names.add(c);
      }
      for (const c of Array.isArray(protection.body.checks) ? protection.body.checks : []) {
        if (isRecord(c) && typeof c.context === "string") names.add(c.context);
      }
    }
    const rules = await this.gh.call(
      "CODE",
      "GET",
      `${this.base(repo)}/rules/branches/${b}`,
      o,
      undefined,
      [403, 404],
    );
    // 404: no rules apply to the branch (or none can be read where none exist); protection still holds.
    if (rules.status === 404) return names;
    if (rules.status !== 200) return undefined;
    for (const rule of Array.isArray(rules.body) ? rules.body : []) {
      if (!isRecord(rule) || rule.type !== "required_status_checks" || !isRecord(rule.parameters))
        continue;
      const list = rule.parameters.required_status_checks;
      for (const c of Array.isArray(list) ? list : []) {
        if (isRecord(c) && typeof c.context === "string") names.add(c.context);
      }
    }
    return names;
  }

  /** The base branch of the pull request of a commit, else the repository's default branch. */
  private async branchOf(repo: RepoRef, sha: string, o: CallOptions): Promise<string> {
    const r = await this.gh.call(
      "CODE",
      "GET",
      `${this.base(repo)}/commits/${sha}/pulls`,
      o,
      undefined,
      [404, 422],
    );
    const pr = Array.isArray(r.body) ? r.body.find(isRecord) : undefined;
    const base = pr && isRecord(pr.base) ? str(pr.base.ref) : undefined;
    return base ?? (await this.defaultBranch(repo, o));
  }

  private async runs(repo: RepoRef, sha: string, o: CallOptions): Promise<Json[]> {
    const { items } = await this.gh.pages(
      "CODE",
      `${this.base(repo)}/commits/${sha}/check-runs`,
      o,
      (b) => (isRecord(b) && Array.isArray(b.check_runs) ? b.check_runs : []),
    );
    return items.filter(isRecord);
  }

  /** Every status of a commit, page by page: a failing one past the first page counts like the others. */
  private async statuses(repo: RepoRef, sha: string, o: CallOptions): Promise<Json[]> {
    const out: Json[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const r = await this.gh.call(
        "CODE",
        "GET",
        `${this.base(repo)}/commits/${sha}/status?per_page=100&page=${page}`,
        o,
        undefined,
        [404],
      );
      if (r.status !== 200 || !isRecord(r.body) || !Array.isArray(r.body.statuses)) break;
      out.push(...r.body.statuses.filter(isRecord));
      if (r.body.statuses.length < 100) break;
    }
    return out;
  }

  async checks(repo: RepoRef, sha: string, o: CallOptions) {
    checkSha(sha);
    const required = await this.required(repo, await this.branchOf(repo, sha, o), o);
    const checks: CheckRun[] = [];
    for (const run of await this.runs(repo, sha, o)) {
      const name = str(run.name) ?? "";
      const status =
        run.status === "completed"
          ? "completed"
          : run.status === "in_progress"
            ? "in_progress"
            : "queued";
      const c: CheckRun = {
        id: `run:${String(run.id)}`,
        name,
        status,
        required: required?.has(name) ?? false,
      };
      const conclusion = str(run.conclusion);
      if (status === "completed" && conclusion && CONCLUSIONS.has(conclusion)) {
        c.conclusion = conclusion as CheckRun["conclusion"];
      }
      const url = str(run.html_url) ?? str(run.details_url);
      if (url) c.url = url;
      checks.push(c);
    }
    for (const s of await this.statuses(repo, sha, o)) {
      const name = str(s.context) ?? "";
      const state = str(s.state);
      const c: CheckRun = {
        id: `status:${String(s.id)}`,
        name,
        status: state === "pending" ? "in_progress" : "completed",
        required: required?.has(name) ?? false,
      };
      if (state === "success") c.conclusion = "success";
      else if (state === "failure" || state === "error") c.conclusion = "failure";
      const url = str(s.target_url);
      if (url) c.url = url;
      checks.push(c);
    }
    // A required check that has not reported yet is waited for, not passed over.
    for (const name of required ?? []) {
      if (!checks.some((c) => c.name === name)) {
        checks.push({ id: `required:${name}`, name, status: "queued", required: true });
      }
    }
    return { checks, required_known: required !== undefined };
  }

  async failedLogs(repo: RepoRef, sha: string, o: CallOptions) {
    checkSha(sha);
    const out: { name: string; url?: string; log: string }[] = [];
    for (const run of await this.runs(repo, sha, o)) {
      if (out.length >= MAX_LOGS) break;
      if (run.conclusion !== "failure" && run.conclusion !== "timed_out") continue;
      const name = str(run.name) ?? "";
      const url = str(run.html_url);
      let log = "";
      const app = isRecord(run.app) ? str(run.app.slug) : undefined;
      if (app === "github-actions") {
        // A check run of Actions is its job: the job's log is plain text behind a redirect.
        const r = await this.gh.request(
          "CODE",
          "GET",
          `${this.base(repo)}/actions/jobs/${String(run.id)}/logs`,
          o,
        );
        if (r.status === 200 && typeof r.body === "string") log = r.body;
      }
      if (log === "") {
        const output = isRecord(run.output) ? run.output : {};
        log = [str(output.title), str(output.summary), str(output.text)]
          .filter(Boolean)
          .join("\n\n");
      }
      if (log.length > LOG_TAIL) log = log.slice(-LOG_TAIL);
      out.push(url ? { name, url, log } : { name, log });
    }
    for (const s of await this.statuses(repo, sha, o)) {
      if (out.length >= MAX_LOGS) break;
      if (s.state !== "failure" && s.state !== "error") continue;
      const url = str(s.target_url);
      const log = str(s.description) ?? "";
      out.push(
        url ? { name: str(s.context) ?? "", url, log } : { name: str(s.context) ?? "", log },
      );
    }
    return out;
  }

  async rerunFailed(repo: RepoRef, sha: string, o: CallOptions) {
    checkSha(sha);
    const { items } = await this.gh.pages(
      "CODE",
      `${this.base(repo)}/actions/runs?head_sha=${sha}`,
      o,
      (b) => (isRecord(b) && Array.isArray(b.workflow_runs) ? b.workflow_runs : []),
    );
    let rerun = 0;
    for (const run of items.filter(isRecord)) {
      if (run.status !== "completed") continue;
      if (
        run.conclusion !== "failure" &&
        run.conclusion !== "timed_out" &&
        run.conclusion !== "cancelled"
      )
        continue;
      await this.gh.call(
        "CODE",
        "POST",
        `${this.base(repo)}/actions/runs/${String(run.id)}/rerun-failed-jobs`,
        o,
        {},
      );
      rerun += 1;
    }
    return { rerun };
  }

  async ready(repo: RepoRef, number: number, o: CallOptions): Promise<PullRequest> {
    const r = await this.gh.call("CODE", "GET", `${this.base(repo)}/pulls/${number}`, o);
    const p = r.body as Json;
    if (p.draft !== true) return this.pr(p);
    // REST cannot mark a pull request ready; GraphQL can.
    const g = await this.gh.call("CODE", "POST", this.gh.graphqlUrl, o, {
      query:
        "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }",
      variables: { id: p.node_id },
    });
    if (isRecord(g.body) && Array.isArray(g.body.errors) && g.body.errors.length > 0) {
      const first = g.body.errors[0];
      throw new PluginError(
        undefined,
        `GitHub did not mark #${number} ready: ${isRecord(first) ? str(first.message) : ""}`,
      );
    }
    const after = await this.gh.call("CODE", "GET", `${this.base(repo)}/pulls/${number}`, o);
    return this.pr(after.body as Json);
  }

  async merge(
    repo: RepoRef,
    number: number,
    input: { expect_head_sha: string; method: "merge" | "squash" | "rebase" },
    o: CallOptions,
  ) {
    checkSha(input.expect_head_sha);
    const now = this.pr(
      (await this.gh.call("CODE", "GET", `${this.base(repo)}/pulls/${number}`, o)).body as Json,
    );
    if (now.head_sha !== input.expect_head_sha) {
      return {
        merged: false as const,
        reason: "head_moved" as const,
        message: `the head of #${number} is ${now.head_sha.slice(0, 12)}, not the approved ${input.expect_head_sha.slice(0, 12)}`,
      };
    }
    if (now.state === "merged" && now.merged_sha)
      return { merged: true as const, sha: now.merged_sha };
    if (now.state === "closed") {
      return {
        merged: false as const,
        reason: "refused" as const,
        message: `#${number} is closed`,
      };
    }
    const r = await this.gh.call(
      "CODE",
      "PUT",
      `${this.base(repo)}/pulls/${number}/merge`,
      o,
      { sha: input.expect_head_sha, merge_method: input.method },
      [405, 409, 422, 403],
    );
    const said =
      isRecord(r.body) && typeof r.body.message === "string"
        ? r.body.message
        : `GitHub answered ${r.status}`;
    if (
      r.status === 200 &&
      isRecord(r.body) &&
      r.body.merged === true &&
      typeof r.body.sha === "string"
    ) {
      return { merged: true as const, sha: r.body.sha };
    }
    if (r.status === 409)
      return { merged: false as const, reason: "head_moved" as const, message: said };
    if (r.status === 405)
      return { merged: false as const, reason: "not_mergeable" as const, message: said };
    if (r.status === 403 && /rate limit/i.test(said))
      throw this.gh.failure("CODE", "PUT", "merge", r);
    return { merged: false as const, reason: "refused" as const, message: said };
  }
}

function checkSha(sha: string): void {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new PluginError(undefined, `${JSON.stringify(sha)} is not a full commit sha`);
  }
}

export default {
  setup(host) {
    const gh = new GitHub(host);
    host.tasks.provide(new IssueTracker(gh, host));
    host.code.provide(new CodeHost(gh));
  },
} satisfies KodelPlugin;
