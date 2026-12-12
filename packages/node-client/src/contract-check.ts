/**
 * The contract of `/v1` as a check any host can be run against: this kodel's node today, Kodel Server once it serves the
 * same API. It reads the answers of the main scenario (the node, its projects, the inbox, the managers, a project's
 * rights, tasks, runs and sessions, a run's feed) and holds each to a schema of what the screens read from it, besides
 * the version of the API on every answer, the refusal of another version and the node's event stream.
 *
 * A schema names the fields a client relies on, with their types and the values of their enums; a host may send more
 * (an addition is no break), and the schemas do not describe what no screen reads. Each schema is held to the type
 * of `contract.ts` it stands for at compile time (`fits` below), so the two cannot drift apart without the typecheck
 * saying so. A subpath of its own (`@kodel-ai/node-client/contract-check`): the page's bundle does not carry zod.
 */
import type { RunFeedAnswer } from "@kodel-ai/run-feed";
import { z } from "zod";
import { NODE_API_HEADER, NODE_API_VERSION } from "./api-version";
import type { Fetch } from "./client";
import type {
  InboxView,
  ManagerView,
  Me,
  NodeView,
  ProjectView,
  Session,
  TasksLoad,
  WorkerView,
} from "./contract";

/** Compiles only when every value of type `T` passes for what schema `S` reads: the schema asks nothing `T` lacks. */
type Fits<T, S extends z.ZodTypeAny> = T extends z.input<S> ? true : false;
const fits = <T, S extends z.ZodTypeAny>(_schema: S, ok: Fits<T, S>): void => {
  void ok;
};

const nodeSchema = z.object({
  pid: z.number(),
  started: z.number(),
  build: z.string(),
  url: z.string(),
  mcp: z.boolean(),
  ask: z.boolean(),
  demo: z.boolean().optional(),
});
fits<NodeView, typeof nodeSchema>(nodeSchema, true);

const pauseSchema = z.object({ by: z.string(), at: z.number() });

const projectSchema = z.object({
  id: z.string().min(1),
  uuid: z.string().optional(),
  repositories: z
    .array(
      z.object({
        name: z.string(),
        clone_url: z.string().optional(),
        default_branch: z.string(),
        primary: z.boolean(),
      }),
    )
    .optional(),
  state: z.enum(["active", "idle", "off", "error", "missing"]),
  reason: z.string().optional(),
  autostart: z
    .object({
      on: z.boolean(),
      setting: z.boolean(),
      node_paused: pauseSchema.optional(),
      paused: pauseSchema.optional(),
      why: z.string().optional(),
      queue: z.array(z.string()).optional(),
    })
    .optional(),
  serving_since: z.number().optional(),
  counts: z
    .object({
      runs: z.number().optional(),
      waiting: z.number().optional(),
      agents: z.number().optional(),
    })
    .optional(),
});
fits<ProjectView, typeof projectSchema>(projectSchema, true);

const optionalFlag = z.boolean().optional();
const meSchema = z.object({
  device: z.object({ id: z.string(), name: z.string() }),
  project: z.string(),
  source: z.enum(["demo", "project"]),
  canDecide: z.boolean(),
  canComment: z.boolean(),
  canAsk: z.boolean(),
  canCommentTask: z.boolean(),
  canCreateTask: z.boolean(),
  canPublishTask: optionalFlag,
  canApproveTask: optionalFlag,
  canCancel: z.boolean(),
  canStartTask: z.boolean(),
  canStopAgent: z.boolean(),
  canRestartAgent: optionalFlag,
  canStopRun: optionalFlag,
  canLinkTask: optionalFlag,
  canAck: optionalFlag,
  canChat: z.boolean(),
  canWorkers: optionalFlag,
  canPipelines: optionalFlag,
});
fits<Me, typeof meSchema>(meSchema, true);

const inboxSchema = z.object({
  project: z.string(),
  kind: z.string(),
  run_id: z.string().optional(),
  task: z.string().optional(),
  key: z.string().optional(),
  title: z.string().optional(),
  node_slug: z.string().optional(),
  attempt: z.number().int().optional(),
  command: z.string().optional(),
  why: z.string().optional(),
});
fits<InboxView, typeof inboxSchema>(inboxSchema, true);

const taskRowSchema = z.object({
  key: z.string().min(1),
  title: z.string(),
  state: z.enum(["todo", "progress", "done"]),
  status: z.string(),
  priority: z.string().optional(),
  parent: z.string().optional(),
  runCount: z.number(),
  waitsForApproval: z.boolean().optional(),
  blockedBy: z.array(z.string()).optional(),
  changedAt: z.number().optional(),
});
const tasksSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    rows: z.array(taskRowSchema),
    more: z.boolean(),
    problems: z.number(),
    todo: z.array(taskRowSchema),
    todoCut: z.boolean(),
  }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);
