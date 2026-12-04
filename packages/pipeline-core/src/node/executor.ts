/**
 * The executor: the machine that runs agents (phase 1 of the split of the node into a host and executors). The host
 * keeps the state of the projects and the queue and decides what starts; an executor only says what it can run and
 * runs what it is given. Today the node is both, and its executor lives in the same process (`InProcessExecutor` of
 * the CLI, over the launchers of the projects); later an executor is another machine that speaks one protocol with
 * the host, shared with the runner of Kodel Server. Nothing that starts, stops or reaches an agent goes around it.
 */
import type { Started } from "../origin";
import type { RunDecision } from "../serve/resume";
import type { StopVia } from "../session";

/** What an executor can run. */
export interface ExecutorCapacity {
  /** Agents it runs at work at once, over every project (`executor.max_agents` of the node's registry). */
  max_agents: number;
  /** The engines it can start agents with, as far as it can tell. */
  engines: string[];
}

/**
 * The agent of a run: its first session (`kw-<run>`), which drives the run step by step. A start names the engine
 * only: the program and its arguments are the executor's own (its profiles), never the project's. When the host
 * drives a run one step at a time, a start of this kind gains the step it is for.
 */
export interface RunAgentStart {
  kind: "run";
  project: string;
  runId: string;
  workdir: string;
  title: string;
  /** Absent: the default engine (claude). */
  engine?: string;
  /** The place in `serve.start` of the rule the engine is taken from: it is used only as committed. */
  rule?: number;
  startedBy?: Started;
  /** The manager session that asked for it. */
  parent?: string;
  /** `host`: the host drives the run one step at a time (decision V13), giving each step as a turn (`turn`). */
  driver?: "host";
}

/** The agent of a run after a person's decision: `kw-<run>-d<seq>`. */
export interface ResumeAgentStart {
  kind: "resume";
  project: string;
  runId: string;
  workdir: string;
  sessionId: string;
  decision: RunDecision;
  /** As `RunAgentStart.driver`. */
  driver?: "host";
}

/** A session a person starts by hand, with no run (`kx-<wid>`), or the continuation of one that is over. */
export interface SessionAgentStart<S> {
  kind: "session" | "continue";
  project: string;
  /** What the launcher of the project takes; opaque to the host. */
  input: S;
}

export type AgentStart<S = unknown> = RunAgentStart | ResumeAgentStart | SessionAgentStart<S>;

/** What an executor did, in order, for whoever watches it (the host, a page). */
export type ExecutorEvent =
  | {
      kind: "started";
      project: string;
      start: AgentStart["kind"];
      /** The name of the session (`kw-…`, `kx-…`). */
      agent: string;
      runId?: string;
      at: number;
    }
  | { kind: "start_failed"; project: string; start: AgentStart["kind"]; runId?: string; at: number }
  /** A person's stop (`via` says the path), or kodel's end of the session of a run that is over (`finished`). */
  | { kind: "stopped"; project: string; runId?: string; agent?: string; via?: StopVia; at: number }
  | { kind: "finished"; project: string; runId: string; at: number }
  /** The host gave the agent of a run it drives a turn for one step (decision V13). */
  | { kind: "turn"; project: string; runId: string; at: number };

/** Where a person's terminal is connected to a live agent, or why it cannot be. */
export type AttachPoint = { ok: true; id: string } | { ok: false; reason: string };

/**
 * The executor as the host uses it. `S` is what a session started by hand takes, `W` what the executor says of a
 * run's agent.
 */
export interface AgentExecutor<S = unknown, W = unknown> {
  capacity(): Promise<ExecutorCapacity>;
  /** Starts an agent; throws with the reason when it does not start. */
  start(spec: AgentStart<S>): Promise<{ name: string; id?: string }>;
  /** A person's stop of a run's agent (`via` notes the path); the run stays open. */
  stop(project: string, target: { runId: string; via?: StopVia }): Promise<void>;
  /** Ends the live session of a run that is over; it decides nothing about the run. */
  finish(project: string, runId: string): Promise<void>;
  /**
   * Gives the live agent of a run the host drives one turn (decision V13): `true` when it took it, `false` when a turn
   * runs or none can be given now (the host asks again at its next look). It decides nothing about the run.
   */
  turn(project: string, target: { runId: string; text: string }): Promise<boolean>;
  /** The latest agent of each run named; a run without one is absent. Throws when the records cannot be read. */
  statuses(project: string, runIds: readonly string[]): Promise<Map<string, W>>;
  /** Whether a person's terminal can be connected to the run's live agent now. */
  attach(project: string, runId: string): Promise<AttachPoint>;
  /** Watches what the executor does; the answer stops the watch. */
  events(listener: (event: ExecutorEvent) => void): () => void;
}
