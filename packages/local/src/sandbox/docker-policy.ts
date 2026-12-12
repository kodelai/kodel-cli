/**
 * The pure parts of the `docker` sandbox (TASK-M4CA), ported from Kodel Server's runner (`docker-policy.ts`):
 * names, labels and the argv of `docker run` and `docker exec`. Nothing here starts anything, so the hardening flags
 * are pinned by unit tests.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { DockerSandboxSettings } from "@kodel-ai/pipeline-core";

export const LABEL_OWNER = "kodel.node";
export const LABEL_AREA = "kodel.area";
/** The hash of the container's settings: a running container of other settings is replaced. */
export const LABEL_CFG = "kodel.cfg";

/** The host's name inside a container. */
export const HOST_ALIAS = "host.docker.internal";

const IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/;
const MEMORY_RE = /^[1-9][0-9]*[bkmgBKMG]?$/;

/** An image is untrusted input for a command line: a leading dash would be a flag of docker (`--privileged`). */
export function assertImageName(image: string): void {
  if (!IMAGE_RE.test(image)) {
    throw new Error(`the docker image ${JSON.stringify(image)} is not a valid image reference`);
  }
}

export function assertMemory(value: string): void {
  if (!MEMORY_RE.test(value)) {
    throw new Error(
      `executor.sandbox.docker.memory ${JSON.stringify(value)} must look like 512m or 4g`,
    );
  }
}

export function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/** The containers of THIS node (by its state base), not of any on the machine. */
export function ownerLabel(stateBase: string): string {
  return shortHash(resolve(stateBase));
}

export function configHash(
  settings: DockerSandboxSettings,
  uid: number,
  gid: number,
  mounts: readonly Mount[],
): string {
  return shortHash(
    JSON.stringify([
      settings.image,
      settings.memory,
      settings.pids,
      settings.cpus,
      uid,
      gid,
      mounts,
    ]),
  );
}

export function containerName(area: string): string {
  return `kodel-area-${shortHash(area)}`;
}

/** A path goes into `--mount`: a comma or a control character would break its parsing. */
export function assertMountablePath(path: string): void {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (!path.startsWith("/") || /[,\u0000-\u001f]/.test(path)) {
    throw new Error(`the path ${JSON.stringify(path)} cannot be mounted into a container`);
  }
}

export interface Mount {
  path: string;
  readOnly: boolean;
}

/** PID 1 (under `--init`) lives while the area is needed and ends on a stop. */
const SLEEP_SCRIPT = 'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done';

export interface RunArgsInput {
  name: string;
  area: string;
  uid: number;
  gid: number;
  owner: string;
  settings: DockerSandboxSettings;
  /** Every folder is mounted at the same path: a path the node names is the path inside. */
  mounts: readonly Mount[];
  /** The label of the settings (`LABEL_CFG`); the hash of the settings and every mount by default. */
  cfg?: string;
}

/**
 * `docker run` of an area's container. The hardening is ALWAYS there and no setting turns it off: a proper init, no
 * capability, no gain of privileges, the host's unprivileged user, a read-only root (writes: the mounts and `/tmp`),
 * limits on processes, memory (swap equal to it) and CPU. Neither the host's docker socket nor `--privileged` ever
 * appears here.
 */
export function buildRunArgs(i: RunArgsInput): string[] {
  assertImageName(i.settings.image);
  assertMemory(i.settings.memory);
  const args = [
    "run",
    "-d",
    "--init",
    "--name",
    i.name,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,exec,nosuid,mode=1777",
    "--user",
    `${i.uid}:${i.gid}`,
    "--pids-limit",
    String(i.settings.pids),
    "--memory",
    i.settings.memory,
    "--memory-swap",
    i.settings.memory,
    "--cpus",
    String(i.settings.cpus),
  ];
  for (const m of i.mounts) {
    assertMountablePath(m.path);
    args.push(
      "--mount",
      `type=bind,source=${m.path},target=${m.path}${m.readOnly ? ",readonly" : ""}`,
    );
  }
  args.push(
    "-w",
    i.area,
    "--label",
    `${LABEL_OWNER}=${i.owner}`,
    "--label",
    `${LABEL_AREA}=${shortHash(i.area)}`,
    "--label",
    `${LABEL_CFG}=${i.cfg ?? configHash(i.settings, i.uid, i.gid, i.mounts)}`,
    // The host as the container sees it (Linux: through `host-gateway`; Docker Desktop and OrbStack have the name).
    "--add-host",
    `${HOST_ALIAS}:host-gateway`,
    "-e",
    "HOME=/tmp",
    "--entrypoint",
    "sh",
    i.settings.image,
    "-c",
    SLEEP_SCRIPT,
  );
  return args;
}

/** Variables of the host that mean nothing in a container (host paths). */
const HOST_ONLY_ENV = new Set([
  "PATH",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "DOCKER_HOST",
]);

/**
 * A process's environment as the content of an `--env-file` (values never reach the host's `ps`). Host-only keys are
 * dropped; a value with a line break cannot be said in the file and is refused rather than spoiled.
 */
export function envFileContent(env: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (HOST_ONLY_ENV.has(k)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`the environment variable name ${JSON.stringify(k)} is not valid`);
    }
    if (/[\r\n]/.test(v)) {
      throw new Error(
        `the environment variable ${k} has a line break and cannot be passed to docker`,
      );
    }
    lines.push(`${k}=${v}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The mark of one start: the stop finds the processes of its tree inside the container by it. */
export const EXEC_ID_VAR = "KODEL_EXEC_ID";

/**
 * Stops the tree of one start from inside the container: every process whose environment holds the mark gets the
 * signal. Stopping the `docker` client on the host does NOT stop the tree, hence this walk. A process that wiped its
 * environment (`env -i`) escapes it; the stop of the container (`release`) ends it, and the limits hold it till then.
 */
export const KILL_SCRIPT =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a template
  'self=$$; for p in /proc/[0-9]*; do pid=${p#/proc/}; [ "$pid" = "$self" ] && continue; ' +
  'if tr "\\0" "\\n" < "$p/environ" 2>/dev/null | grep -qx "' +
  EXEC_ID_VAR +
  '=$1"; then kill -"$2" "$pid" 2>/dev/null; fi; done; exit 0';

export function buildKillArgs(name: string, execId: string, signal: string): string[] {
  const sig = signal.replace(/^SIG/, "");
  if (!/^[A-Z0-9]{1,10}$/.test(sig)) throw new Error(`invalid signal ${JSON.stringify(signal)}`);
  return ["exec", name, "sh", "-c", KILL_SCRIPT, "sh", execId, sig];
}

export function buildExecArgs(i: {
  name: string;
  cwd: string;
  envFile: string;
  command: string[];
}): string[] {
  return ["exec", "-i", "-w", i.cwd, "--env-file", i.envFile, i.name, ...i.command];
}
