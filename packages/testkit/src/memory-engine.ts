/**
 * The reference host: runs the core's run loop (`RunLoop`) with everything in memory. Effects are
 * carried out from the scenario's own data (changed files, exit codes, reports), so a scenario can be
 * replayed without git, processes or a clock. Real hosts differ in how they gather these facts,
 * never in the rules (`decide`, the `evaluate*` checks) nor in the loop.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  type ChangeSet,
  type CommandOutput,
  checkIdOf,
  DEFAULT_AGENTS,
  DEFAULT_CLAIM_TTL_S,
  DEFAULT_STALE_MS,
  type Decision,
  type EffectExecutor,
  type EngineOptions,
  KodelError,
  liveClaim,
  nextStep,
  type PipelineSpec,
  type RunEvent,
  RunLoop,
  type RunState,
  type RunStore,
  readRunState,
} from "@kodel-ai/pipeline-core";

/** The host's part of a claim: the token is hashed before the core sees it. */
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

import type {
  Production,
  RefusedFollowUp,
  ScenarioEngine,
  ScenarioEvent,
  ScenarioState,
  StartContext,
  ToolResponse,
} from "./types";

export class MemoryEngine implements ScenarioEngine {
  readonly name = "core-memory";

  private spec!: PipelineSpec;
  private context!: StartContext;
  private state: RunState | undefined;
  private clock = 1_000_000;
  /** Changed lines per path, against the tree as it was before the pipeline started. */
  private tree = new Map<string, number>();
  private snapshots = new Map<string, Map<string, number>>();
  private applied = new Set<string>();
  private hangsUsed = new Set<string>();
  /** Engine work that is still running, and whether its process is alive. */
  private tasks: { node: string; attempt: number; alive: boolean }[] = [];
  private journal: string[] = [];
  private feedbackCount = 0;
  /** Follow-ups the engine refused (a result that came after the run had moved on), as decisions. */
  readonly refused: { event: RunEvent; code: string; message: string; afterEnd: boolean }[] = [];
  /** How long a worker's hold on a step lasts; a scenario about lapsing claims sets it short. */
  claimTtlMs = DEFAULT_CLAIM_TTL_S * 1000;
  /** How many steps may be held at once (`agents.max_parallel`). */
  maxParallel = DEFAULT_AGENTS.max_parallel;

  constructor(private readonly options: EngineOptions = {}) {}

  refusedFollowUps(): RefusedFollowUp[] {
    return this.refused.map(({ event, code, message, afterEnd }) => ({
      event: event.type,
      code,
      message,
      afterEnd,
    }));
  }

  /**
   * Throws when a follow-up was refused while the run was going: a result of work the run asked for
   * must never be refused then. A test that expects one says so by not calling this.
   */
  assertNoRefusedFollowUps(): void {
    const early = this.refused.filter((r) => !r.afterEnd);
    if (early.length > 0) {
      throw new Error(
        `follow-ups refused while the run was going: ${early
          .map((r) => `${r.event.type} ${r.code} ${r.message}`)
          .join("; ")}`,
      );
    }
  }

  async start(context: StartContext): Promise<{ runId: string }> {
    this.spec = context.spec;
    this.context = context;
    const result = await this.process({
      type: "start",
      runId: "run-1",
      task: context.task,
      specHash: "memory",
    });
    if (!result.ok) throw result.error;
    return { runId: "run-1" };
  }

  async applyEvent(event: ScenarioEvent): Promise<void> {
    switch (event.kind) {
      case "humanApprove":
      case "humanReject": {
        const result = await this.process({
          type: "human_decided",
          node: event.node,
          decision: event.kind === "humanApprove" ? "approved" : "rejected",
          ...(event.reason === undefined ? {} : { reason: event.reason }),
        });
        if (!result.ok) throw result.error;
        return;
      }
      case "interrupt": {
        for (const task of this.tasks) task.alive = false;
        this.clock += (this.options.staleMs ?? DEFAULT_STALE_MS) + 1_000;
        await this.process({ type: "tick" });
        return;
      }
      case "advanceTime": {
        this.clock += event.ms;
        for (const task of this.tasks.filter((t) => t.alive)) {
          await this.process({ type: "heartbeat", node: task.node, attempt: task.attempt });
        }
        await this.process({ type: "tick" });
        return;
      }
      case "resume":
      case "cancel": {
        const result = await this.process({ type: event.kind });
        if (!result.ok) throw result.error;
        return;
      }
    }
  }

