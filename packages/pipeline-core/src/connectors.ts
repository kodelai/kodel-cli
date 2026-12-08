/**
 * MCP connectors (TASK-YX58): the outside MCP servers a run's agent and the node's manager may call, and the rules
 * that decide which tools of them a step gets. Pure: the schema of the `mcp` blocks of a pipeline, the rule that
 * merges a step's block with the pipeline's, tool masks, the evaluation of access from the facts a source gives, the
 * record of one call, and the `ConnectorSource` contract a source of connectors implements (the local catalog of
 * the node in `@kodel-ai/local`, Kodel Server later). No I/O here.
 *
 * A pipeline only asks: what a step gets is its request, within what the person granted the project, within the
 * tools the person approved in the catalog. A pipeline lives in the repository and an agent can propose one, so it
 * can never grant anything itself.
 */
import { z } from "zod";
import type { ErrorCode } from "./errors";
import { KodelError } from "./errors";
import type { CallOptions } from "./tasks";

// ── names and masks ─────────────────────────────────────────────────────────

/** A connector's id: also the name of its MCP server for the engines (`mcp__<id>__<tool>` in claude). */
export const CONNECTOR_ID = /^[a-z][a-z0-9-]{1,30}$/;

/** Ids a connector cannot take: the name of kodel's own server. */
export const RESERVED_CONNECTOR_IDS: ReadonlySet<string> = new Set(["kodel"]);

/** A tool mask: a tool's name, where `*` stands for any run of characters (no other pattern syntax). */
export const TOOL_MASK = /^[A-Za-z0-9_.*-]{1,128}$/;

/** The longest tool name an engine takes, prefix included (claude: `mcp__<server>__<tool>`). */
export const ENGINE_TOOL_NAME_MAX = 64;

export const MAX_CONNECTORS_PER_BLOCK = 64;
export const MAX_MASKS_PER_CONNECTOR = 64;

/** Whether `tool` matches `mask`: `*` is any run of characters, everything else is literal and case-sensitive. */
export function matchesMask(mask: string, tool: string): boolean {
  const parts = mask.split("*");
  if (parts.length === 1) return mask === tool;
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (!tool.startsWith(first) || tool.length < first.length + last.length) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = tool.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return tool.endsWith(last) && tool.length - last.length >= at;
}

/** The tools of `tools` that one of `masks` matches; `undefined` masks match every tool. Order kept. */
export function filterTools(
  tools: readonly string[],
  masks: readonly string[] | undefined,
): string[] {
  if (masks === undefined) return [...tools];
  return tools.filter((tool) => masks.some((mask) => matchesMask(mask, tool)));
}

/** Between a connector's id and its tool in the name kodel's server serves it under: `github__get_issue`. */
export const CONNECTOR_TOOL_SEP = "__";

/** The name kodel's server serves a connector's tool under. An id has no `_`, so the first `__` splits it back. */
export const connectorToolName = (connector: string, tool: string): string =>
  `${connector}${CONNECTOR_TOOL_SEP}${tool}`;

/** The connector and the tool of a served name, or undefined for a name that is not a connector's. */
export function parseConnectorToolName(
  name: string,
): { connector: string; tool: string } | undefined {
  const at = name.indexOf(CONNECTOR_TOOL_SEP);
  if (at < 0) return undefined;
  const connector = name.slice(0, at);
  const tool = name.slice(at + CONNECTOR_TOOL_SEP.length);
  return CONNECTOR_ID.test(connector) && tool !== "" ? { connector, tool } : undefined;
}

/**
 * Why a tool cannot be served to an engine under this connector, or undefined when it can. kodel's own server serves
 * it (`mcp__kodel__<id>__<tool>` in claude, the longest form of the engines), so the name must fit with that prefix.
 */
