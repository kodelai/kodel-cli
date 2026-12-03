/**
 * The commands of `kodel agent` on the session a person started by hand (`kx-<wid>`, no run): they list it, read its
 * log, stop and remove it as any session, and they say where its worktree is; `prune` leaves a record that is the only
 * pointer to a worktree of its own; nothing continues it with `agent start --resume`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunState, SessionListEntry } from "@kodel-ai/pipeline-core";
import type { AgentContext, AgentHost, AgentProject } from "../src/agent-commands";
import { resumeHints, resumeProblem, stateLabel, worktreeNotes } from "../src/agent-commands";
import { pruneKeeps, runAgentPrune, runOfRecord } from "../src/agent-prune";
import { workerRunOf, workerSessionNameOf, workerSessionWidOf } from "../src/worker-launcher";
import { FakeSessions } from "./fake-sessions";

const DAY = 24 * 3_600_000;
const NOW = 100 * DAY;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "wrk-kx-"));
  dirs.push(dir);
  return dir;
};

const hand = (
  wid: string,
  cwd: string,
  over: Partial<SessionListEntry> & { shared?: boolean } = {},
): SessionListEntry => {
  const { shared, ...rest } = over;
  return {
    id: `a_00000000${wid.at(-1)}_hand`,
    name: workerSessionNameOf(wid),
    mode: "sdk",
    cwd,
    agent: { engine: "claude", session: "conv-1", source: "chosen" },
    worker: { title: "t", branch: `kodel/${wid}`, shared: shared ?? false },
    status: { state: "exited", exitCode: 0, since: NOW - 10 * DAY },
    ...rest,
  };
};

class Refused extends Error {}

function world(sessions: FakeSessions, runs: { runId: string; workdir: string; status: string }[]) {
  const out: string[] = [];
  const ctx: AgentContext = {
    cwd: "/proj",
    out: (text) => out.push(text),
    environment: {},
    root: async () => "/proj",
    fail: (message: string): never => {
      throw new Refused(message);
    },
    requireHuman() {},
    mustConfirm: async () => {},
    now: () => NOW,
  };
  const host = {
    async runSummaries() {
      return runs.map((r) => ({
        meta: { runId: r.runId },
        state: { status: r.status, workdir: r.workdir } as unknown as RunState,
      }));
    },
  } as unknown as AgentHost;
  const project = { root: "/proj", version: "test", host: async () => host } as AgentProject;
  return { out, project, ctx, prune: () => runAgentPrune({ ctx, sessions, project }, {}) };
}

describe("a session started by hand, for the commands of kodel agent", () => {
  test("wrk_agent_commands_handle_kx_sessions", async () => {
    const own = folder();
    const entry = hand("w00000001", own);
    // it is no run's worker: its name stands for no run, so nothing that reads the runs' agents takes it
    expect(workerRunOf(entry.name ?? "")).toBeUndefined();
    expect(runOfRecord(entry.name)).toBeUndefined();
    expect(workerSessionWidOf("kx-w00000001")).toBe("w00000001");
    expect(workerSessionWidOf("kw-r_0mwwhh8jl_8hsz")).toBeUndefined();
    expect(workerSessionWidOf("kx-w1")).toBeUndefined();
    expect(stateLabel(entry)).toBe("exited (0)");
    // `agent start --resume` does not continue it, and `agent ls` offers no such line for it
    expect(resumeProblem(entry)).toContain("started by hand");
    expect(resumeProblem({ ...entry, status: { state: "running" } })).toContain("started by hand");
    expect(resumeHints([entry])).toEqual([]);

    // stop and rm say where its worktree is, and which open run works in it
    const runs = [
      { runId: "r_0mwwhh8jl_8hsz", workdir: own, status: "running" },
      { runId: "r_0mwwhh8jl_0000", workdir: own, status: "completed" },
    ];
    const { project } = world(new FakeSessions(), runs);
    const shared = await worktreeNotes(
      hand("w00000002", own, { shared: true }),
      async () => project,
    );
    expect(shared[0]).toContain(`its worktree ${own}`);
    expect(shared[0]).toContain("belongs to a run");
    expect(shared).toContain("the open run r_0mwwhh8jl_8hsz works in it");
    expect(shared.join("\n")).not.toContain("r_0mwwhh8jl_0000");
    const mine = await worktreeNotes(entry, async () => project);
    expect(mine[0]).toContain("stays: kodel does not remove it");
    // a session that is not one of these has nothing to say, and a project that cannot be read does not stop it
    expect(
      await worktreeNotes({ id: "a_1", status: { state: "exited" } }, async () => project),
    ).toEqual([]);
    expect(
      await worktreeNotes(entry, async () => {
        throw new Error("no project");
      }),
    ).toEqual([expect.stringContaining(own)]);
  });

  test("wrk_prune_keeps_a_record_that_points_at_a_worktree_of_its_own", async () => {
    const own = folder();
    const rule = {
      now: NOW,
      olderThanMs: 0,
      runEnd: () => "unknown" as const,
      folderLives: (path: string) => path === own,
    };
    expect(pruneKeeps(hand("w00000003", own), rule)).toContain("worktree");
    // the worktree is gone, or it is the run's (shared): the record may go
    expect(pruneKeeps(hand("w00000004", "/gone"), rule)).toBeUndefined();
    expect(pruneKeeps(hand("w00000005", own, { shared: true }), rule)).toBeUndefined();
    // a live one is kept for its own reason
    expect(pruneKeeps(hand("w00000006", own, { status: { state: "running" } }), rule)).toBe("runs");

    // through the command, with a real folder: kept while it is there, removed after
    const sessions = new FakeSessions();
    sessions.add(hand("w00000007", own));
    const first = world(sessions, []);
    await first.prune();
    expect(sessions.removed).toEqual([]);
    rmSync(own, { recursive: true, force: true });
    await first.prune();
    expect(sessions.removed).toEqual(["a_000000007_hand"]);
    mkdirSync(own); // the folder is back for the cleanup
  });

  test("wrk_resume_of_kx_is_refused", () => {
    for (const status of [
      { state: "exited" as const, exitCode: 0 },
      { state: "killed" as const, reason: "stopped" as const },
      { state: "lost" as const },
    ]) {
      const entry = hand("w00000008", "/work", { status });
      expect(resumeProblem(entry), status.state).toBe(
        "kx-w00000008 is a session started by hand from the web page: a command does not continue it",
      );
    }
  });
});