  async callTool(tool: string, args: Record<string, unknown>): Promise<ToolResponse> {
    switch (tool) {
      case "pipeline_complete_step": {
        const slug = String(args.node_slug);
        const result = await this.process({
          type: "agent_completed",
          node: slug,
          attempt: Number(args.attempt),
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
          ...(typeof args.claim_token === "string"
            ? { claimToken: hashToken(args.claim_token) }
            : {}),
        });
        if (!result.ok)
          return { ok: false, code: result.error.code, message: result.error.message };
        const run = this.state?.nodes[slug];
        return { ok: true, advanced: run?.status === "passed", outcome: run?.outcome ?? null };
      }
      case "pipeline_take_step": {
        // As the local host does it: the machine picks the free step and judges the cap under one
        // event, and the answer is read off the state it leaves.
        const before = this.state;
        if (!before)
          return { ok: false, code: "NODE_NOT_RUNNING", message: "the run has not started" };
        const node = typeof args.node_slug === "string" ? args.node_slug : undefined;
        const token =
          typeof args.claim_token === "string" ? args.claim_token : randomBytes(16).toString("hex");
        const hash = hashToken(token);
        const result = await this.process({
          type: "step_claimed",
          ...(node === undefined ? {} : { node }),
          token: hash,
          ttlMs: this.claimTtlMs,
          maxParallel: this.maxParallel,
        });
        const none = (state: RunState) => ({
          ok: true as const,
          status: "none",
          next: nextStep(this.spec, state, this.clock, undefined, { worker: true }),
        });
        if (!result.ok) {
          if (result.error.code === "NODE_NOT_RUNNING") return none(before);
          return { ok: false, code: result.error.code, message: result.error.message };
        }
        const after = this.state ?? result.state;
        const ours = (n: RunState["nodes"][string] | undefined) =>
          liveClaim(n, this.clock)?.tokenHash === hash;
        // Without a slug the step is the one the machine renewed or claimed, not the first held in
        // node order: a worker holding two steps renews the one the machine picked.
        const picked = node ?? result.claimed?.node;
        const mine =
          picked === undefined
            ? undefined
            : ours(after.nodes[picked])
              ? after.nodes[picked]
              : undefined;
        if (mine === undefined) {
          if (node === undefined) return none(after);
          const visit = after.active.find((v) => v.node === node && v.phase === "agent");
          if (!visit) return none(after);
          const live = liveClaim(after.nodes[node], this.clock);
          if (live === undefined) {
            return {
              ok: true,
              status: "queued",
              node_slug: node,
              attempt: visit.attempt,
              held: after.active.filter(
                (v) => v.phase === "agent" && liveClaim(after.nodes[v.node], this.clock),
              ).length,
              max_parallel: this.maxParallel,
            };
          }
          return {
            ok: true,
            status: "taken",
            node_slug: node,
            attempt: visit.attempt,
            taken_by: live.by,
          };
        }
        const visit = after.active.find((v) => v.node === mine.slug && v.phase === "agent");
        if (!visit) return none(after);
        // The machine's word on the claim, as the local host reads it; a quiet no-op on a claim the
        // caller holds is a renewal there too, never a fresh claim.
        const renewed = result.claimed === undefined || result.claimed.renewed;
        return {
          ok: true,
          status: renewed ? "renewed" : "claimed",
          node_slug: mine.slug,
          attempt: visit.attempt,
          claim_token: token,
        };
      }
      case "pipeline_feedback": {
        const slug = args.node_slug;
        if (typeof slug === "string" && !this.spec.nodes.some((n) => n.slug === slug)) {
          return { ok: false, code: "UNKNOWN_NODE", message: `the pipeline has no node "${slug}"` };
        }
        if (typeof args.check === "string") {
          const node = this.spec.nodes.find((n) => n.slug === slug);
          const ids = (node?.checks ?? []).map((_, i) => (node ? checkIdOf(node, i) : undefined));
          if (args.category !== "wrong_check" || !ids.includes(args.check)) {
            return { ok: false, code: "INVALID_ARGUMENTS", message: "not a check of the node" };
          }
        }
        this.journal.push("feedback_reported");
        this.feedbackCount += 1;
        return { ok: true, id: `f-${this.feedbackCount}` };
      }
      case "pipeline_next_step": {
        if (!this.state)
          return { ok: false, code: "NODE_NOT_RUNNING", message: "the run has not started" };
        try {
          return {
            ok: true,
            ...nextStep(this.spec, this.state, this.clock, undefined, {
              ...(typeof args.node_slug === "string" ? { nodeSlug: args.node_slug } : {}),
            }),
          };
        } catch (error) {
          if (error instanceof KodelError) {
            return { ok: false, code: error.code, message: error.message };
          }
          throw error;
        }
      }
      default:
        return { ok: false, code: "UNKNOWN_TOOL", message: `unknown tool "${tool}"` };
    }
  }

  async readState(): Promise<ScenarioState> {
    const state = this.state;
    if (!state) throw new Error("the run has not started");
    return {
      runStatus: state.status,
      waitingGates: state.active.filter((v) => v.phase === "human").map((v) => v.node),
      nodes: this.spec.nodes.map((node) => {
        const run = state.nodes[node.slug];
        return {
          slug: node.slug,
          status: run?.status ?? "pending",
          outcome: run?.outcome ?? null,
          attempt: run?.attempt ?? 0,
        };
      }),
      trail: [...state.trail],
      journal: [...this.journal],
    };
  }