export function engineToolNameProblem(connector: string, tool: string): string | undefined {
  const full = `mcp__kodel__${connectorToolName(connector, tool)}`;
  if (!/^[A-Za-z0-9_-]+$/.test(tool)) {
    return `tool "${tool}" of connector "${connector}" has characters an engine does not take in a tool name`;
  }
  if (full.length > ENGINE_TOOL_NAME_MAX) {
    return `tool "${tool}" of connector "${connector}" makes a name of ${full.length} characters (${full}); an engine takes at most ${ENGINE_TOOL_NAME_MAX}`;
  }
  return undefined;
}

// ── the `mcp` blocks of a pipeline ──────────────────────────────────────────

const connectorName = z
  .string()
  .regex(
    CONNECTOR_ID,
    "a connector id is lowercase letters, digits and dashes, 2 to 31 long, starting with a letter",
  )
  .refine((id) => !RESERVED_CONNECTOR_IDS.has(id), {
    message: '"kodel" is the name of kodel\'s own server',
  });

/** One connector a pipeline or a step asks for. The same shape as `agent.mcp.servers` of Kodel Server. */
export const mcpServerRefSchema = z
  .object({
    name: connectorName.describe("The connector's id in the node's catalog."),
    tools: z
      .array(z.string().regex(TOOL_MASK, "a tool mask is letters, digits, _ . - and *"))
      .min(1)
      .max(MAX_MASKS_PER_CONNECTOR)
      .optional()
      .describe("Tool names or masks (`get_*`); all the tools granted if absent."),
    optional: z
      .boolean()
      .optional()
      .describe(
        "Go on without it when it is not available, instead of refusing the run or pausing it.",
      ),
  })
  .strict();
export type McpServerRef = z.infer<typeof mcpServerRefSchema>;

/** The pipeline's block: the connectors every agent step gets unless it says otherwise. */
export const pipelineMcpSchema = z
  .object({
    servers: z
      .array(mcpServerRefSchema)
      .max(MAX_CONNECTORS_PER_BLOCK)
      .describe("The connectors each agent step gets: { name, tools?, optional? }."),
  })
  .strict();
export type PipelineMcp = z.infer<typeof pipelineMcpSchema>;

/** A step's block: what it changes in the pipeline's set. */
export const nodeMcpSchema = z
  .object({
    inherit: z
      .boolean()
      .optional()
      .describe("Start from the pipeline's connectors (the default) or from none."),
    servers: z
      .array(mcpServerRefSchema)
      .max(MAX_CONNECTORS_PER_BLOCK)
      .optional()
      .describe("Connectors added; one with the name of a pipeline's connector replaces it whole."),
    remove: z
      .array(connectorName)
      .max(MAX_CONNECTORS_PER_BLOCK)
      .optional()
      .describe("Names of the pipeline's connectors this step does without."),
  })
  .strict();
export type NodeMcp = z.infer<typeof nodeMcpSchema>;

/** The problems of the blocks a schema cannot see: repeated names, a remove that removes nothing. */
export function mcpBlockProblems(
  pipeline: PipelineMcp | undefined,
  node: NodeMcp | undefined,
): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  const repeated = (refs: readonly McpServerRef[] | undefined, path: (string | number)[]) => {
    const seen = new Set<string>();
    (refs ?? []).forEach((ref, i) => {
      if (seen.has(ref.name)) {
        problems.push({
          path: [...path, i, "name"],
          message: `connector "${ref.name}" is listed twice`,
        });
      }
      seen.add(ref.name);
    });
  };
  if (node === undefined) {
    repeated(pipeline?.servers, ["servers"]);
    return problems;
  }
  repeated(node.servers, ["servers"]);
  const inherited = new Set(
    node.inherit === false ? [] : (pipeline?.servers ?? []).map((ref) => ref.name),
  );
  const added = new Set((node.servers ?? []).map((ref) => ref.name));
  (node.remove ?? []).forEach((name, i) => {
    if (added.has(name)) {
      problems.push({
        path: ["remove", i],
        message: `connector "${name}" is both added and removed`,
      });
    } else if (!inherited.has(name)) {
      problems.push({
        path: ["remove", i],
        message:
          node.inherit === false
            ? `connector "${name}" is removed, but the step inherits nothing (inherit: false)`
            : `connector "${name}" is removed, but the pipeline does not list it`,
      });
    }
  });
  return problems;
}

