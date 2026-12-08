// TASK-M4CA: an area's container outlives every session that works in it, not only the first that ends.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_SANDBOX_DEFAULTS } from "@kodel-ai/pipeline-core";
import {
  containerName,
  createDockerSandbox,
  detectDockerBackend,
  liveLeases,
  sweepDockerContainers,
  takeLease,
} from "../src/sandbox";

const base = () => realpathSync(mkdtempSync(join(tmpdir(), "m4ca-lease-")));
const KEY = "kodel-area-0123456789ab";

/** A fake docker: records the commands, and answers `ps`, `inspect` and `top` as one idle running container. */
const fakeDocker = (name: string) => {
  const calls: string[][] = [];
  const run = (args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === "ps") return { code: 0, stdout: `${name}\n`, stderr: "" };
    if (args[0] === "inspect") return { code: 0, stdout: "true\n", stderr: "" };
    if (args[0] === "top") return { code: 0, stdout: "PID COMMAND\n1 sleep 3600\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const removed = () => calls.filter((c) => c[0] === "rm" && c.includes(name)).length;
  return { run, calls, removed };
};

describe("TASK-M4CA leases of an area", () => {
  test("m4ca_lease_the_last_live_session_releases_the_area", async () => {
    const state = base();
    const first = await takeLease(state, KEY);
    const second = await takeLease(state, KEY);
    let released = 0;
    await first.end(() => {
      released++;
    });
    expect(released).toBe(0);
    expect(liveLeases(state, KEY)).toEqual([process.pid]);
    await second.end(() => {
      released++;
    });
    expect(released).toBe(1);
    // Ending twice is a no-op.
    await second.end(() => {
      released++;
    });
    expect(released).toBe(1);
  });

  test("m4ca_lease_of_a_dead_holder_does_not_keep_the_area", async () => {
    const state = base();
    const dead = 2_000_000_000;
    await takeLease(state, KEY, { pid: dead });
    const mine = await takeLease(state, KEY);
    let released = 0;
    await mine.end(() => {
      released++;
    });
    expect(released).toBe(1);
    // The dead one's file is gone with the look.
    expect(
      readdirSync(join(state, "sandbox", "leases", KEY)).filter((n) => !n.startsWith(".")),
    ).toEqual([]);
  });

  test("m4ca_lease_breaks_a_lock_left_by_a_dead_process", async () => {
    const state = base();
    const lock = join(state, "sandbox", "leases", KEY, ".lock");
    mkdirSync(lock, { recursive: true });
    utimesSync(lock, new Date(0), new Date(0));
    const lease = await takeLease(state, KEY);
    expect(liveLeases(state, KEY)).toEqual([process.pid]);
    await lease.end(() => {});
    expect(existsSync(lock)).toBe(false);
  });

  test("m4ca_lease_refuses_a_key_that_names_a_path", async () => {
    const state = base();
    await expect(takeLease(state, "../x")).rejects.toThrow(/bad key/);
  });

  test("m4ca_docker_hold_removes_the_container_with_the_last_session_only", async () => {
    const top = base();
    const home = join(top, "home");
    const state = join(home, ".kodel");
    const area = join(home, "code", "repo");
    mkdirSync(area, { recursive: true });
    const name = containerName(area);
    const docker = fakeDocker(name);
    const sandbox = createDockerSandbox(
      {
        stateBase: state,
        settings: { image: "kodel/agent:1", ...DOCKER_SANDBOX_DEFAULTS },
        homeDir: home,
      },
      { run: docker.run },
    );
    const run = await sandbox.hold?.(area);
    const session = await sandbox.hold?.(area);
    await session?.release();
    expect(docker.removed()).toBe(0);
    await run?.release();
    expect(docker.removed()).toBe(1);
  });

  test("m4ca_sweep_keeps_an_idle_container_a_live_session_holds", async () => {
    const state = base();
    const name = "kodel-area-aaaaaaaaaaaa";
    const docker = fakeDocker(name);
    const lease = await takeLease(state, name);
    expect(sweepDockerContainers(state, { run: docker.run })).toBe(0);
    await lease.end(() => {});
    expect(sweepDockerContainers(state, { run: docker.run })).toBe(1);
  });
});

const settings = {
  image: process.env.KODEL_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim",
  ...DOCKER_SANDBOX_DEFAULTS,
};
const ready = detectDockerBackend(settings);
const skip = ready.ok ? undefined : `docker is not usable here: ${ready.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_DOCKER === "1")
    throw new Error(`docker lease tests cannot run: ${skip}`);
  console.log(`docker lease tests skipped: ${skip}`);
}

describe("TASK-M4CA leases on a real container", () => {
  test.skipIf(skip !== undefined)(
    "m4ca_docker_second_session_survives_the_first_ending",
    async () => {
      const top = base();
      const home = join(top, "home");
      const state = join(home, ".kodel");
      const area = join(home, "code", "repo");
      mkdirSync(area, { recursive: true });
      // Two holders of one area, as a run's agent and a session started in its worktree: each its own sandbox.
      const agent = createDockerSandbox({ stateBase: state, settings, homeDir: home });
      const session = createDockerSandbox({ stateBase: state, settings, homeDir: home });
      const agentHold = await agent.hold?.(area);
      const sessionHold = await session.hold?.(area);
      const exec = (script: string) => {
        const w = agent.wrap({ argv: ["/bin/sh", "-c", script], cwd: area, env: {}, area });
        return spawnSync(w.argv[0] as string, w.argv.slice(1), {
          cwd: w.cwd,
          env: w.env,
          encoding: "utf8",
          timeout: 120_000,
        });
      };
      const running = () =>
        spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", containerName(area)], {
          encoding: "utf8",
        }).stdout.trim() === "true";
      try {
        expect(exec("echo CTL_OK").stdout).toContain("CTL_OK");
        await sessionHold?.release();
        expect(running()).toBe(true);
        expect(exec("echo STILL_HERE").stdout).toContain("STILL_HERE");
        await agentHold?.release();
        expect(running()).toBe(false);
      } finally {
        await agent.release(area).catch(() => {});
        rmSync(top, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
