/**
 * The executor of the node in its own process (phase 1 of the host/executor split, `docs/daemon.md`, "Host and
 * executor"): the machine the node runs on, over the launcher of each of its projects (the holders, the sdk and
 * terminal workers). The host reaches agents only through it: the serve cycle, the queue, `manager_start_task`, the
 * Start of the page and of the desktop app, the sessions started by hand. A network executor will stand in its place
 * later, speaking one protocol with the host; nothing that calls it needs to change then.
 *
 * It decides nothing: what starts is the host's to decide (its queue and limits); the executor runs it, says what it
 * did, and counts each start in the host's queue at once, so a start by hand takes a place without waiting for the
 * next cycle.
 */
import type { HostQueue } from "@kodel-ai/pipeline-core";
import type {
  AgentExecutor,
  AgentStart,
  AttachPoint,
  ExecutorCapacity,
  ExecutorEvent,
} from "@kodel-ai/pipeline-core/node";
import type {
  ContinueSessionInput,
  StartSessionInput,
  WorkerLauncher,
  WorkerStatus,
} from "../worker-launcher";

/** What a session started by hand takes: a first start, or the continuation of one that is over. */
export type SessionInput = StartSessionInput | ContinueSessionInput;

export interface InProcessExecutorDeps {
  /** The executor's limit: `executor.max_agents` of the node's registry, read at each call. */
  maxAgents(): number;
  /** The engines this machine can start agents with. */
  engines(): Promise<string[]>;
  /** The host's queue: a start through the executor takes its place there at once. */
  queue?: HostQueue;
  /**
   * The host drives the runs whose agents this executor starts, one step at a time (decision V13): every start and
   * resume of a run's agent is made for it. The node's executor; absent for a start apart from a node (the TUI).
   */
  hostDrives?: boolean;
  now?: () => number;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class InProcessExecutor implements AgentExecutor<SessionInput, WorkerStatus> {
  private readonly launchers = new Map<string, WorkerLauncher>();
  private readonly listeners = new Set<(event: ExecutorEvent) => void>();
  private readonly now: () => number;

  constructor(private readonly deps: InProcessExecutorDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The project's launcher, as the executor runs it; the last one given for a project is used. */
  register(project: string, launcher: WorkerLauncher): void {
    this.launchers.set(project, launcher);
  }

  /** The project is gone from the node: nothing more is started there. Its agents go on. */
  unregister(project: string): void {
    this.launchers.delete(project);
  }

  /**
   * A launcher of the project whose every start, stop and attach goes through the executor; what only reads the
   * records (the preflight, the logs, the progress) is the project's launcher itself.
   */
  launcherFor(project: string, launcher: WorkerLauncher): WorkerLauncher {
    this.register(project, launcher);
    const facade: WorkerLauncher = {
      preflight: (input) => launcher.preflight(input),
      start: (input) => this.start({ kind: "run", project, ...input }),
      resume: (input) => this.start({ kind: "resume", project, ...input }),
      statuses: (runIds) => this.statuses(project, runIds),
      progress: (runId) => launcher.progress(runId),
      logs: (runId, bytes) => launcher.logs(runId, bytes),
      stop: (runId, via) => this.stop(project, { runId, ...(via === undefined ? {} : { via }) }),
      finish: (runId) => this.finish(project, runId),
      attachable: (runId) => this.attach(project, runId),
    };
    if (launcher.turn !== undefined) {
      facade.turn = (runId, text) => this.turn(project, { runId, text });
    }
    if (launcher.startSession !== undefined) {
      facade.startSession = async (input) => {
        const started = await this.start({ kind: "session", project, input });
        return { id: started.id ?? "", name: started.name };
      };
    }
    if (launcher.continueSession !== undefined) {
      facade.continueSession = async (input) => {
        const started = await this.start({ kind: "continue", project, input });
        return { id: started.id ?? "", name: started.name };
      };
    }
    return facade;
  }

  /** What a start of a run's agent carries when the host drives it. */
  private driven(): { driver?: "host" } {
    return this.deps.hostDrives === true ? { driver: "host" } : {};
  }

  async capacity(): Promise<ExecutorCapacity> {
    return { max_agents: this.deps.maxAgents(), engines: await this.deps.engines() };
  }

  async start(spec: AgentStart<SessionInput>): Promise<{ name: string; id?: string }> {
    const launcher = this.launcherOf(spec.project);
    const runId = spec.kind === "run" || spec.kind === "resume" ? spec.runId : undefined;
    try {
      const started = await this.run(launcher, spec);
      // A start by hand takes its place now; the serve cycle's own starts and resumes hold the places the queue
      // gave them. The project's next report counts the agent itself either way.
      if (
        spec.kind === "session" ||
        spec.kind === "continue" ||
        (spec.kind === "run" && spec.startedBy !== undefined)
      ) {
        this.deps.queue?.claim(spec.project);
      }
      this.emit({
        kind: "started",
        project: spec.project,
        start: spec.kind,
        agent: started.name,
        ...(runId === undefined ? {} : { runId }),
        at: this.now(),
      });
      return started;
    } catch (error) {
      this.emit({
        kind: "start_failed",
        project: spec.project,
        start: spec.kind,
        ...(runId === undefined ? {} : { runId }),
        at: this.now(),
      });
      throw error;
    }
  }

  private async run(
    launcher: WorkerLauncher,
    spec: AgentStart<SessionInput>,
  ): Promise<{ name: string; id?: string }> {
    switch (spec.kind) {
      case "run": {
        const { kind: _kind, project: _project, ...input } = spec;
        return launcher.start({ ...input, ...this.driven() });
      }
      case "resume": {
        const { kind: _kind, project: _project, ...input } = spec;
        return launcher.resume({ ...input, ...this.driven() });
      }
      case "session": {
        if (launcher.startSession === undefined) {
          throw new Error("this build cannot start a session by hand");
        }
        return launcher.startSession(spec.input as StartSessionInput);
      }
      case "continue": {
        if (launcher.continueSession === undefined) {
          throw new Error("this build cannot continue a session started by hand");
        }
        return launcher.continueSession(spec.input as ContinueSessionInput);
      }
    }
  }

  async stop(project: string, target: { runId: string; via?: StopViaOf }): Promise<void> {
    await this.launcherOf(project).stop(target.runId, target.via);
    this.emit({
      kind: "stopped",
      project,
      runId: target.runId,
      ...(target.via === undefined ? {} : { via: target.via }),
      at: this.now(),
    });
  }

  async finish(project: string, runId: string): Promise<void> {
    await this.launcherOf(project).finish(runId);
    this.emit({ kind: "finished", project, runId, at: this.now() });
  }

  async turn(project: string, target: { runId: string; text: string }): Promise<boolean> {
    const launcher = this.launcherOf(project);
    if (launcher.turn === undefined) throw new Error("this build cannot give an agent a turn");
    const taken = await launcher.turn(target.runId, target.text);
    if (taken) {
      this.emit({ kind: "turn", project, runId: target.runId, at: this.now() });
    }
    return taken;
  }

  statuses(project: string, runIds: readonly string[]): Promise<Map<string, WorkerStatus>> {
    return this.launcherOf(project).statuses(runIds);
  }

  async attach(project: string, runId: string): Promise<AttachPoint> {
    try {
      return await this.launcherOf(project).attachable(runId);
    } catch (error) {
      return { ok: false, reason: messageOf(error) };
    }
  }

  events(listener: (event: ExecutorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private launcherOf(project: string): WorkerLauncher {
    const launcher = this.launchers.get(project);
    if (launcher === undefined) throw new Error(`the executor does not run agents of ${project}`);
    return launcher;
  }

  private emit(event: ExecutorEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A watcher's fault never stops the executor.
      }
    }
  }
}

type StopViaOf = Parameters<WorkerLauncher["stop"]>[1];