/**
 * The connectors one step asks for: the pipeline's set unless `inherit: false`, with a step's entry replacing the
 * pipeline's entry of the same name whole, the step's new names added after, and `remove` taken out. Order: the
 * pipeline's entries as they stand, then the step's new ones.
 */
export function stepConnectors(
  pipeline: PipelineMcp | undefined,
  node: NodeMcp | undefined,
): McpServerRef[] {
  const base = node?.inherit === false ? [] : (pipeline?.servers ?? []);
  const own = new Map((node?.servers ?? []).map((ref) => [ref.name, ref]));
  const removed = new Set(node?.remove ?? []);
  const out: McpServerRef[] = [];
  for (const ref of base) {
    if (removed.has(ref.name)) continue;
    const replaced = own.get(ref.name);
    out.push(replaced ?? ref);
    own.delete(ref.name);
  }
  for (const ref of own.values()) out.push(ref);
  return out;
}

/**
 * The connectors a session that works the whole run asks for: one entry per name over the given steps. Its masks are
 * the union of the steps' (absent if any step takes all the tools), and it is optional only where every step that
 * asks for it says so. The engine is given this set for the life of its session; each call is still checked against
 * the step it is made in.
 */
export function sessionConnectors(steps: readonly (readonly McpServerRef[])[]): McpServerRef[] {
  const merged = new Map<string, { all: boolean; masks: string[]; optional: boolean }>();
  for (const refs of steps) {
    for (const ref of refs) {
      const entry = merged.get(ref.name) ?? { all: false, masks: [], optional: true };
      if (ref.tools === undefined) entry.all = true;
      else for (const mask of ref.tools) if (!entry.masks.includes(mask)) entry.masks.push(mask);
      if (ref.optional !== true) entry.optional = false;
      merged.set(ref.name, entry);
    }
  }
  return [...merged].map(([name, entry]) => ({
    name,
    ...(entry.all ? {} : { tools: entry.masks }),
    ...(entry.optional ? { optional: true } : {}),
  }));
}

// ── access ──────────────────────────────────────────────────────────────────

/** What a source knows of one connector it serves to a scope (a project, or the node's manager). */
export interface ConnectorFacts {
  id: string;
  /**
   * `ready`: it can be called. `needs_secret`: a secret it names is not set. `needs_auth`: its sign-in (OAuth) is
   * missing or expired. `untrusted`: its command or code changed since the person trusted it, or was never trusted.
   * `unavailable`: configured and allowed, but it does not answer.
   */
  state: "ready" | "needs_secret" | "needs_auth" | "untrusted" | "unavailable";
  /** The tools the person approved in the catalog (after its own masks), by name. */
  tools: readonly string[];
  /** The person's grant to the scope: masks, or `all`; undefined when the scope has no grant of this connector. */
  grant: readonly string[] | "all" | undefined;
  /** For the person: what to do (the secret's name, the command). Never a value. */
  detail?: string;
}

export const CONNECTOR_STATUSES = [
  "available",
  "not_configured",
  "not_granted",
  "untrusted",
  "needs_secret",
  "needs_auth",
  "unavailable",
  "no_tools_match",
] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

/** The access of one requested connector: its status and, when available, the tools the step may call. */
export interface ConnectorAccess {
  name: string;
  required: boolean;
  status: ConnectorStatus;
  /** Empty unless `available`. */
  tools: string[];
  detail?: string;
}

