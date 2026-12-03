/**
 * A session a person started by hand holds no place of the daemon and no run's watch: the daemon counts the workers of
 * runs, and the monitor, the manager's reads and the screen's lists look for the agent of a run by its `kw-` name. The
 * session is in `kodel agent ls` and nowhere that counts or watches runs.
 */
import { describe, expect, test } from "bun:test";
import { sessionAgents } from "@kodel-ai/local";
import type { SessionListEntry } from "@kodel-ai/pipeline-core";
import { servePlaces } from "@kodel-ai/pipeline-core/serve";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import type { Exec } from "../src/claude-worker";
import { serveLauncherOf } from "../src/worker-factory";
import { workerRunOf } from "../src/worker-launcher";
import {
  createSessionWorkerLauncher,
  type SessionLauncherDeps,
  workerStatusOf,
} from "../src/worker-launcher-session";

const RUN = "r_0mw53d7fj_o2lc";

const row = (id: string, name: string): SessionListEntry => ({
  id,
  name,
  mode: "sdk",
  agent: { engine: "claude" },
  status: { state: "running" },
});

const rows = [
  row("a_000000001_kw00", `kw-${RUN}`),
  row("a_000000002_kx00", "kx-w00000001"),
  row("a_000000003_kx01", "kx-w00000002"),
];

const exec: Exec = async () => ({ stdout: JSON.stringify(rows), stderr: "", code: 0 });

const launcher = () =>
  createSessionWorkerLauncher({
    adapter: new ScriptedSessionAdapter(),
    self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
    root: "/proj",
    stateBase: "/home/u/.kodel",
    environment: {},
    rules: [],
    servedTools: [],
    which: async () => undefined,
    exec,
    platform: "darwin",
    clock: () => 1_000,
    uuid: () => "id",
  } satisfies SessionLauncherDeps);

describe("a session started by hand beside the runs", () => {
  test("wrk_worker_session_holds_no_serve_place", async () => {
    // the records of the runs asked for: the run's worker, and none of the hand sessions
    const found = await serveLauncherOf(launcher()).statuses([RUN, "r_0mw53d7fj_none"]);
    expect([...found.keys()]).toEqual([RUN]);
    expect(found.get(RUN)?.name).toBe(`kw-${RUN}`);
    // no name of a hand session stands for a run, so no run's worker is one
    expect(workerRunOf("kx-w00000001")).toBeUndefined();
    expect(
      workerStatusOf([rows[1] as SessionListEntry, rows[2] as SessionListEntry]),
    ).toBeUndefined();
    // the daemon's count of places is of the runs' workers: one worker for one run, whatever hand sessions are alive
    const worker = found.get(RUN);
    expect(
      servePlaces([
        {
          runId: RUN,
          status: "running",
          canNote: false,
          waitsForPerson: false,
          noted: [],
          ...(worker === undefined ? {} : { worker }),
        },
      ]),
    ).toEqual({ workers: 1, runs: [RUN] });
    // and with no run at all the daemon has nothing to count, however many hand sessions run
    expect(servePlaces([])).toEqual({ workers: 0, runs: [] });
  });

  test("wrk_monitor_and_tui_handle_kx_sessions", async () => {
    // the monitor and the manager's inbox look for the agent of a run by `kw-`: a hand session is not looked at
    const agents = sessionAgents({
      sessions: { list: async () => rows },
      runOf: (name) => workerRunOf(name)?.runId,
      statusOf: (entries) =>
        entries.length === 0
          ? undefined
          : (() => {
              const status = workerStatusOf(entries);
              return status === undefined
                ? undefined
                : {
                    id: status.id,
                    name: status.name,
                    state: status.state,
                    label: status.label,
                    started: 0,
                    resumed: [],
                    resumes: 0,
                  };
            })(),
    });
    const seen = await agents.statuses([RUN]);
    expect([...seen.workers.keys()]).toEqual([RUN]);
    // a hand session with a record that cannot be read is no blind spot either: it has a name
    const blind = await sessionAgents({
      sessions: {
        list: async () => [{ ...row("a_000000004_kx02", "kx-w00000003"), problem: "CANNOT_READ" }],
      },
      runOf: (name) => workerRunOf(name)?.runId,
      statusOf: () => undefined,
    }).statuses([RUN]);
    expect(blind.blind).toBeUndefined();
  });
});
