import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { NOT_A_SIGN_OF_LIFE, type ServeConfig } from "@kodel-ai/pipeline-core/serve";
import type { z } from "zod";
import {
  CONFIG_FILE,
  DEFAULT_AGENTS,
  DEFAULT_SERVE,
  loadConfig,
  movedWords,
  type serveRulesOf,
  type serveSchema,
} from "../src";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-config-serve-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = (text: string) => writeFile(join(dir, CONFIG_FILE), text);
const refusal = async (text: string): Promise<KodelError> => {
  await write(text);
  const error = await loadConfig(dir).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(KodelError);
  return error as KodelError;
};

// The zod shape with its defaults is the core type: a key added to one and not the other fails to compile.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _shapeIsTheCoreType: Same<ReturnType<typeof serveRulesOf>, ServeConfig> = true;
// The keys that moved to the host are accepted and not read.
// So is `enabled`, which the node's autostart replaced; `no_rule` is made, not written.
const _inputKeys: Same<
  Exclude<keyof z.infer<typeof serveSchema>, "enabled" | "max_workers" | "max_runs">,
  Exclude<keyof ServeConfig, "no_rule">
> = true;

describe("the serve block of the config (T-44)", () => {
  test("t44_serve_block_defaults_and_strict_keys", async () => {
    expect((await loadConfig(dir)).serve).toEqual({
      stalled_after_s: 1800,
      start: [],
      no_rule: "no serve.start rule in .kodel/config.yaml",
    });
    expect(DEFAULT_SERVE).toEqual((await loadConfig(dir)).serve);
    await write("version: 1\n");
    expect((await loadConfig(dir)).serve).toEqual(DEFAULT_SERVE);

    await write(
      [
        "serve:",
        "  stalled_after_s: 0",
        "  start:",
        "    - pipeline: dev",
        "      match:",
        "        status: [todo]",
        "        priority: [urgent, high]",
        "        parent: TASK-AB12",
        "    - pipeline: triage",
        "      match:",
        "        approval: any",
        "",
      ].join("\n"),
    );
    expect((await loadConfig(dir)).serve).toEqual({
      stalled_after_s: 0,
      start: [
        {
          pipeline: "dev",
          match: {
            status: ["todo"],
            priority: ["urgent", "high"],
            parent: "TASK-AB12",
            approval: "required",
          },
        },
        { pipeline: "triage", match: { approval: "any" } },
      ],
    });
    // An empty match is every `todo` task that needs no approval.
    await write("serve:\n  start:\n    - pipeline: dev\n");
    expect((await loadConfig(dir)).serve.start).toEqual([
      { pipeline: "dev", match: { approval: "required" } },
    ]);
    // An empty list starts nothing, and is the person's choice: no rule is made for it (TASK-ZDXQ).
    await write("serve:\n  start: []\n");
    expect((await loadConfig(dir)).serve).toEqual({ stalled_after_s: 1800, start: [] });

    // Strict at every level, and the refusal names the key.
    for (const [text, key] of [
      ["serve:\n  enable: true\n", "enable"],
      ["serve:\n  start:\n    - pipeline: dev\n      when: always\n", "when"],
      ["serve:\n  start:\n    - pipeline: dev\n      match:\n        state: [todo]\n", "state"],
    ] as const) {
      const error = await refusal(text);
      expect(error.code).toBe("CONFIG_INVALID");
      expect(error.message).toContain(key);
    }
    // Bounds.
    for (const text of [
      "serve:\n  stalled_after_s: -1\n",
      "serve:\n  stalled_after_s: 86401\n",
      "serve:\n  start:\n    - match: {}\n",
      // The old shape, one rule and not a list.
      "serve:\n  start:\n    pipeline: dev\n",
      "serve:\n  start:\n    - pipeline: dev\n      match:\n        approval: never\n",
    ]) {
      expect((await refusal(text)).code).toBe("CONFIG_INVALID");
    }
    await write("serve:\n  stalled_after_s: 86400\n");
    expect((await loadConfig(dir)).serve.stalled_after_s).toBe(86400);
  });

  test("t44_ph1exec_moved_limits_are_passed_over_and_named", async () => {
    // A config written before the limits moved to the host still opens; the keys are not read, and the config says
    // which they are so the node can say where each went.
    await write(
      "serve:\n  enabled: true\n  max_workers: 2\n  max_runs: 3\nagents:\n  max_parallel: 4\n",
    );
    const config = await loadConfig(dir);
    expect(config.serve).toEqual(DEFAULT_SERVE);
    expect(config.agents.max_parallel).toBe(DEFAULT_AGENTS.max_parallel);
    expect(config.moved).toEqual([
      "serve.enabled",
      "serve.max_workers",
      "serve.max_runs",
      "agents.max_parallel",
    ]);
    expect(movedWords(config.moved ?? [])).toContain(
      "executor.max_agents in the node's projects.yaml",
    );
    // TASK-ZDXQ: whether the node starts tasks is its own setting now, said where it went.
    expect(movedWords(["serve.enabled"])).toContain("autostart setting (projects.yaml)");
    await write("serve:\n  stalled_after_s: 60\n");
    expect((await loadConfig(dir)).moved).toBeUndefined();
  });

  test("t44_release_note_promises_are_pinned", async () => {
    // What an older kodel says about the block is what this one says about any key it does not know.
    const error = await refusal("serve_v2:\n  enabled: true\n");
    expect(error.message).toContain(
      "unknown key: serve_v2; is the file written for a newer kodel? upgrade kodel or remove the key",
    );
    // The readers that date a wait by the last sign of life leave the note out.
    expect(NOT_A_SIGN_OF_LIFE).toEqual([
      "agent_session_named",
      "worker_note",
      "agent_stopped",
      "manager_command",
      "repo_added",
      "repo_requested",
    ]);
  });
});