/**
 * The access of each connector of `request`, from the facts of the source (one function for the start of a run, the
 * start of a step, the gateway and "why is it not there"). The tools are the approved surface, narrowed by the grant,
 * narrowed by the request's masks; none left is `no_tools_match`.
 */
export function evaluateConnectorAccess(
  request: readonly McpServerRef[],
  facts: readonly ConnectorFacts[],
): ConnectorAccess[] {
  const byId = new Map(facts.map((f) => [f.id, f]));
  return request.map((ref) => {
    const required = ref.optional !== true;
    const f = byId.get(ref.name);
    const access = (status: ConnectorStatus, tools: string[] = []): ConnectorAccess => ({
      name: ref.name,
      required,
      status,
      tools,
      ...(f?.detail === undefined || status === "available" ? {} : { detail: f.detail }),
    });
    if (f === undefined) return access("not_configured");
    if (f.grant === undefined) return access("not_granted");
    if (f.state !== "ready") return access(f.state);
    const granted = filterTools(f.tools, f.grant === "all" ? undefined : f.grant);
    const tools = filterTools(granted, ref.tools);
    return tools.length === 0 ? access("no_tools_match") : access("available", tools);
  });
}

/** What a step or a session gets from an evaluation: the tools per connector, what blocks it, what it goes without. */
export interface ConnectorPlan {
  /** Connector id to the tools it may call, in the order of the request. */
  allowed: Map<string, string[]>;
  /** Required connectors that are not available: the run does not start, or the step waits for the person. */
  blocking: ConnectorAccess[];
  /** Optional connectors that are not available: the step goes on without them and is told. */
  dropped: ConnectorAccess[];
}

export function connectorPlan(access: readonly ConnectorAccess[]): ConnectorPlan {
  const plan: ConnectorPlan = { allowed: new Map(), blocking: [], dropped: [] };
  for (const a of access) {
    if (a.status === "available") plan.allowed.set(a.name, a.tools);
    else if (a.required) plan.blocking.push(a);
    else plan.dropped.push(a);
  }
  return plan;
}

const STATUS_WORDS: Record<Exclude<ConnectorStatus, "available">, string> = {
  not_configured: "is not in the node's catalog",
  not_granted: "is not granted to this project",
  untrusted: "is not trusted (its command or code changed, or was never trusted)",
  needs_secret: "needs a secret that is not set",
  needs_auth: "needs a sign-in",
  unavailable: "does not answer",
  no_tools_match: "has no approved and granted tool that the pipeline's masks match",
};

/** One line for the person or the agent: `github is not granted to this project (…)`. */
export function describeAccess(a: ConnectorAccess): string {
  if (a.status === "available") return `${a.name}: ${a.tools.join(", ")}`;
  return `${a.name} ${STATUS_WORDS[a.status]}${a.detail === undefined ? "" : ` (${a.detail})`}`;
}

/** The refusal of a start (or the reason of a pause) when required connectors are not available. */
export function connectorsUnavailableError(blocking: readonly ConnectorAccess[]): KodelError {
  const code: ErrorCode = "CONNECTOR_UNAVAILABLE";
  return new KodelError(
    code,
    `the pipeline needs connectors that are not available: ${blocking.map(describeAccess).join("; ")}`,
    undefined,
    {
      connectors: blocking.map((a) => ({
        name: a.name,
        status: a.status,
        ...(a.detail === undefined ? {} : { detail: a.detail }),
      })),
    },
  );
}

/**
 * The check of one call, made outside the agent before it reaches the connector: the tool must be one the step got.
 * `allowed` is the plan of the step (or the union of the steps a session holds at once). Throws
 * `CONNECTOR_NOT_IN_STEP`, which names the step.
 */
