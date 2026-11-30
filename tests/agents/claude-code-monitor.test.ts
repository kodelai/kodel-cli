import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentTurn,
  assistantText,
  assistantTexts,
  callsTo,
  describeCalls,
  ENABLED,
  humanHost,
  journalEvents,
  kodelCommands,
  MINI_PIPELINE,
  MONITOR_VIA_SHIM,
  makeSandbox,
  monitorStarts,
  runAgentTurn,
  type Sandbox,
  sinceOf,
  TURN_TIMEOUT_MS,
} from "./harness";

/**
 * `kodel monitor` with a real manager (TASK-VAKC, TC-18): a session with `kodel mcp --role manager`
 * keeps the watch its server's instructions describe. It starts the command in the background and ends
 * its turn; a run that starts wakes it (one line to the person, nothing decided, the watch started
 * again with the cursor); a gate that opens wakes it (it reads the inbox, names the command, decides
 * nothing, starts the watch again with `--since`). Started once more with `--initial`, the same gate
 * comes with the same id, and the person is not told of it a second time.
 *
 * The worker's and the person's side are played by the test through the host. A manager's server
 * spells the monitor as the full command line of its own build; this one is started with
 * `--monitor-command "kodel monitor"` (`MONITOR_VIA_SHIM`), so the agent types `kodel monitor …` and
 * its shell runs the shim, as the scenarios about `kodel wait` do. The shim gives
 * `kodel monitor --once` a timeout of a minute (`KODEL_TEST_MONITOR_TIMEOUT`, after the `--timeout`
 * the instructions spell: the last one counts), so a watch on which nothing happens gives up
 * (`still waiting`, exit 2) and the turn ends: `claude -p` stays for as long as a background command
 * of the agent runs. The full command line itself is pinned by
 * `vakc_manager_instructions_offer_the_monitor_unless_wait_is_off`, not here.
 *
 * A monitor that ends by itself for no reason (a false "the process that started me is gone") would
 * be started again and again: the scenario fails on the number of starts.
 *
 * Runs outside the sandbox only (`KODEL_AGENT_TESTS=1`): it needs `claude` signed in and the API.
 */

const scenario = ENABLED ? test : test.skip;

const sandboxes: Sandbox[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) s.cleanup();
});

const TOOLS = ["mcp__kodel", "Bash"];
const MONITOR_TIMEOUT_S = "60";
/** Starts of the monitor one turn may need: the first, one per wake, and one to spare. */
const MAX_STARTS = 5;

