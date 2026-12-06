/**
 * The run whose background agent ended outside a wait (task ZDXQ): the list of runs says so (`agentExited`), from the
 * records as `kodel status` reads them and by the daemon's rule, with the last error line of the agent's log,
 * redacted and short. Whether serve is on or not: nothing here asks the daemon.
 */
import { describe, expect, test } from "bun:test";
import type {
  JournalRecord,
  NextStep,
  RunState,
  SessionListEntry,
  TailResult,
} from "@kodel-ai/pipeline-core";
import {
  agentExitedOf,
  EXITED_LINE_CHARS,
  lastErrorLine,
  type RunAgents,
  runAgentsOver,
} from "../src/agent-exited";
import { loadSessions, type SessionSource } from "../src/tui/load";
import type { WorkerStatus } from "../src/worker-launcher";

const RUN = "r_0mwwhh8jl_8hsz";
const NOW = 10_000_000;
const LOG =
  "[session] claude 7f3b (permissions dontAsk)\n[error] claude said: error: unknown option '--permission-prompts'\n";

const worker = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: "a_000000001_fake",
  name: `kw-${RUN}`,
  state: "exited",
  label: "exited (1)",
  exitCode: 1,
  started: NOW - 5_000,
  since: NOW - 4_900,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  staysAtWait: true,
  engine: "claude",
  ...over,
});

const record = (event: string, seq: number, ts: number): JournalRecord => ({
  v: 3,
  id: "00000000-0000-7000-8000-000000000000",
  epoch: 1,
  seq,
  ts,
  event,
});

describe("task_zdxq which agent ended outside a wait", () => {
  const started = [record("run_started", 1, NOW - 6_000), record("step_served", 2, NOW - 5_500)];

  test("task_zdxq_an_agent_that_exited_at_work_is_named_with_its_code", () => {
    expect(agentExitedOf(RUN, started, worker())).toEqual({
      agent: `kw-${RUN}`,
      label: "exited (1)",
      code: 1,
      at: NOW - 4_900,
    });
    // Killed the same way, with the words of `kodel agent ls`.
    expect(
      agentExitedOf(
        RUN,
        started,
        worker({ state: "killed", label: "killed (SIGKILL)", exitCode: undefined, mode: "pipes" }),
      ),
    ).toMatchObject({ label: "killed (SIGKILL)" });
  });

  test("task_zdxq_an_agent_alive_stopped_at_a_wait_or_taken_over_is_not", () => {
    expect(
      agentExitedOf(RUN, started, worker({ state: "running", label: "running" })),
    ).toBeUndefined();
    // The person stopped it: they know.
    expect(
      agentExitedOf(RUN, started, worker({ state: "killed", label: "stopped", stopped: true })),
    ).toBeUndefined();
    // Its process still runs without a holder.
    expect(
      agentExitedOf(RUN, started, worker({ state: "lost", childAlive: true })),
    ).toBeUndefined();
    // A print worker ends at the wait it reached, and the person's decision resumes it.
    const atWait = [...started, record("gate_waiting", 3, NOW - 4_950)];
    expect(
      agentExitedOf(RUN, atWait, worker({ mode: "pipes", staysAtWait: undefined })),
    ).toBeUndefined();
    // Another agent called the engine for the run after it ended: the run is driven again.
    const taken = [...started, record("step_served", 3, NOW - 1_000)];
    expect(agentExitedOf(RUN, taken, worker())).toBeUndefined();
  });

  test("task_zdxq_the_line_is_the_last_error_of_the_log_and_short", () => {
    expect(lastErrorLine(LOG)).toBe("claude said: error: unknown option '--permission-prompts'");
    expect(lastErrorLine("[session] started\n[turn 1] started (prompt)\n")).toBeUndefined();
    expect(
      lastErrorLine(`[error] first\n[error] \u001b[31m${"x ".repeat(300)}\u001b[0m\n`),
    ).toHaveLength(EXITED_LINE_CHARS);
  });

  test("task_zdxq_records_are_read_as_kodel_status_reads_them_and_the_log_once", async () => {
    const entry = (id: string, name: string, over: Partial<SessionListEntry> = {}) =>
      ({
        id,
        name,
        mode: "sdk",
        status: { state: "exited", exitCode: 1 },
        agent: { engine: "claude", source: "chosen" },
        ...over,
      }) as SessionListEntry;
    const tails: string[] = [];
    const agents = runAgentsOver(
      {
        list: async () => [
          entry("a_000000001_fake", `kw-${RUN}`),
          entry("a_000000002_fake", "kw-r_0mwwhh8jl_aaaa", { status: { state: "running" } }),
          entry("a_000000003_fake", "km-1"),
        ],
        tail: async (id: string): Promise<TailResult> => {
          tails.push(id);
          return { text: LOG.replace("--permission-prompts", "sk-ant-secret"), complete: true };
        },
      },
      (text) => text.replaceAll("sk-ant-secret", "[redacted]"),
    );
    const found = await agents.statuses([RUN]);
    expect([...found.keys()]).toEqual([RUN]);
    expect(found.get(RUN)).toMatchObject({
      name: `kw-${RUN}`,
      state: "exited",
      label: "exited (1)",
    });
    expect(await agents.lastError("a_000000001_fake")).toBe(
      "claude said: error: unknown option '[redacted]'",
    );
    await agents.lastError("a_000000001_fake");
    expect(tails).toEqual(["a_000000001_fake"]);
  });
});