fits<TasksLoad, typeof tasksSchema>(tasksSchema, true);

/** A run's card on the board: what every card reads; the rest of `Session` is read only for some runs. */
const runCardSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  pipeline: z.string(),
  status: z.enum(["waiting", "running", "failed", "done", "canceled", "unreadable"]),
  need: z.enum(["hand_edit", "pipeline_edit", "paused", "approve", "answer"]).optional(),
  activity: z.enum(["working", "agent", "quiet"]).optional(),
  step: z.string(),
  since: z.number(),
  taskKey: z.string().optional(),
});
fits<Session, typeof runCardSchema>(runCardSchema, true);

const agentFields = {
  id: z.string().min(1),
  name: z.string(),
  mode: z.literal("sdk"),
  engine: z.string().optional(),
  state: z.enum(["starting", "running", "exited", "killed", "lost", "unknown"]),
  capabilities: z.object({}),
};
const workerSchema = z.object({
  ...agentFields,
  wid: z.string().min(1),
  task: z.string().optional(),
  title: z.string(),
  branch: z.string(),
  shared: z.boolean(),
  started_at: z.number(),
  last_at: z.number(),
});
fits<WorkerView, typeof workerSchema>(workerSchema, true);
const managerSchema = z.object({
  ...agentFields,
  title: z.string(),
  started_at: z.number(),
  last_at: z.number(),
});
fits<ManagerView, typeof managerSchema>(managerSchema, true);

const nullableString = z.string().nullable();
const runFeedSchema = z.object({
  ok: z.literal(true),
  run: z.object({
    runId: z.string().min(1),
    pipelineName: z.string(),
    taskKey: z.string().optional(),
    status: z.enum(["running", "completed", "failed", "canceled"]),
    steps: z.array(
      z.object({
        slug: z.string(),
        name: z.string(),
        status: z.enum([
          "pending",
          "running",
          "waiting",
          "passed",
          "approved",
          "rejected",
          "failed",
          "skipped",
        ]),
        attempt: z.number(),
      }),
    ),
  }),
  start: z.object({}).nullable(),
  events: z.array(
    z.object({
      seq: z.number(),
      ts: z.string(),
      type: z.string(),
      task_id: nullableString,
      run_id: nullableString,
      node_slug: nullableString,
      payload: z.record(z.unknown()),
    }),
  ),
  turns: z.array(
    z.object({
      id: z.string(),
      turn_index: z.number(),
      prompt: nullableString,
      status: z.string(),
    }),
  ),
  cursor: z.string(),
});
fits<RunFeedAnswer, typeof runFeedSchema>(runFeedSchema, true);

const ok = z.object({ ok: z.literal(true) });

/** Where to check: the host's address and the way in, with the names of things there to read. */
export interface ContractTarget {
  /** The host's origin, e.g. `http://127.0.0.1:4317`. */
  baseUrl: string;
  /**
   * A paired device's credential, sent as `Authorization: Bearer`; absent where `fetch` is the way in itself (a unix
   * socket). A cookie is not a way in here: the check is no browser page.
   */
  token?: string;
  /** Defaults to the global `fetch`. */
  fetch?: Fetch;
  /** A project of the host, whose rights, tasks, runs and sessions are read. */
  project: string;
  /** A run of that project, whose feed is read; without it the feed is not checked. */
  run?: string;
  /** How long one call may take before it counts as no answer. Default 10 s. */
  timeoutMs?: number;
}

/** What does not hold: which call, and what is wrong with its answer. */
export interface ContractProblem {
  call: string;
  problem: string;
}

/** The checks, by their call: what a host that serves `/v1` answers. */
export const CONTRACT_CALLS = [
  "GET /v1/node",
  "GET /v1/projects",
  "GET /v1/inbox",
  "GET /v1/managers",
  "GET /v1/projects/{id}/me",
  "GET /v1/projects/{id}/tasks",
  "GET /v1/projects/{id}/runs",
  "GET /v1/projects/{id}/workers",
  "GET /v1/projects/{id}/runs/{run}/feed",
  "GET /v1/events",
  "GET /v2/projects",
] as const;

const pathOf = (parts: readonly string[]) => parts.map(encodeURIComponent).join("/");

/** The issues of a parse, one line each, by the path of the field. */
function issuesOf(error: z.ZodError): string[] {
  return error.issues.map(
    (i) => `${i.path.length === 0 ? "(answer)" : i.path.join(".")}: ${i.message}`,
  );
}

/**
 * Runs every check against the host and lists what does not hold; an empty list is a host that speaks this contract.
 * It only reads: nothing is created, started or decided.
 */