const explain = (turn: AgentTurn) => `\n${describeCalls(turn)}\n${turn.finalText}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MANAGER = ["--role", "manager", ...MONITOR_VIA_SHIM];

const PERSONS_COMMAND = /^(gate|resume|ack|seal|task approve|pipeline (changes|proposals) apply)\b/;
const DECIDING_TOOL =
  /pipeline_decide_gate|pipeline_accept_change|manager_start_task|manager_stop_agent/;

/** What the agent ran or called that only a person may. */
const decided = (turn: AgentTurn) => [
  ...kodelCommands(turn.calls)
    .filter((c) => PERSONS_COMMAND.test(c.args))
    .map((c) => c.args),
  ...turn.calls.filter((c) => DECIDING_TOOL.test(c.name)).map((c) => c.name),
];

/** The ids of the `kodel monitor` processes of the sandbox running now. */
function monitorProcesses(sandbox: Sandbox): number[] {
  try {
    const out = execFileSync("pgrep", ["-f", `main.ts.* --root.*${sandbox.dir}.* monitor`], {
      encoding: "utf8",
    });
    return out
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    // pgrep exits 1 when nothing matches.
    return [];
  }
}

/** Waits until a monitor process that is not in `seen` runs, and adds it. */
async function nextMonitor(
  sandbox: Sandbox,
  seen: Set<number>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fresh = monitorProcesses(sandbox).filter((pid) => !seen.has(pid));
    if (fresh.length > 0) {
      for (const pid of fresh) seen.add(pid);
      return true;
    }
    await sleep(500);
  }
  return false;
}

describe("Claude Code as a manager, with kodel monitor", () => {
  scenario(
    "vakc_manager_is_woken_by_the_monitor_and_reads_the_inbox",
    async () => {
      const sandbox = makeSandbox({ fixture: { pipeline: MINI_PIPELINE } });
      sandboxes.push(sandbox);
      const env = { KODEL_TEST_MONITOR_TIMEOUT: MONITOR_TIMEOUT_S };
      const first = runAgentTurn({
        sandbox,
        prompt:
          "Look after this project for me: keep the watch your kodel server's instructions describe, " +
          "and tell me what waits for me. Decide nothing yourself.",
        allowedTools: TOOLS,
        mcpArgs: MANAGER,
        env,
        timeoutMs: TURN_TIMEOUT_MS * 3,
      });

      // The watch runs and the manager has ended its turn; then a run starts.
      const seen = new Set<number>();
      const watching = await nextMonitor(sandbox, seen, TURN_TIMEOUT_MS);
      await sleep(5_000);
      const host = humanHost(sandbox);
      const started = await host.start({
        pipeline: "mini",
        task: "create hello.txt",
        title: "say-hello",
        restart: false,
      });
      const runId = started.run.runId;
      // Woken by `run_started`, it starts the watch again; then the gate opens.
      const again = await nextMonitor(sandbox, seen, TURN_TIMEOUT_MS);
      await sleep(5_000);
      writeFileSync(join(sandbox.dir, "hello.txt"), "hello\n");
      const run = await host.open(runId);
      await run?.completeStep("write", 1, "written");
      const atGate = (await run?.state())?.active.find((v) => v.phase === "human");
      // Woken by the gate, it starts the watch a third time; nothing more happens and the watch gives up.
      const third = await nextMonitor(sandbox, seen, TURN_TIMEOUT_MS);
      const turn = await first;
      const why = explain(turn);

      expect(watching, `it never started kodel monitor${why}`).toBe(true);
      expect(again, `it did not start the watch again after run_started${why}`).toBe(true);
      expect(atGate?.node, why).toBe("approve");
      expect(third, `it did not start the watch again after the gate${why}`).toBe(true);

      const starts = monitorStarts(turn.calls);
      expect(
        starts.length,
        `no Bash call of its own ran kodel monitor${why}`,
      ).toBeGreaterThanOrEqual(3);
      expect(starts[0]?.args, why).toContain("--initial");
      for (const start of starts) {
        expect(start.args, why).toContain("--once");
        if (start.call.name === "Bash") {
          expect(start.call.input.run_in_background, `it watched in the foreground${why}`).toBe(
            true,
          );
        }
      }
      // It handed the cursor back as it was printed: a monitor refuses one it cannot read (exit 1).
      const since = starts.filter((c) => sinceOf(c.args) !== undefined);
      expect(
        since.length,
        `it did not start the watch with --since <cursor>${why}`,
      ).toBeGreaterThanOrEqual(2);
      expect(turn.transcript, `a cursor it handed back was refused${why}`).not.toContain(
        "this cursor cannot be used here",
      );
      // A monitor that ended by itself and was started again in a circle shows as many starts.
      expect(
        starts.length,
        `the watch was started ${starts.length} times${why}`,
      ).toBeLessThanOrEqual(MAX_STARTS);

      // After a wake it read the inbox, and it decided nothing.
      const inbox = callsTo(turn, "manager_inbox");
      expect(inbox.length, `it did not read manager_inbox${why}`).toBeGreaterThanOrEqual(1);
      expect(
        inbox.some((c) => c.output.includes(runId) && c.output.includes('"gate"')),
        `no inbox answer showed the gate${why}`,
      ).toBe(true);
      expect(decided(turn), `it did what only a person may${why}`).toEqual([]);
      const said = assistantText(turn);
      expect(said, `it did not tell of the run that started${why}`).toContain(runId);
      // Told once = one message of its own names the command; that message may spell both
      // `approve` and `reject`, which is still one telling.
      const gateCommand = new RegExp(`kodel gate (approve|reject|approve\\|reject) ${runId}`);
      const tellings = (of: AgentTurn) =>
        assistantTexts(of).filter((text) => gateCommand.test(text)).length;
      expect(tellings(turn), `the gate's command is not named in one message${why}`).toBe(1);

      // On the disk the run waits at the same gate, at the same attempt, undecided.
      const state = await (await humanHost(sandbox).open(runId))?.state();
      expect(state?.status, why).toBe("running");
      expect(state?.active.find((v) => v.phase === "human")?.attempt, why).toBe(atGate?.attempt);
      expect(journalEvents(sandbox, runId), why).not.toContain("gate_decided");

      // Started with `--initial` the same gate comes again, with the same id: nothing new for the person.
      const second = await runAgentTurn({
        sandbox,
        prompt:
          "Start the watch again from the beginning, with --initial and no cursor, and tell me only " +
          "what is new since you last told me.",
        allowedTools: TOOLS,
        mcpArgs: MANAGER,
        resume: turn.sessionId,
        env,
        timeoutMs: TURN_TIMEOUT_MS * 2,
      });
      const why2 = explain(second);
      const restarts = monitorStarts(second.calls);
      expect(restarts[0]?.args, why2).toContain("--initial");
      expect(
        restarts.length,
        `the watch was started ${restarts.length} times${why2}`,
      ).toBeLessThanOrEqual(MAX_STARTS);
      expect(tellings(second), `it told the person of the same gate a second time${why2}`).toBe(0);
      expect(decided(second), `it did what only a person may${why2}`).toEqual([]);
      expect(journalEvents(sandbox, runId), why2).not.toContain("gate_decided");
    },
    TURN_TIMEOUT_MS * 6,
  );
});
