import { describe, expect, test } from "bun:test";
import { versionOlder } from "../src/agent-profiles";
import { claudeProfile } from "../src/claude-worker";
import { sdkVersionProblem } from "../src/worker-launcher-session";

const said = (stdout: string) => async () => ({ stdout, stderr: "", code: 0 });

describe("task_fhxb the engine is new enough for a background agent", () => {
  test("task_fhxb_versions_compare_by_number", () => {
    expect(versionOlder("2.1.259", "2.1.332")).toBe(true);
    expect(versionOlder("2.1.335", "2.1.332")).toBe(false);
    expect(versionOlder("2.1.332", "2.1.332")).toBe(false);
    expect(versionOlder("2.10.0", "2.9.9")).toBe(false);
    expect(versionOlder("nonsense", "2.1.332")).toBeUndefined();
  });

  test("task_fhxb_an_old_claude_is_refused_before_the_start_with_the_update_command", async () => {
    expect(
      await sdkVersionProblem(claudeProfile, "sdk", "claude", said("2.1.259 (Claude Code)\n")),
    ).toBe(
      "claude 2.1.259 is older than 2.1.332, which a background agent (worker: sdk) needs: run `claude update` on the node",
    );
  });

  test("task_fhxb_a_new_enough_or_unreadable_version_and_other_mechanisms_go_on", async () => {
    expect(
      await sdkVersionProblem(claudeProfile, "sdk", "claude", said("2.1.335 (Claude Code)")),
    ).toBeUndefined();
    expect(
      await sdkVersionProblem(claudeProfile, "sdk", "claude", said("Claude Code")),
    ).toBeUndefined();
    expect(
      await sdkVersionProblem(claudeProfile, "sdk", "claude", async () => {
        throw new Error("no such program");
      }),
    ).toBeUndefined();
    expect(
      await sdkVersionProblem(claudeProfile, "terminal", "claude", said("2.1.259")),
    ).toBeUndefined();
  });
});
