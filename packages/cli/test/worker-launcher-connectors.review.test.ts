/**
 * Review 2026-12-11 (cli-agents): the connectors' tools a run's agent is allowed (TASK-YX58), merged into the engine's
 * allow list by the session launcher (`worker-launcher-session.ts`): a connector's tool is named, a name that is one of
 * the person's decisions stays denied, and a list that cannot be read adds nothing (the agent still starts).
 */
import { describe, expect, test } from "bun:test";
import type { UnattendedEngines } from "@kodel-ai/local";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import type { Exec } from "../src/claude-worker";
import { createSessionWorkerLauncher } from "../src/worker-launcher-session";

const RUN = "r_0mwwhh8jl_8hsz";

function launcherWith(
  adapter: ScriptedSessionAdapter,
  connectorTools?: () => Promise<readonly string[]>,
) {
  const exec: Exec = async (file) =>
    file === "claude"
      ? { stdout: `{"loggedIn":true}\n`, stderr: "", code: 0 }
      : { stdout: "[]", stderr: "", code: 0 };
  return createSessionWorkerLauncher({
    adapter,
    self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
    root: "/proj",
    stateBase: "/home/u/.kodel",
    environment: { PATH: "/usr/bin:/bin", HOME: "/home/u" },
    rules: [],
    servedTools: ["pipeline_next_step", "pipeline_complete_step"],
    which: async (name) => (name === "claude" ? "/usr/bin/claude" : undefined),
    exec,
    platform: "darwin",
    clock: () => 1_000,
    uuid: () => "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c",
    engines: async (): Promise<UnattendedEngines> => ({
      ok: true,
      engines: { claude: { worker: "sdk" } },
    }),
    ptyProbe: () => ({ ok: true }),
    ...(connectorTools === undefined ? {} : { connectorTools }),
  });
}

/** The comma-separated list that follows `flag` in the argv of the one session started. */
function listAfter(adapter: ScriptedSessionAdapter, flag: string): string[] {
  const argv = adapter.specs[0]?.argv ?? [];
  const at = argv.indexOf(flag);
  if (at < 0) throw new Error(`no ${flag} in the argv`);
  return (argv[at + 1] ?? "").split(",");
}

describe("review: the connectors' tools in the allow list of a run's agent", () => {
  test("review_connector_tools_are_allowed_beside_kodels_own", async () => {
    const adapter = new ScriptedSessionAdapter();
    await launcherWith(adapter, async () => ["github__list_issues", "github__comment"]).start({
      runId: RUN,
      workdir: "/proj/wt",
      title: "t",
    });
    const allowed = listAfter(adapter, "--allowedTools");
    expect(allowed).toContain("mcp__kodel__pipeline_next_step");
    expect(allowed).toContain("mcp__kodel__github__list_issues");
    expect(allowed).toContain("mcp__kodel__github__comment");
    // Merged without duplicates.
    expect(new Set(allowed).size).toBe(allowed.length);
  });

  test("review_a_connector_tool_named_like_a_persons_decision_stays_denied", async () => {
    const adapter = new ScriptedSessionAdapter();
    await launcherWith(adapter, async () => [
      "pipeline_decide_gate",
      "pipeline_accept_change",
      "manager_cancel_run",
    ]).start({ runId: RUN, workdir: "/proj/wt", title: "t" });
    const allowed = listAfter(adapter, "--allowedTools");
    const denied = listAfter(adapter, "--disallowedTools");
    for (const name of [
      "mcp__kodel__pipeline_decide_gate",
      "mcp__kodel__pipeline_accept_change",
      "mcp__kodel__manager_cancel_run",
    ]) {
      expect(allowed).not.toContain(name);
      expect(denied).toContain(name);
    }
  });

  test("review_a_connector_list_that_cannot_be_read_adds_nothing_and_the_agent_starts", async () => {
    const without = new ScriptedSessionAdapter();
    await launcherWith(without).start({ runId: RUN, workdir: "/proj/wt", title: "t" });
    const failing = new ScriptedSessionAdapter();
    await launcherWith(failing, async () => {
      throw new Error("the connectors' catalog cannot be read");
    }).start({ runId: RUN, workdir: "/proj/wt", title: "t" });
    expect(failing.specs).toHaveLength(1);
    expect(listAfter(failing, "--allowedTools")).toEqual(listAfter(without, "--allowedTools"));
  });
});