export function checkConnectorCall(
  allowed: ReadonlyMap<string, readonly string[]>,
  call: { connector: string; tool: string; step?: string },
): void {
  if (allowed.get(call.connector)?.includes(call.tool) === true) return;
  const where = call.step === undefined ? "this session" : `step "${call.step}"`;
  const got = allowed.get(call.connector);
  throw new KodelError(
    "CONNECTOR_NOT_IN_STEP",
    got === undefined
      ? `connector "${call.connector}" is not available to ${where}`
      : `tool "${call.tool}" of connector "${call.connector}" is not available to ${where}; it may call: ${got.join(", ")}`,
    undefined,
    {
      connector: call.connector,
      tool: call.tool,
      ...(call.step === undefined ? {} : { step: call.step }),
    },
  );
}

/**
 * The tools a call may reach now: for each connector, the union over the given steps of what each step may call
 * (each step's request evaluated on its own, so one step's masks never widen another's).
 */
export function allowanceOf(
  steps: readonly (readonly McpServerRef[])[],
  facts: readonly ConnectorFacts[],
): Map<string, string[]> {
  const allowed = new Map<string, string[]>();
  for (const request of steps) {
    for (const [id, tools] of connectorPlan(evaluateConnectorAccess(request, facts)).allowed) {
      const into = allowed.get(id) ?? [];
      for (const tool of tools) if (!into.includes(tool)) into.push(tool);
      allowed.set(id, into);
    }
  }
  return allowed;
}

// ── the record of one call ──────────────────────────────────────────────────

export const CONNECTOR_CALL_FORMAT = 1;
/** The most of a call's arguments kept, as JSON text, after redaction. */
export const CONNECTOR_ARGS_LIMIT = 16 * 1024;
/** The most of a call's result kept, as text, after redaction. */
export const CONNECTOR_EXCERPT_LIMIT = 4 * 1024;
/** How deep redaction by key name walks the arguments. */
export const CONNECTOR_REDACT_DEPTH = 6;

/** A key whose value is a credential, whatever it holds. */
export const SECRET_KEY =
  /(^|[_-])(headers?|env|token|secret|password|passwd|api[_-]?key|auth|authorization|credentials?|private[_-]?key|cookie)([_-]|$)/i;

export const CONNECTOR_CALL_STATUSES = ["ok", "error", "denied", "unavailable"] as const;
export type ConnectorCallStatus = (typeof CONNECTOR_CALL_STATUSES)[number];

export const connectorCallSchema = z
  .object({
    v: z.literal(CONNECTOR_CALL_FORMAT),
    at: z.string().datetime(),
    connector: z.string().regex(CONNECTOR_ID),
    tool: z.string().min(1).max(200),
    /** Absent for a call outside a run (a session started by hand, the manager). */
    run: z.string().min(1).max(64).optional(),
    node_slug: z.string().min(1).max(63).optional(),
    attempt: z.number().int().positive().optional(),
    /** The session that made it (`kw-…`, `kx-…`, a manager's). */
    session: z.string().min(1).max(128).optional(),
    status: z.enum(CONNECTOR_CALL_STATUSES),
    /** The error code, for `error`, `denied` and `unavailable`. */
    code: z.string().min(1).max(64).optional(),
    duration_ms: z.number().int().nonnegative(),
    /** The arguments as redacted JSON text; absent where the connector keeps no arguments (`log: args_off`). */
    args: z
      .string()
      .max(CONNECTOR_ARGS_LIMIT + 64)
      .optional(),
    args_truncated: z.literal(true).optional(),
    result: z
      .object({
        bytes: z.number().int().nonnegative(),
        excerpt: z
          .string()
          .max(CONNECTOR_EXCERPT_LIMIT + 64)
          .optional(),
        truncated: z.literal(true).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ConnectorCall = z.infer<typeof connectorCallSchema>;

/** Parses a stored record: `UNSUPPORTED_FORMAT` for another `v` ("cannot read"), `INVALID_ARGUMENTS` for a malformed one. */
export function parseConnectorCall(value: unknown): ConnectorCall {
  if (
    typeof value === "object" &&
    value !== null &&
    "v" in value &&
    value.v !== CONNECTOR_CALL_FORMAT
  ) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `cannot read a connector call record of format ${String(value.v)} (this engine reads ${CONNECTOR_CALL_FORMAT})`,
    );
  }
  const parsed = connectorCallSchema.safeParse(value);
  if (!parsed.success) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      "a connector call record is malformed",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

const MARK = "***";

/** The arguments with every value under a credential-like key replaced, `CONNECTOR_REDACT_DEPTH` levels down. */
export function redactArgsByKey(value: unknown, depth = 0): unknown {
  if (depth >= CONNECTOR_REDACT_DEPTH)
    return value === null || typeof value !== "object" ? value : MARK;
  if (Array.isArray(value)) return value.map((item) => redactArgsByKey(item, depth + 1));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? MARK : redactArgsByKey(item, depth + 1),
    ]),
  );
}

