/**
 * The limits of a start by hand as `manualLimits` reads them (`docs/serve.md`, "The limits"): from the node's queue
 * inside the node, from the registry and the node's record outside it, and a refusal when the project's settings at
 * the host cannot be read. Every case keeps its state base in a temporary folder.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectHome } from "@kodel-ai/local";
import type { HostQueue, SessionListEntry } from "@kodel-ai/pipeline-core";
import { emptyRegistry, maxAgentsOf } from "@kodel-ai/pipeline-core/node";
import { manualLimits } from "../src/host-limits";

let dir: string;
let root: string;
let env: Record<string, string | undefined>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-host-limits-"));
  root = join(dir, "project");
  await mkdir(root, { recursive: true });
  env = { KODEL_STATE_DIR: join(dir, "state"), HOME: dir };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const live = (state: string) =>
  ({ id: state, status: { state }, worker: { wid: "w1" } }) as unknown as SessionListEntry;

describe("review manualLimits reads the limits of a start by hand", () => {
  test("review_manual_limits_outside_the_node_take_the_registry_default_and_count_live_sessions", async () => {
    const limits = await manualLimits({
      root,
      environment: env,
      sessions: async () => [live("running"), live("exited"), live("starting")],
    });
    expect(limits.sessions).toBe(2);
    expect(limits.executor).toEqual({ max_agents: maxAgentsOf(emptyRegistry()), others: 0 });
    expect(limits.project.max_runs).toBeGreaterThan(0);
  });

  test("review_manual_limits_count_no_session_when_the_records_cannot_be_listed", async () => {
    const limits = await manualLimits({
      root,
      environment: env,
      sessions: async () => {
        throw new Error("records unreadable");
      },
    });
    expect(limits.sessions).toBe(0);
  });

  test("review_manual_limits_inside_the_node_take_the_queue_load_and_the_other_projects", async () => {
    const asked: string[] = [];
    const queue = {
      load: () => ({ max_agents: 7 }),
      othersWorking: (project: string) => {
        asked.push(project);
        return 3;
      },
    } as unknown as HostQueue;
    const limits = await manualLimits({
      root,
      environment: env,
      sessions: async () => [live("running")],
      node: { project: "p1", queue },
    });
    expect(limits.executor).toEqual({ max_agents: 7, others: 3 });
    expect(limits.sessions).toBe(1);
    expect(asked).toEqual(["p1"]);
  });

  test("review_manual_limits_refuse_when_the_project_settings_cannot_be_read", async () => {
    const home = await projectHome(root, env);
    await mkdir(dirname(home.file), { recursive: true });
    await writeFile(home.file, "agents: [not: valid: yaml\n");
    await expect(
      manualLimits({ root, environment: env, sessions: async () => [] }),
    ).rejects.toThrow("the project's settings at the host cannot be read");
  });
});
