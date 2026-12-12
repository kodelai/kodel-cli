/**
 * TASK-M4CA: the `docker` sandbox. The argv of `docker run` carries its hardening whatever the settings (ported from
 * Kodel Server's unit tests); and, where a Docker daemon answers, a command really runs in the area's container
 * through the shim: it writes its area, sees nothing of the home folder or the state base, and a stop of the shim
 * stops it inside the container.
 *
 * The real part is skipped where Docker does not answer or the image is not on the machine (`KODEL_DOCKER_TEST_IMAGE`,
 * `node:22-bookworm-slim` by default); `KODEL_REQUIRE_DOCKER=1` makes that a failure.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_SANDBOX_DEFAULTS, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  buildKillArgs,
  buildRunArgs,
  containerName,
  createDockerSandbox,
  detectDockerBackend,
  envFileContent,
} from "../src/sandbox";

const IMAGE = process.env.KODEL_DOCKER_TEST_IMAGE ?? "node:22-bookworm-slim";
const settings = { image: IMAGE, ...DOCKER_SANDBOX_DEFAULTS };

describe("TASK-M4CA docker sandbox: the argv", () => {
  test("m4ca_docker_run_is_always_hardened", () => {
    const args = buildRunArgs({
      name: "kodel-area-x",
      area: "/w/a",
      uid: 501,
      gid: 20,
      owner: "o",
      settings: { image: "img:1", memory: "1g", pids: 64, cpus: 1 },
      mounts: [{ path: "/w/a", readOnly: false }],
    });
    for (const flag of [
      "--init",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args.join(" ")).toContain("--memory 1g --memory-swap 1g");
    expect(args.join(" ")).toContain("--pids-limit 64");
    expect(args.join(" ")).toContain("--user 501:20");
    expect(args).not.toContain("--privileged");
    expect(args.join(" ")).not.toContain("docker.sock");
    expect(args).toContain("type=bind,source=/w/a,target=/w/a");
  });

  test("m4ca_docker_refuses_flags_disguised_as_an_image_or_a_path", () => {
    const base = {
      name: "n",
      area: "/w/a",
      uid: 1,
      gid: 1,
      owner: "o",
      settings: { image: "--privileged", memory: "1g", pids: 64, cpus: 1 },
      mounts: [],
    };
    expect(() => buildRunArgs(base)).toThrow(/image/);
    expect(() =>
      buildRunArgs({
        ...base,
        settings: { ...base.settings, image: "ok:1" },
        mounts: [{ path: "/w/a,source=/", readOnly: false }],
      }),
    ).toThrow(/cannot be mounted/);
    expect(() => buildKillArgs("n", "id", "TERM; rm")).toThrow(/signal/);
    expect(() => envFileContent({ A: "x\ny" })).toThrow(/line break/);
    expect(envFileContent({ PATH: "/host", A: "1" })).toBe("A=1\n");
  });

  test("m4ca_docker_backend_fails_closed_without_a_daemon", () => {
    const state = detectDockerBackend(settings, {
      run: () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }),
    });
    expect(state.ok).toBe(false);
    expect(state.ok ? "" : state.reason).toContain("does not answer");
  });
});

const ready = detectDockerBackend(settings);
const skip = ready.ok ? undefined : `docker is not usable here: ${ready.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_DOCKER === "1")
    throw new Error(`docker sandbox tests cannot run: ${skip}`);
  console.log(`docker sandbox tests skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

describe("TASK-M4CA docker sandbox: a real container", () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "m4d-")));
  const home = join(top, "home");
  const state = join(home, ".kodel");
  const area = join(home, "code", "repo");
  let sandbox: ProcessSandbox | undefined;
  afterAll(async () => {
    await sandbox?.release(area).catch(() => {});
    rmSync(top, { recursive: true, force: true });
  });

  const run = (script: string): { stdout: string; status: number | null } => {
    sandbox ??= createDockerSandbox({ stateBase: state, settings, homeDir: home });
    const wrapped = sandbox.wrap({ argv: ["/bin/sh", "-c", script], cwd: area, env: {}, area });
    const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
      cwd: wrapped.cwd,
      env: wrapped.env,
      encoding: "utf8",
      timeout: 120_000,
    });
    return { stdout: r.stdout ?? "", status: r.status };
  };

  real(
    "m4ca_docker_command_writes_its_area_and_sees_no_home",
    () => {
      for (const dir of [area, join(home, ".ssh"), state]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(home, ".ssh", "id_ed25519"), "m4ca-docker-canary");
      writeFileSync(join(state, "projects.yaml"), "m4ca-docker-registry");
      const r = run(
        `echo hello > greeting.txt; cat '${home}/.ssh/id_ed25519' 2>/dev/null; cat '${state}/projects.yaml' 2>/dev/null; touch /etc/x 2>/dev/null && echo ROOT_WRITABLE; echo "HOME=$HOME"; ls /var/run/docker.sock 2>/dev/null && echo SOCK`,
      );
      expect(readFileSync(join(area, "greeting.txt"), "utf8")).toBe("hello\n");
      expect(r.stdout).not.toContain("m4ca-docker-canary");
      expect(r.stdout).not.toContain("m4ca-docker-registry");
      expect(r.stdout).not.toContain("ROOT_WRITABLE");
      expect(r.stdout).not.toContain("SOCK");
      expect(r.stdout).toContain(`HOME=${join(state, "sandbox", "homes")}`);
    },
    240_000,
  );

  real(
    "m4ca_docker_reaches_a_port_of_the_containers_loopback",
    async () => {
      mkdirSync(area, { recursive: true });
      sandbox ??= createDockerSandbox({ stateBase: state, settings, homeDir: home });
      // A server only the container's own loopback hears (as codex's app-server and opencode's server listen).
      const wrapped = sandbox.wrap({
        argv: [
          "node",
          "-e",
          'require("node:http").createServer((q,s)=>s.end("inside "+q.url)).listen(47321,"127.0.0.1")',
        ],
        cwd: area,
        env: {},
        area,
      });
      const server = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        stdio: "ignore",
      });
      try {
        await new Promise((done) => setTimeout(done, 2_500));
        const reached = await sandbox.reach?.(area, 47321);
        if (reached === undefined) throw new Error("docker must reach a port inside");
        try {
          for (const path of ["/one", "/two"]) {
            const text = await (await fetch(`http://127.0.0.1:${reached.port}${path}`)).text();
            expect(text).toBe(`inside ${path}`);
          }
        } finally {
          reached.close();
        }
      } finally {
        server.kill("SIGTERM");
      }
    },
    240_000,
  );

  real(
    "m4ca_docker_stop_of_the_shim_stops_the_command_inside",
    async () => {
      mkdirSync(area, { recursive: true });
      sandbox ??= createDockerSandbox({ stateBase: state, settings, homeDir: home });
      const wrapped = sandbox.wrap({
        argv: ["/bin/sh", "-c", "sleep 300; echo survived > survived.txt"],
        cwd: area,
        env: {},
        area,
      });
      const child = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        stdio: "ignore",
      });
      await new Promise((done) => setTimeout(done, 3_000));
      child.kill("SIGTERM");
      await new Promise((done) => child.once("exit", done));
      const name = containerName(area);
      const ps = spawnSync(
        "docker",
        ["exec", name, "sh", "-c", "ps -eo args 2>/dev/null || ls /proc"],
        {
          encoding: "utf8",
        },
      );
      expect(ps.stdout).not.toContain("sleep 300");
      expect(existsSync(join(area, "survived.txt"))).toBe(false);
    },
    240_000,
  );
});
