/**
 * The connectors kodel's own MCP server serves to an agent (TASK-YX58, decision: served by kodel's server, not as
 * servers of their own). The server runs outside the agent's sandbox (in the session's holder, TASK-M4CA), so the
 * secrets are put in here and the agent never sees one.
 *
 * - The tools: fixed when the server starts, from the approved snapshots, so nothing is started to list them. For a
 *   run, the connectors its pipeline's agent steps ask for (`sessionConnectors`); for a session with no run, those
 *   granted to the project. Each is `<connector>__<tool>`.
 * - Every call is checked before it reaches the connector: for a run, against the steps an agent works now (read
 *   from the run's state at each call, so a step that ended lends nothing to the next); then the grant and the
 *   approval as they stand now. A refusal is `CONNECTOR_NOT_IN_STEP` or `CONNECTOR_UNAVAILABLE`, and it is recorded.
 * - Every call is recorded (`connector-calls/<run>.jsonl` in the project's folder of the state base, never in the
 *   repository), its arguments redacted by key name and by the rules, cut; of the result its size and an excerpt.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  allowanceOf,
  CONNECTOR_ARGS_LIMIT,
  CONNECTOR_CALL_FORMAT,
  CONNECTOR_EXCERPT_LIMIT,
  type ConnectorCall,
  type ConnectorCallResult,
  type ConnectorChannel,
  type ConnectorScope,
  type ConnectorSource,
  checkConnectorCall,
  connectorPlan,
  connectorToolName,
  cutConnectorText,
  evaluateConnectorAccess,
  KodelError,
  type McpServerRef,
  parseConnectorToolName,
  redactArgsByKey,
  redactDeep,
  redactText,
  sessionConnectors,
} from "@kodel-ai/pipeline-core";

/** The refusal of a tool a channel does not serve (`source.ts`), as opposed to a connector that went away. */
const NOT_SERVED = /^tool ".*" of connector ".*" is not served/;

/** A tool as kodel's server lists it. */
export interface GatewayTool {
  name: string;
  connector: string;
  tool: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only?: boolean;
}

/** What the gateway reads of the run its agent works, at each call. */
export interface GatewayRun {
  id: string;
  /** The connectors of each agent step of the run's pipeline (as pinned at its start). */
  steps(): Promise<{ slug: string; refs: McpServerRef[] }[]>;
  /** The steps an agent works now, with their attempts. */
  open(): Promise<{ slug: string; attempt: number }[]>;
}

export interface GatewayInput {
  source: ConnectorSource;
  scope: ConnectorScope;
  /** The run the server's agent works; none for a session with no run (the project's grants apply). */
  run?: GatewayRun;
  /** The connectors this project grants, by id: what a session with no run may reach. */
  granted(): Promise<string[]>;
  /** Where the record of each call goes; nothing is recorded without it. */
  journalDir?: string;
  /** The session that serves (`kw-…`, `kx-…`), for the records. */
  session?: string;
  now?: () => Date;
}

const o = (signal?: AbortSignal) => ({ signal: signal ?? AbortSignal.timeout(600_000) });

export class ConnectorGateway {
  private readonly channels = new Map<string, Promise<ConnectorChannel>>();

  constructor(private readonly input: GatewayInput) {}

  private async request(): Promise<McpServerRef[]> {
    if (this.input.run !== undefined) {
      return sessionConnectors((await this.input.run.steps()).map((s) => s.refs));
    }
    return (await this.input.granted()).map((name) => ({ name, optional: true }));
  }

  /** The tools to serve for the life of the server: those available now, from the approvals; none is started. */
  async tools(signal?: AbortSignal): Promise<GatewayTool[]> {
    const { source, scope } = this.input;
    const request = await this.request();
    if (request.length === 0) return [];
    const facts = await source.facts(
      request.map((r) => r.name),
      scope,
      o(signal),
    );
    const plan = connectorPlan(evaluateConnectorAccess(request, facts));
    const out: GatewayTool[] = [];
    for (const [id, names] of plan.allowed) {
      const defs = await source.tools(id, scope, o(signal));
      for (const t of defs) {
        if (!names.includes(t.name)) continue;
        out.push({
          name: connectorToolName(id, t.name),
          connector: id,
          tool: t.name,
          description: `[connector ${id}] ${t.description ?? t.name}`,
          input_schema: t.input_schema,
          ...(t.read_only === undefined ? {} : { read_only: t.read_only }),
        });
      }
    }
    return out;
  }

  /** What a call may reach now, and the step it is made in (the only open one, when there is one). */
  private async allowance(): Promise<{
    allowed: Map<string, string[]>;
    step?: { slug: string; attempt: number };
    steps: string[];
  }> {
    const { source, scope, run } = this.input;
    if (run === undefined) {
      const request = (await this.input.granted()).map((name) => ({ name, optional: true }));
      const facts = await source.facts(
        request.map((r) => r.name),
        scope,
        o(),
      );
      return { allowed: allowanceOf([request], facts), steps: [] };
    }
    const [steps, open] = await Promise.all([run.steps(), run.open()]);
    const requests = open.map((s) => steps.find((x) => x.slug === s.slug)?.refs ?? []);
    const names = [...new Set(requests.flat().map((r) => r.name))];
    const facts = names.length === 0 ? [] : await source.facts(names, scope, o());
    const only = open.length === 1 ? open[0] : undefined;
    return {
      allowed: allowanceOf(requests, facts),
      ...(only === undefined ? {} : { step: only }),
      steps: open.map((s) => s.slug),
    };
  }

