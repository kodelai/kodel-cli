/**
 * The bubblewrap argv of the `disk` sandbox on Linux (TASK-M4CA), ported from Kodel Server's runner
 * (`disk-bwrap.ts`). A pure function.
 *
 * The opposite of Seatbelt: the root is NOT mounted whole. The sandbox holds the system folders (read-only), the
 * area, the private home and the opened folders, each at the SAME absolute path; the person's home, the state base,
 * `/var/run/docker.sock` and every other socket are simply not there.
 *
 * The process sees only its own processes: a PID namespace of its own with a fresh `/proc`. The host's `/proc` is never
 * mounted: through `/proc/<pid>/root`, `cwd` and `environ` of any process of the same user (the node, the person's
 * shell) it would open every folder the mounts close. It gets an IPC and a UTS namespace of its own as well, and a new
 * session, so it has no controlling terminal to push keystrokes into (`TIOCSTI`).
 *
 * The command goes after `--` as one array: no element of it can become an option of bwrap. `HOME` and `TMPDIR`
 * are set by `env K=V` in the argv as well as in the environment.
 */
import type { DiskPolicy } from "./policy";
import { sandboxEnvOverrides } from "./policy";

/** The isolation of every bwrap start, the probe of `detect.ts` included: what does not work here is refused there. */
export const BWRAP_ISOLATION = [
  "--die-with-parent",
  "--unshare-pid",
  "--unshare-ipc",
  "--unshare-uts",
  "--new-session",
] as const;

export interface BwrapExtras {
  /** The path of `bwrap` when it is not on `PATH`. */
  bwrap?: string;
}

/**
 * The mounts of the opened folders, a parent before its child: the area may lie inside the read-only checkout. A folder
 * that holds a read-only path (`fixed`) is mounted writable on itself: a mount point cannot be renamed or removed, so
 * `.git` cannot be moved aside with its read-only `config`, while what is inside stays writable.
 */
function openedMounts(policy: DiskPolicy): string[] {
  const opened = new Set([...policy.allowRead, ...policy.allowReadWrite]);
  const mounts = [
    ...policy.allowRead.map((path) => ({ path, flag: "--ro-bind-try" })),
    ...policy.allowReadWrite.map((path) => ({ path, flag: "--bind-try" })),
    ...policy.fixed.filter((p) => !opened.has(p)).map((path) => ({ path, flag: "--bind-try" })),
    ...policy.readOnly.map((path) => ({ path, flag: "--ro-bind-try" })),
  ].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  return mounts.flatMap(({ path, flag }) => [flag, path, path]);
}

/** Everything before `--`. */
export function bwrapBaseArgs(policy: DiskPolicy): string[] {
  const a: string[] = [...BWRAP_ISOLATION];
  for (const p of policy.systemRead) a.push("--ro-bind-try", p, p);
  a.push("--proc", "/proc");
  a.push("--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp");
  // Masks after the system mounts and before the area: a state base inside a system folder is hidden.
  for (const d of policy.maskDirs) a.push("--tmpfs", d);
  a.push(...openedMounts(policy));
  return a;
}

export function buildBwrapArgv(
  policy: DiskPolicy,
  spec: { argv: string[]; cwd: string },
  extras: BwrapExtras = {},
): string[] {
  const env = Object.entries(sandboxEnvOverrides(policy)).map(([k, v]) => `${k}=${v}`);
  return [
    extras.bwrap ?? "bwrap",
    ...bwrapBaseArgs(policy),
    "--chdir",
    spec.cwd,
    "--",
    "/usr/bin/env",
    ...env,
    ...spec.argv,
  ];
}