/** `text` cut to `limit` characters with a marker that says how much was dropped. */
export function cutConnectorText(
  text: string,
  limit: number,
): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return {
    text: `${text.slice(0, limit)}…[truncated ${text.length - limit} chars]`,
    truncated: true,
  };
}

// ── the contract of a source ────────────────────────────────────────────────

/** Who a connector is served to: the agents of a project, or the node's manager. */
export type ConnectorScope = { kind: "project"; project: string } | { kind: "manager" };

/** A connector as a source lists it: what a person reads, never a secret's value. */
export interface ConnectorInfo {
  id: string;
  title?: string;
  /** `http`, `stdio`, `plugin`, or the source's own word (`kodel-server`). */
  transport: string;
  /** The source that serves it (`local`, `kodel-server`). */
  source: string;
  facts: ConnectorFacts;
}

/** One approved tool of a connector. */
export interface ConnectorTool {
  name: string;
  description?: string;
  /** JSON Schema of its input, as the server declared it. */
  input_schema: Record<string, unknown>;
  /** The server's `readOnlyHint`. A hint for the person, never trusted for a decision. */
  read_only?: boolean;
}

/** What one call returns, as MCP's `tools/call` result. */
export interface ConnectorCallResult {
  content: unknown[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/** An open connection to one connector, for one scope. */
export interface ConnectorChannel {
  call(tool: string, args: Record<string, unknown>, o: CallOptions): Promise<ConnectorCallResult>;
  close(): Promise<void>;
}

/** A connector an agent proposes: names of secrets only, never a value. A person accepts it or not. */
export interface ConnectorProposal {
  id: string;
  title?: string;
  transport:
    | { kind: "http"; url: string; headers?: Record<string, string> }
    | { kind: "stdio"; command: string[]; env?: Record<string, string> };
  /** Why the agent asks for it, for the person. */
  reason: string;
  /** The grant it asks for: masks, or all. */
  grant?: string[] | "all";
}

/**
 * A source of connectors: the node's catalog (`local`), or Kodel Server's registry later. Every call takes the scope,
 * and the source answers only for what the person granted that scope; the engine never sees how a connector is
 * reached or with which credential.
 */
export interface ConnectorSource {
  /** `local`, `kodel-server`. */
  readonly kind: string;
  /** The connectors this scope may see, each with its facts. */
  list(scope: ConnectorScope, o: CallOptions): Promise<ConnectorInfo[]>;
  /** The facts of the given connectors (one for each id the source knows; an unknown id is left out). */
  facts(ids: readonly string[], scope: ConnectorScope, o: CallOptions): Promise<ConnectorFacts[]>;
  /** The approved tools of one connector, with their schemas. */
  tools(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorTool[]>;
  /** A connection for calls; the caller checks every call (`checkConnectorCall`) before it is made. */
  open(id: string, scope: ConnectorScope, o: CallOptions): Promise<ConnectorChannel>;
  /** Keeps a proposal for the person; never changes the catalog or a grant. */
  propose?(proposal: ConnectorProposal, o: CallOptions): Promise<{ id: string }>;
}
