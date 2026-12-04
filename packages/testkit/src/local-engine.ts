/**
 * The local host under test. Everything the engine touches is real: a temporary git repository,
 * the file store, working-tree snapshots, the diff between them. Only two things are scripted:
 * what the agent does to the files, and the exit code of a command (a scenario cannot ask a real
 * build to fail on its second attempt). A crash is real too: the process "dies" and a fresh host
 * picks the run up from the files on disk.
 */
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CommandContext,
  type CommandOptions,
  type CommandResult,
  LocalHost,
  type LocalRun,
  localRegistry,
  projectHome,
  writeProjectSettings,
} from "@kodel-ai/local";
import {
  DEFAULT_STALE_MS,
  defaultHistory,
  type HistoryConfig,
  KodelError,
} from "@kodel-ai/pipeline-core";
import { defaultProjectSettings } from "@kodel-ai/pipeline-core/node";
import type {
  Production,
  RefusedFollowUp,
  ScenarioEngine,
  ScenarioEvent,
  ScenarioState,
  StartContext,
  ToolResponse,
} from "./types";

/**
 * What a scenario run keeps: only the prompts the agent was shown. The rest stays off, so a scenario
 * neither needs a patch nor looks at the machine's own agent session.
 */
function scenarioHistory(): HistoryConfig {
  const history = defaultHistory();
  history.changes.enabled = false;
  history.output.enabled = false;
  history.executor.enabled = false;
  history.tool_log.enabled = false;
  return history;
}

export class LocalScenarioEngine implements ScenarioEngine {
  readonly name = "local";
  /** The local host keeps attachments: its pipelines may use the `attachment` check. */
  readonly registry = localRegistry();
  /** `agents.max_parallel` of the project, written to its settings at the host when set. */
  maxParallel: number | undefined;

  private dir = "";
  private host!: LocalHost;
  private run!: LocalRun;
  private context!: StartContext;
  private clock = 1_000_000;
  private applied = new Set<string>();
  private hangsUsed = new Set<string>();
  private parked = 0;
  private written = 0;
  private reported = new Set<string>();
  private attached = new Set<string>();
  private feedbackCount = 0;
  /** Results of engine work the run refused, as the memory engine keeps them. */
  private readonly refused: RefusedFollowUp[] = [];

  refusedFollowUps(): RefusedFollowUp[] {
    return [...this.refused];
  }

  /**
   * The host saves the result of a command or a check through `apply`; one it refuses is kept, so
   * a scenario fails on it as it does on the memory engine.
   */
  private watch(run: LocalRun): LocalRun {
    const apply = run.apply.bind(run);
    run.apply = async (event, options) => {
      const decision = await apply(event, options);
      if (!decision.ok && (event.type === "work_finished" || event.type === "check_finished")) {
        const status = (await run.state().catch(() => undefined))?.status;
        this.refused.push({
          event: event.type,
          code: decision.error.code,
          message: decision.error.message,
          afterEnd: status !== "running" && status !== "paused",
        });
      }
      return decision;
    };
    return run;
  }