  /** Drop a cached channel (only the one given: another call may have opened a new one since) and close it. */
  private async forget(id: string, channel: Promise<ConnectorChannel>): Promise<void> {
    if (this.channels.get(id) === channel) this.channels.delete(id);
    await channel.then((c) => c.close()).catch(() => undefined);
  }

  private channel(id: string): Promise<ConnectorChannel> {
    let channel = this.channels.get(id);
    if (channel === undefined) {
      channel = this.input.source.open(id, this.input.scope, o());
      // A connection that failed is tried again at the next call.
      channel.catch(() => this.channels.delete(id));
      this.channels.set(id, channel);
    }
    return channel;
  }

  /**
   * One call of a served tool: checked, made, redacted and recorded. Throws `KodelError` for a refusal (recorded as
   * `denied`) or a connector that failed (`unavailable`, `error`); a result the server marks as an error is returned.
   */
  async call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ConnectorCallResult> {
    const parsed = parseConnectorToolName(name);
    if (parsed === undefined)
      throw new KodelError("INVALID_ARGUMENTS", `"${name}" is not a connector's tool`);
    const started = Date.now();
    const at = (this.input.now?.() ?? new Date()).toISOString();
    let step: { slug: string; attempt: number } | undefined;
    let status: ConnectorCall["status"] = "ok";
    let code: string | undefined;
    let result: ConnectorCallResult | undefined;
    try {
      const allowance = await this.allowance();
      step = allowance.step;
      const where = allowance.steps.length === 0 ? undefined : allowance.steps.join(", ");
      if (this.input.run !== undefined && allowance.steps.length === 0) {
        throw new KodelError(
          "CONNECTOR_NOT_IN_STEP",
          `no step of run ${this.input.run.id} is being worked now: a connector is called from a step`,
          undefined,
          { connector: parsed.connector, tool: parsed.tool },
        );
      }
      checkConnectorCall(allowance.allowed, {
        ...parsed,
        ...(where === undefined ? {} : { step: where }),
      });
      const opened = this.channel(parsed.connector);
      const channel = await opened;
      try {
        result = redactDeep(await channel.call(parsed.tool, args, o(signal)));
      } catch (error) {
        // A connector that went away (its process ended, its server is gone) is closed and opened again at the next
        // call; a tool that is not served is a refusal of that tool, and the channel stays.
        if (
          error instanceof KodelError &&
          error.code === "CONNECTOR_UNAVAILABLE" &&
          !NOT_SERVED.test(error.message)
        ) {
          await this.forget(parsed.connector, opened);
        }
        throw error;
      }
      if (result.isError === true) status = "error";
      return result;
    } catch (error) {
      if (error instanceof KodelError) {
        code = error.code;
        status = error.code === "CONNECTOR_NOT_IN_STEP" ? "denied" : "unavailable";
        if (error.code === "CONNECTOR_UNAVAILABLE" && NOT_SERVED.test(error.message)) {
          status = "denied";
        }
      } else {
        status = "error";
      }
      throw error;
    } finally {
      await this.record({
        at,
        connector: parsed.connector,
        tool: parsed.tool,
        ...(step === undefined ? {} : { node_slug: step.slug, attempt: step.attempt }),
        status,
        ...(code === undefined ? {} : { code }),
        duration_ms: Date.now() - started,
        args,
        ...(result === undefined ? {} : { result }),
      }).catch(() => undefined);
    }
  }

  private async record(input: {
    at: string;
    connector: string;
    tool: string;
    node_slug?: string;
    attempt?: number;
    status: ConnectorCall["status"];
    code?: string;
    duration_ms: number;
    args: Record<string, unknown>;
    result?: ConnectorCallResult;
  }): Promise<void> {
    const dir = this.input.journalDir;
    if (dir === undefined) return;
    const argsText = redactText(JSON.stringify(redactArgsByKey(input.args)));
    const args = cutConnectorText(argsText, CONNECTOR_ARGS_LIMIT);
    let result: ConnectorCall["result"];
    if (input.result !== undefined) {
      const text = JSON.stringify(input.result.content);
      const excerpt = cutConnectorText(redactText(text), CONNECTOR_EXCERPT_LIMIT);
      result = {
        bytes: Buffer.byteLength(text),
        excerpt: excerpt.text,
        ...(excerpt.truncated ? { truncated: true as const } : {}),
      };
    }
    const record: ConnectorCall = {
      v: CONNECTOR_CALL_FORMAT,
      at: input.at,
      connector: input.connector,
      tool: input.tool,
      ...(this.input.run === undefined ? {} : { run: this.input.run.id }),
      ...(input.node_slug === undefined ? {} : { node_slug: input.node_slug }),
      ...(input.attempt === undefined || input.attempt < 1 ? {} : { attempt: input.attempt }),
      ...(this.input.session === undefined ? {} : { session: this.input.session }),
      status: input.status,
      ...(input.code === undefined ? {} : { code: input.code }),
      duration_ms: input.duration_ms,
      args: args.text,
      ...(args.truncated ? { args_truncated: true as const } : {}),
      ...(result === undefined ? {} : { result }),
    };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${this.input.run?.id ?? "sessions"}.jsonl`);
    await appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  async close(): Promise<void> {
    const open = [...this.channels.values()];
    this.channels.clear();
    await Promise.allSettled(open.map(async (c) => (await c).close()));
  }
}
