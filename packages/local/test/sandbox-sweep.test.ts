// TASK-M4CA: what a sandbox leaves behind when a holder or the node dies is swept, and nothing of a live area is.
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_SANDBOX_DEFAULTS } from "@kodel-ai/pipeline-core";
import {
  containerName,
  createDockerSandbox,
  detectDockerBackend,
  privateHomeFor,
  sweepDockerContainers,
  sweepDockerEnvFiles,
  sweepPrivateHomes,
} from "../src/sandbox";

const base = () => realpathSync(mkdtempSync(join(tmpdir(), "m4ca-sweep-")));
const old = (path: string) => utimesSync(path, new Date(0), new Date(0));

describe("TASK-M4CA sweep of the sandbox's leftovers", () => {
  test("m4ca_sweep_removes_homes_of_areas_gone_and_keeps_live_ones", () => {
    const state = base();
    const homes = join(state, "sandbox", "homes");
    const area = join(state, "..", `m4ca-area-${Date.now()}`);
    mkdirSync(area, { recursive: true });
    // A home is named after its area: a marker counts only in the home of the area it names.
    const live = privateHomeFor(state, area);
    const gone = privateHomeFor(state, join(area, "no-such"));
    const fresh = join(homes, "fresh");
    const stale = join(homes, "stale");
    for (const dir of [live, gone, fresh, stale]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(live, ".area"), `${area}\n`);
    writeFileSync(join(gone, ".area"), `${join(area, "no-such")}\n`);
    old(stale); // no marker, and old: a home never finished
    expect(sweepPrivateHomes(state)).toBe(2);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(fresh)).toBe(true); // no marker, but young: maybe being made now
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    rmSync(area, { recursive: true, force: true });
  });

  test("m4ca_sweep_removes_env_files_a_shim_did_not_live_to_remove", () => {
    const state = base();
    const dir = join(state, "sandbox", "docker-env");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "old.env"), "TOKEN=x\n");
    writeFileSync(join(dir, "new.env"), "TOKEN=y\n");
    old(join(dir, "old.env"));
    expect(sweepDockerEnvFiles(state)).toBe(1);
    expect(existsSync(join(dir, "new.env"))).toBe(true);
  });

  test("m4ca_sweep_without_docker_removes_no_container", () => {
    expect(
      sweepDockerContainers(base(), { run: () => ({ code: 1, stdout: "", stderr: "no docker" }) }),
    ).toBe(0);
  });

  const IMAGE = process.env.KODEL_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim";
  const settings = { image: IMAGE, ...DOCKER_SANDBOX_DEFAULTS };
  const ready = detectDockerBackend(settings).ok;
  test.skipIf(!ready)(
    "m4ca_sweep_removes_an_idle_container_and_keeps_a_busy_one",
    async () => {
      const top = base();
      const home = join(top, "home");
      const state = join(home, ".kodel");
      const idleArea = join(home, "idle");
      const busyArea = join(home, "busy");
      for (const dir of [idleArea, busyArea, state]) mkdirSync(dir, { recursive: true });
      const sandbox = createDockerSandbox({ stateBase: state, settings, homeDir: home });
      // One container made for a start that ended (its holder died before removing it), one with a start running.
      const idle = sandbox.wrap({ argv: ["true"], cwd: idleArea, env: {}, area: idleArea });
      spawnSync(idle.argv[0] as string, idle.argv.slice(1), { cwd: idle.cwd, env: idle.env });
      const busy = sandbox.wrap({ argv: ["sleep", "120"], cwd: busyArea, env: {}, area: busyArea });
      const running = spawn(busy.argv[0] as string, busy.argv.slice(1), {
        cwd: busy.cwd,
        env: busy.env,
        stdio: "ignore",
      });
      try {
        await new Promise((done) => setTimeout(done, 3_000));
        expect(sweepDockerContainers(state)).toBe(1);
        const names = spawnSync("docker", ["ps", "-a", "--format", "{{.Names}}"], {
          encoding: "utf8",
        }).stdout;
        expect(names).not.toContain(containerName(idleArea));
        expect(names).toContain(containerName(busyArea));
      } finally {
        running.kill("SIGTERM");
        await sandbox.release(busyArea);
        await sandbox.release(idleArea);
        rmSync(top, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