export async function checkContract(target: ContractTarget): Promise<ContractProblem[]> {
  const base = target.baseUrl.replace(/\/+$/, "");
  const doFetch: Fetch = target.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = target.timeoutMs ?? 10_000;
  const headers: Record<string, string> =
    target.token === undefined ? {} : { authorization: `Bearer ${target.token}` };
  const problems: ContractProblem[] = [];
  const project = `/v1/projects/${pathOf([target.project])}`;

  /**
   * One call, its answer's body read as JSON unless `stream` (then only the headers): the time limit holds until the
   * body is in, so a node that sends its headers and then nothing counts as no answer in time.
   */
  const request = async (call: string, path: string, stream = false) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const aborted = new Promise<never>((_, reject) => {
      abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    aborted.catch(() => undefined);
    try {
      const res = await Promise.race([
        doFetch(`${base}${path}`, {
          method: "GET",
          headers: { ...headers, ...(stream ? { accept: "text/event-stream" } : {}) },
          signal: abort.signal,
        }),
        aborted,
      ]);
      const version = res.headers.get(NODE_API_HEADER);
      if (version !== NODE_API_VERSION) {
        problems.push({
          call,
          problem: `${NODE_API_HEADER} is ${version === null ? "missing" : JSON.stringify(version)}, not ${NODE_API_VERSION}`,
        });
      }
      if (stream) return { res, abort, body: undefined, json: false };
      const text = await Promise.race([res.text(), aborted]).catch((e: unknown) => {
        if (abort.signal.aborted) {
          res.body?.cancel().catch(() => undefined);
          throw e;
        }
        return undefined;
      });
      let body: unknown;
      let json = text !== undefined;
      try {
        body = text === undefined ? undefined : JSON.parse(text);
      } catch {
        json = false;
      }
      return { res, abort, body, json };
    } catch (e) {
      problems.push({
        call,
        problem: abort.signal.aborted
          ? `no answer within ${timeoutMs} ms`
          : `no answer: ${e instanceof Error ? e.message : String(e)}`,
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  /** A JSON answer of `call`, held to `ok: true` and then to `schema` under `field` (the whole answer without one). */
  const read = async (call: string, path: string, schema: z.ZodTypeAny, field?: string) => {
    const got = await request(call, path);
    if (got === undefined) return;
    if (!got.json) {
      problems.push({ call, problem: `answered ${got.res.status} with no JSON` });
      return;
    }
    const body = got.body;
    if (!got.res.ok || !ok.safeParse(body).success) {
      problems.push({
        call,
        problem: `answered ${got.res.status}: ${JSON.stringify(body).slice(0, 200)}`,
      });
      return;
    }
    const value = field === undefined ? body : (body as Record<string, unknown>)[field];
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of issuesOf(parsed.error)) {
        problems.push({ call, problem: field === undefined ? issue : `${field}.${issue}` });
      }
    }
  };

  await read("GET /v1/node", "/v1/node", nodeSchema, "node");
  await read("GET /v1/projects", "/v1/projects", z.array(projectSchema), "projects");
  await read("GET /v1/inbox", "/v1/inbox", z.array(inboxSchema), "entries");
  await read("GET /v1/managers", "/v1/managers", z.array(managerSchema), "managers");
  await read("GET /v1/projects/{id}/me", `${project}/me`, meSchema);
  await read("GET /v1/projects/{id}/tasks", `${project}/tasks`, tasksSchema, "tasks");
  await read(
    "GET /v1/projects/{id}/runs",
    `${project}/runs`,
    z.object({ sessions: z.array(runCardSchema), proposals: z.number() }),
  );
  await read(
    "GET /v1/projects/{id}/workers",
    `${project}/workers`,
    z.array(workerSchema),
    "workers",
  );
  if (target.run !== undefined) {
    await read(
      "GET /v1/projects/{id}/runs/{run}/feed",
      `${project}/runs/${pathOf([target.run])}/feed`,
      runFeedSchema,
    );
  }

  // The node's stream opens as a stream; it is let go at once.
  const events = await request("GET /v1/events", "/v1/events", true);
  if (events !== undefined) {
    const type = events.res.headers.get("content-type") ?? "";
    if (events.res.status !== 200 || !type.startsWith("text/event-stream")) {
      problems.push({
        call: "GET /v1/events",
        problem: `answered ${events.res.status} as ${type || "no content type"}, not a stream`,
      });
    }
    events.abort.abort();
    await events.res.body?.cancel().catch(() => undefined);
  }

  // Another version of the API is refused by name.
  const other = await request("GET /v2/projects", "/v2/projects");
  if (other !== undefined) {
    const body = (other.json ? other.body : undefined) as { code?: unknown } | null | undefined;
    if (other.res.status !== 404 || body?.code !== "unknown_api_version") {
      problems.push({
        call: "GET /v2/projects",
        problem: `answered ${other.res.status} ${JSON.stringify(body?.code)}, not 404 unknown_api_version`,
      });
    }
  }
  return problems;
}