  async start(context: StartContext): Promise<{ runId: string }> {
    this.context = context;
    this.dir = await mkdtemp(join(tmpdir(), "kodel-scenario-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: this.dir, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "scenario@example.com");
    git("config", "user.name", "Scenario");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    // The steps of a fork held at once are the person's setting at the host: the project's settings under a state
    // base of the scenario's own.
    const environment: Record<string, string> = {};
    if (this.maxParallel !== undefined) {
      environment.KODEL_STATE_DIR = await mkdtemp(join(tmpdir(), "kodel-scenario-state-"));
      const home = await projectHome(this.dir, environment);
      await writeProjectSettings(home, {
        ...defaultProjectSettings(),
        agents: { ...defaultProjectSettings().agents, max_parallel: this.maxParallel },
      });
    }

    this.host = new LocalHost(context.spec, {
      root: this.dir,
      clock: () => this.clock,
      heartbeatMs: 0,
      environment,
      runCommand: (command, options, ctx) => this.scriptedCommand(command, options, ctx),
    });
    const { run } = await this.host.start(context.task, { history: scenarioHistory() });
    this.run = this.watch(run);
    await this.drive();
    return { runId: run.runId };
  }

  async applyEvent(event: ScenarioEvent): Promise<void> {
    switch (event.kind) {
      case "humanApprove":
      case "humanReject": {
        const result = await this.run.decideHuman(
          event.node,
          event.kind === "humanApprove" ? "approved" : "rejected",
          event.reason,
        );
        if (!result.ok) throw result.error;
        break;
      }
      case "interrupt": {
        // The process dies: its work stops silently, and a fresh host starts from the files.
        this.run.stop();
        await this.run.settle();
        this.run = this.watch(this.host.open(this.run.runId));
        this.clock += (this.host.engine.staleMs ?? DEFAULT_STALE_MS) + 1_000;
        await this.run.tick();
        break;
      }
      case "advanceTime": {
        this.clock += event.ms;
        for (const work of this.run.activeWork()) {
          await this.run.apply({ type: "heartbeat", node: work.node, attempt: work.attempt });
        }
        await this.run.tick();
        break;
      }
      case "resume":
      case "cancel": {
        const result = await (event.kind === "resume" ? this.run.resume() : this.run.cancel());
        // The core takes a cancel of a finished run as a no-op; the host says why it did nothing.
        // A scenario reads both the same way, as the memory engine does.
        if (!result.ok && !(event.kind === "cancel" && result.error.code === "RUN_FINISHED")) {
          throw result.error;
        }
        break;
      }
    }
    await this.drive();
  }

  async callTool(tool: string, args: Record<string, unknown>): Promise<ToolResponse> {
    switch (tool) {
      case "pipeline_complete_step": {
        const slug = String(args.node_slug);
        const result = await this.run.completeStep(
          slug,
          Number(args.attempt),
          typeof args.summary === "string" ? args.summary : undefined,
          undefined,
          undefined,
          typeof args.claim_token === "string" ? args.claim_token : undefined,
        );
        if (!result.ok)
          return { ok: false, code: result.error.code, message: result.error.message };
        await this.drive();
        const node = (await this.run.state()).nodes[slug];
        return { ok: true, advanced: node?.status === "passed", outcome: node?.outcome ?? null };
      }
      case "pipeline_take_step": {
        try {
          const outcome = await this.run.takeStep({
            ...(typeof args.node_slug === "string" ? { node: args.node_slug } : {}),
            ...(typeof args.claim_token === "string" ? { token: args.claim_token } : {}),
          });
          if (outcome.status === "none") return { ok: true, status: "none", next: outcome.next };
          if (outcome.status === "taken" || outcome.status === "queued") {
            return { ok: true, ...outcome };
          }
          return {
            ok: true,
            status: outcome.status,
            node_slug: outcome.step.slug,
            attempt: outcome.step.attempt,
            claim_token: outcome.claim_token,
          };
        } catch (error) {
          if (error instanceof KodelError) {
            return { ok: false, code: error.code, message: error.message };
          }
          throw error;
        }
      }
      case "pipeline_feedback": {
        const slug = typeof args.node_slug === "string" ? args.node_slug : undefined;
        const result = await this.run.feedback({
          ...(slug === undefined ? {} : { node: slug }),
          category: String(args.category ?? "other"),
          message: String(args.message ?? ""),
          ...(typeof args.check === "string" ? { check: args.check } : {}),
        });
        if (!result.ok)
          return { ok: false, code: result.error.code, message: result.error.message };
        this.feedbackCount += 1;
        return { ok: true, id: `f-${this.feedbackCount}` };
      }
      case "pipeline_next_step":
        try {
          return {
            ok: true,
            ...(await this.run.nextStep({
              serve: {},
              ...(typeof args.node_slug === "string" ? { nodeSlug: args.node_slug } : {}),
            })),
          };
        } catch (error) {
          if (error instanceof KodelError) {
            return { ok: false, code: error.code, message: error.message };
          }
          throw error;
        }
      default:
        return { ok: false, code: "UNKNOWN_TOOL", message: `unknown tool "${tool}"` };
    }
  }

  /** The files of what the agent was shown, in the order the journal numbered them. */
  async servedFiles(): Promise<{ ref: string; content: unknown }[]> {
    const journal = await this.host.store.readJournal(this.run.runId);
    const out: { ref: string; content: unknown }[] = [];
    for (const record of journal) {
      if (record.event !== "step_served" || typeof record.ref !== "string") continue;
      out.push({
        ref: record.ref,
        content: await this.host.store.readServed(this.run.runId, record.ref),
      });
    }
    return out;
  }

  async readState(): Promise<ScenarioState> {
    const state = await this.run.state();
    const journal = (await this.host.store.readJournal(this.run.runId)).map((r) => r.event);
    return {
      runStatus: state.status,
      waitingGates: state.active.filter((v) => v.phase === "human").map((v) => v.node),
      nodes: this.context.spec.nodes.map((node) => {
        const run = state.nodes[node.slug];
        return {
          slug: node.slug,
          status: run?.status ?? "pending",
          outcome: run?.outcome ?? null,
          attempt: run?.attempt ?? 0,
        };
      }),
      trail: [...state.trail],
      journal,
    };
  }

  async dispose(): Promise<void> {
    this.run?.stop();
    await this.run?.settle().catch(() => undefined);
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }

  // ── the world around the run ──────────────────────────────────────────────

  private production(node: string, attempt: number): Production {
    return (
      this.context.injects.find((i) => i.node === node && i.attempt === attempt)?.produce ?? {}
    );
  }

  /** The agent (or a command) changes real files in the repository. */
  private async applyProduction(node: string, attempt: number) {
    const key = `${node}#${attempt}`;
    if (this.applied.has(key)) return;
    this.applied.add(key);
    const production = this.production(node, attempt);
    for (const [path, count] of Object.entries(production.changes ?? {})) {
      await mkdir(dirname(join(this.dir, path)), { recursive: true });
      const text = Array.from({ length: count }, () => `${path} line ${++this.written}\n`).join("");
      await appendFile(join(this.dir, path), text);
    }
    for (const path of production.restore ?? []) await rm(join(this.dir, path), { force: true });
  }

  private async scriptedCommand(
    _command: string,
    options: CommandOptions,
    ctx: CommandContext,
  ): Promise<CommandResult> {
    const production = this.production(ctx.node, ctx.attempt);
    const done = (exit: number): CommandResult => ({
      exit,
      timedOut: false,
      aborted: false,
      tail: exit === 0 ? "" : `scripted failure (exit ${exit})`,
      truncated: false,
      durationMs: 0,
    });

    if (ctx.source === "check") {
      const checks = this.context.spec.nodes.find((n) => n.slug === ctx.node)?.checks ?? [];
      const ordinal = checks
        .slice(0, ctx.checkIndex ?? 0)
        .filter((c) => c.kind === "command").length;
      return done(production.checkExits?.[ordinal] ?? 0);
    }

    await this.applyProduction(ctx.node, ctx.attempt);
    const key = `${ctx.node}#${ctx.attempt}`;
    if (production.hangs && !ctx.restart && !this.hangsUsed.has(key)) {
      this.hangsUsed.add(key);
      this.parked += 1;
      await new Promise<void>((resolve) =>
        options.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      this.parked -= 1;
      return { ...done(137), aborted: true };
    }
    return done(production.exit ?? 0);
  }

  /** Play the agent: do what the next step says, until the run waits for something else. */
  private async drive() {
    for (let i = 0; i < 300; i++) {
      await this.run.settle(() => this.parked);
      const step = await this.run.nextStep({ serve: {} });
      if (!("node" in step)) {
        await this.run.settle(() => this.parked);
        return;
      }
      const { slug, attempt } = step.node;
      await this.applyProduction(slug, attempt);
      const sent = this.production(slug, attempt).result;
      if (sent && !this.reported.has(`${slug}#${attempt}`)) {
        this.reported.add(`${slug}#${attempt}`);
        // A report the engine rejects simply is not there when the check looks for it.
        await this.run.reportResult(slug, attempt, sent);
      }
      const attach = this.production(slug, attempt).attach ?? [];
      if (attach.length > 0 && !this.attached.has(`${slug}#${attempt}`)) {
        this.attached.add(`${slug}#${attempt}`);
        for (const { name, content } of attach) {
          // Like a report: one the engine refuses is not there when the check looks for it.
          await this.run
            .writeAttachment({ node: slug, attempt, name, content })
            .catch(() => undefined);
        }
      }
      if (this.context.agentMode !== "auto") return;
      const result = await this.run.completeStep(slug, attempt);
      if (!result.ok) throw result.error;
    }
    throw new Error("the scenario did not come to rest within 300 agent steps");
  }
}