  // ── the host: the core's run loop over memory ─────────────────────────────

  private loop!: RunLoop;

  private makeLoop(): RunLoop {
    const engine = this;
    const store: RunStore = {
      withLock: (fn) => fn(),
      load: async () => ({ ok: true, state: engine.state }),
      read: async () => engine.state,
      async commit(decision) {
        // Held the way a store holds it: what the codec of the run's format produced, read back.
        engine.state = readRunState(JSON.stringify(decision.encoded.state), decision.state.runId);
        for (const record of decision.journal) engine.journal.push(record.event);
      },
    };
    const executor: EffectExecutor = {
      async snapshot(keys) {
        for (const { key, gate } of keys)
          if (!gate) engine.snapshots.set(key, new Map(engine.tree));
      },
      agent(effect) {
        engine.applyProduction(effect.node, effect.attempt);
        return engine.context.agentMode === "auto"
          ? { type: "agent_completed", node: effect.node, attempt: effect.attempt }
          : undefined;
      },
      async command(effect) {
        engine.applyProduction(effect.node, effect.attempt);
        const key = `${effect.node}#${effect.attempt}`;
        const production = engine.production(effect.node, effect.attempt);
        engine.tasks = engine.tasks.filter(
          (t) => !(t.node === effect.node && t.attempt === effect.attempt),
        );
        if (production.hangs && !effect.restart && !engine.hangsUsed.has(key)) {
          // The process running it is still there and never answers: no result to give.
          engine.hangsUsed.add(key);
          engine.tasks.push({ node: effect.node, attempt: effect.attempt, alive: true });
          return undefined;
        }
        return exited(production.exit ?? 0);
      },
      async check(effect) {
        const production = engine.production(effect.node, effect.attempt);
        const checks = engine.spec.nodes.find((n) => n.slug === effect.node)?.checks ?? [];
        const ordinal = checks.slice(0, effect.index).filter((c) => c.kind === effect.kind).length;
        switch (effect.kind) {
          case "diff":
            return { kind: "changes", changes: engine.changesSince(effect.baseline) };
          case "command":
            return {
              kind: "command",
              command: String(effect.params.command),
              output: exited(production.checkExits?.[ordinal] ?? 0),
            };
          case "result":
            return { kind: "report", report: production.result };
          default:
            return { kind: "verdict", verdict: { passed: true, reason: "" } };
        }
      },
    };
    return new RunLoop({
      runId: "run-1",
      store,
      executor,
      clock: {
        now: () => engine.clock,
        stopwatch: () => () => 0,
        sleep: async () => undefined,
        every: () => () => undefined,
      },
      owners: { self: "memory", isAlive: () => true },
      redactor: { rules: [] },
      pipeline: async () => engine.spec,
      engine: async () => engine.options,
      hooks: {
        followUpRefused({ event, error, afterEnd }) {
          // A follow-up built from an effect can be refused once the run has moved on (a branch that
          // died ended the run before a sibling's result came in): kept for the test to look at.
          engine.refused.push({ event, code: error.code, message: error.message, afterEnd });
          engine.journal.push(`refused:${error.code}`);
        },
      },
    });
  }

  /** Apply an event, then let the loop carry out the work until the run comes to rest. */
  private async process(first: RunEvent): Promise<Decision> {
    this.loop ??= this.makeLoop();
    const decision = await this.loop.apply(first);
    await this.loop.settle();
    return decision;
  }

  private production(node: string, attempt: number): Production {
    return (
      this.context.injects.find((i) => i.node === node && i.attempt === attempt)?.produce ?? {}
    );
  }

  /** What the agent (or the command) did to the working tree during this attempt. */
  private applyProduction(node: string, attempt: number) {
    const key = `${node}#${attempt}`;
    if (this.applied.has(key)) return;
    this.applied.add(key);
    const production = this.production(node, attempt);
    for (const [path, lines] of Object.entries(production.changes ?? {})) {
      this.tree.set(path, (this.tree.get(path) ?? 0) + lines);
    }
    for (const path of production.restore ?? []) this.tree.delete(path);
  }

  private changesSince(baseline: string | undefined): ChangeSet {
    const base = (baseline ? this.snapshots.get(baseline) : undefined) ?? new Map<string, number>();
    const changes: ChangeSet = {};
    for (const path of new Set([...this.tree.keys(), ...base.keys()])) {
      const lines = Math.abs((this.tree.get(path) ?? 0) - (base.get(path) ?? 0));
      if (lines > 0) changes[path] = lines;
    }
    return changes;
  }
}

/** A command that ran and exited with `exit`, printing nothing. */
const exited = (exit: number): CommandOutput => ({
  exit,
  timedOut: false,
  aborted: false,
  tail: "",
  truncated: false,
  durationMs: 0,
});
