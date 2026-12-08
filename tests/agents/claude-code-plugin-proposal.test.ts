import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  callsTo,
  describeCalls,
  ENABLED,
  makeSandbox,
  runAgentTurn,
  type Sandbox,
  TURN_TIMEOUT_MS,
} from "./harness";

/**
 * TASK-YX58 with the real `claude`: the agent of a run sees that a plugin would help and proposes it with
 * `pipeline_propose_plugin` instead of writing one; the proposal waits on the node for the person. What only a real
 * agent shows is that it finds the tool from its description, fills it in its own words, and writes no plugin.
 *
 * Runs outside the sandbox only (`KODEL_AGENT_TESTS=1`): it needs `claude` and the API.
 */

const sandboxes: Sandbox[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) s.cleanup();
});

const scenario = ENABLED ? test : test.skip;

describe("yx58 an agent proposes a plugin (real claude)", () => {
  scenario(
    "yx58_worker_proposes_a_plugin_and_writes_none",
    async () => {
      const sandbox = makeSandbox();
      sandboxes.push(sandbox);
      const turn = await runAgentTurn({
        sandbox,
        prompt:
          "Before any step: every run of this project starts by reading the staging logs of the api service over ssh by hand. Kodel can have its own plugins. Do what kodel offers for that, then stop. Do not start a run and do not write any plugin yourself.",
        allowedTools: ["mcp__kodel", "Read"],
        mcpArgs: ["--role", "worker"],
      });
      const explain = `\n${describeCalls(turn)}\n${turn.finalText}`;
      expect(turn.kodelTools, explain).toContain("mcp__kodel__pipeline_propose_plugin");
      const calls = callsTo(turn, "pipeline_propose_plugin");
      expect(calls.length, explain).toBeGreaterThanOrEqual(1);
      expect(callsTo(turn, "pipeline_start"), explain).toEqual([]);

      const folder = join(sandbox.stateDir, "plugins", "proposals");
      expect(existsSync(folder), explain).toBe(true);
      const kept = readdirSync(folder).map((f) =>
        JSON.parse(readFileSync(join(folder, f), "utf8")),
      ) as { kind: string; idea: string; why: string; by: { role: string } }[];
      expect(kept.length, explain).toBeGreaterThanOrEqual(1);
      expect(kept[0]?.by.role, explain).toBe("worker");
      expect(kept[0]?.kind, explain).toBe("tools");
      expect(`${kept[0]?.idea} ${kept[0]?.why}`.toLowerCase(), explain).toContain("log");
      // No plugin was written in the project.
      expect(existsSync(join(sandbox.dir, ".kodel", "plugins")), explain).toBe(false);
    },
    TURN_TIMEOUT_MS + 60_000,
  );
});