// ── the list of runs ─────────────────────────────────────────────────────────

const state = (status: RunState["status"] = "running"): RunState =>
  ({
    v: 3,
    runId: RUN,
    epoch: 1,
    task: "add a flag",
    specHash: "h",
    status,
    startedAt: NOW - 10_000,
    nodes: { plan: { slug: "plan", status: "running", outcome: null, attempt: 1 } },
    active: [{ node: "plan", attempt: 1, phase: "agent" }],
    trail: ["plan"],
    nextVisitId: 1,
    seq: 1,
  }) as unknown as RunState;

function source(next: NextStep, status: RunState["status"] = "running"): SessionSource {
  return {
    runSummaries: async () => [
      {
        meta: { runId: RUN, pipeline: "dev", task: "add a flag", createdAt: NOW - 10_000 },
        state: state(status),
      },
    ],
    open: async () => ({
      integrityStatus: async () => "ok",
      sealStatus: async () => "sealed",
      inspect: async () => next,
      journal: async () => [record("run_started", 1, NOW - 10_000)],
    }),
    pipelineProposals: async () => [],
  };
}

const fakeAgents = (w: WorkerStatus | undefined) => {
  const asked: string[][] = [];
  const agents: RunAgents = {
    statuses: async (ids) => {
      asked.push([...ids]);
      return new Map(w === undefined ? [] : [[RUN, w]]);
    },
    lastError: async () => "claude said: error: unknown option '--permission-prompts'",
  };
  return { agents, asked };
};

describe("task_zdxq the list of runs says the agent ended", () => {
  test("task_zdxq_a_running_run_with_its_agent_exited_carries_it", async () => {
    const { agents } = fakeAgents(worker());
    const { sessions } = await loadSessions(
      source({ node: {} } as unknown as NextStep),
      NOW,
      agents,
    );
    expect(sessions[0]?.status).toBe("running");
    expect(sessions[0]?.agentExited).toEqual({
      agent: `kw-${RUN}`,
      label: "exited (1)",
      code: 1,
      at: NOW - 4_900,
      line: "claude said: error: unknown option '--permission-prompts'",
    });
  });

  test("task_zdxq_a_live_agent_or_a_waiting_run_carries_nothing", async () => {
    const live = fakeAgents(worker({ state: "running", label: "running" }));
    const one = await loadSessions(source({ node: {} } as unknown as NextStep), NOW, live.agents);
    expect(one.sessions[0]?.agentExited).toBeUndefined();
    const waiting = fakeAgents(worker());
    const gate = {
      waiting: {
        reason: "gate",
        node_slug: "plan",
        attempt: 1,
        prompt: "Look.",
        how_to_decide: { cli: "kodel gate approve|reject" },
      },
    } as unknown as NextStep;
    const two = await loadSessions(source(gate), NOW, waiting.agents);
    expect(two.sessions[0]?.status).toBe("waiting");
    expect(two.sessions[0]?.agentExited).toBeUndefined();
    // Without the reader nothing is asked, as before.
    const three = await loadSessions(source({ node: {} } as unknown as NextStep), NOW);
    expect(three.sessions[0]?.agentExited).toBeUndefined();
  });

  test("task_zdxq_records_are_listed_once_and_only_for_open_runs", async () => {
    const { agents, asked } = fakeAgents(worker());
    await loadSessions(source({ node: {} } as unknown as NextStep), NOW, agents);
    expect(asked).toEqual([[RUN]]);
    const ended = fakeAgents(worker());
    await loadSessions(source({ node: {} } as unknown as NextStep, "completed"), NOW, ended.agents);
    expect(ended.asked).toEqual([]);
    // A listing that fails leaves the list as it was.
    const failing: RunAgents = {
      statuses: async () => {
        throw new Error("cannot list");
      },
      lastError: async () => undefined,
    };
    const { sessions } = await loadSessions(
      source({ node: {} } as unknown as NextStep),
      NOW,
      failing,
    );
    expect(sessions[0]?.status).toBe("running");
    expect(sessions[0]?.agentExited).toBeUndefined();
  });
});
