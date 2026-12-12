/**
 * What a sandbox leaves behind when a node or a holder dies (TASK-M4CA): the private homes of areas that are gone, the
 * containers of this node that run nothing any more, and the env files of `docker exec` a shim did not live to remove
 * (they hold the engine's tokens). The node sweeps them at its looks, whatever the mode is now: a person who changed
 * the mode leaves the other mode's leftovers too.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { type DockerDeps, dockerClientEnv } from "./docker";
import { LABEL_OWNER, ownerLabel } from "./docker-policy";
import { liveLeases } from "./leases";
import { AREA_MARKER, isInside, PRIVATE_HOMES, privateHomeFor, readPlainFile } from "./policy";

/** A home with no marker yet may be one being made right now: left alone while this young. */
const YOUNG_MS = 60 * 60_000;
/** An env file of a start is read by the client within moments: older ones are leftovers. */
const ENV_FILE_MS = 60_000;

const namesThisHome = (home: string, area: string): boolean =>
  isAbsolute(area) && basename(privateHomeFor("/", area)) === home;

/** Removes the private homes whose area is gone; returns how many. */
export function sweepPrivateHomes(stateBase: string, now: number = Date.now()): number {
  const base = join(stateBase, PRIVATE_HOMES);
  if (!existsSync(base)) return 0;
  let removed = 0;
  for (const name of readdirSync(base)) {
    const dir = join(base, name);
    if (!isInside(base, dir)) continue;
    // Read without waiting: the agent may have made its marker a FIFO, which would hold the node's sweep forever.
    const owner = readPlainFile(join(dir, AREA_MARKER))?.trim();
    // The home is the agent's, and so is its marker: it counts only when it names the area the home was made for
    // (the name of a home is made from its area), never another folder that happens to be there (`/`).
    if (owner !== undefined && owner !== "" && namesThisHome(name, owner) && existsSync(owner)) {
      continue;
    }
    if (owner === undefined) {
      try {
        if (now - statSync(dir).mtimeMs < YOUNG_MS) continue;
      } catch {
        continue;
      }
    }
    rmSync(dir, { recursive: true, force: true });
    removed++;
  }
  return removed;
}

/** Removes the env files of `docker exec` that outlived their start; returns how many. */
export function sweepDockerEnvFiles(stateBase: string, now: number = Date.now()): number {
  const dir = join(stateBase, "sandbox", "docker-env");
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs < ENV_FILE_MS) continue;
      rmSync(file, { force: true });
      removed++;
    } catch {
      // gone meanwhile
    }
  }
  return removed;
}

/** What the container's PID 1 and its sleep loop look like in `docker top`: nothing of an agent. */
const IDLE =
  /^((\/sbin\/docker-init|\/dev\/init|docker-init) -- sh -c trap |sh -c trap |sleep 3600$)/;

/**
 * Removes the containers of this node that no live session holds and that run nothing but their sleep loop (a holder
 * that died never removed its area's container), and those that stopped; returns how many. Without docker on the
 * machine: none.
 */
export function sweepDockerContainers(stateBase: string, deps: DockerDeps = {}): number {
  const docker = deps.docker ?? "docker";
  const run = (args: string[]) =>
    deps.run?.(args, 30_000) ??
    (() => {
      const r = spawnSync(docker, args, {
        encoding: "utf8",
        timeout: 30_000,
        env: dockerClientEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    })();
  const listed = run([
    "ps",
    "-a",
    "--filter",
    `label=${LABEL_OWNER}=${ownerLabel(stateBase)}`,
    "--format",
    "{{.Names}}",
  ]);
  if (listed.code !== 0) return 0;
  let removed = 0;
  for (const name of listed.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)) {
    const state = run(["inspect", "-f", "{{.State.Running}}", name]);
    const running = state.code === 0 && state.stdout.trim() === "true";
    if (running) {
      // A session holds it: its engine may only be asleep between turns.
      if (liveLeases(stateBase, name, deps.lease).length > 0) continue;
      // A running container is removed only when `top` answers and shows nothing but its sleep loop: an answer that
      // cannot be read keeps it.
      const top = run(["top", name, "-eo", "pid,args"]);
      if (top.code !== 0) continue;
      const processes = top.stdout
        .split("\n")
        .slice(1)
        .map((l) => l.trim().replace(/^\d+\s+/, ""))
        .filter(Boolean);
      if (processes.length === 0 || processes.some((args) => !IDLE.test(args))) continue;
    }
    if (run(["rm", "-f", name]).code === 0) removed++;
  }
  return removed;
}

export interface SweepResult {
  homes: number;
  containers: number;
  envFiles: number;
}

export function sweepSandbox(stateBase: string, deps: DockerDeps = {}): SweepResult {
  return {
    homes: sweepPrivateHomes(stateBase),
    envFiles: sweepDockerEnvFiles(stateBase),
    containers: sweepDockerContainers(stateBase, deps),
  };
}
