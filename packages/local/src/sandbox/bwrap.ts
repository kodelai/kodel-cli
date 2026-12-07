/**
 * The bubblewrap argv of the `disk` sandbox on Linux (TASK-M4CA), ported from Kodel Server's runner
 * (`disk-bwrap.ts`). A pure function.
 *
 * The opposite of Seatbelt: the root is NOT mounted whole. The sandbox holds the system folders (read-only), the
 * area, the private home and the opened folders, each at the SAME absolute path; the person's home, the state base,
 * `/var/run/docker.sock` and every other socket are simply not there.
 *
 * The command goes after `--` as one array: no element of it can become an option of bwrap. `HOME` and `TMPDIR`
 * are set by `env K=V` in the argv as well as in the environment.
 */
import type { DiskPolicy } from "./policy";
import { sandboxEnvOverrides } from "./policy";

/** How `/proc` is mounted (the probe of `detect.ts` picks the one that works). */
export type ProcMode = "proc" | "bind";

export interface BwrapExtras {
  procMode?: ProcMode;
  /** The path of `bwrap` when it is not on `PATH`. */
  bwrap?: string;
}

/** The mounts of the opened folders, a parent before its child: the area may lie inside the read-only checkout. */
function openedMounts(policy: DiskPolicy): string[] {
  const mounts = [
    ...policy.allowRead.map((path) => ({ path, flag: "--ro-bind-try" })),
    ...policy.allowReadWrite.map((path) => ({ path, flag: "--bind-try" })),
    ...policy.readOnly.map((path) => ({ path, flag: "--ro-bind-try" })),
  ].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  return mounts.flatMap(({ path, flag }) => [flag, path, path]);
}

/** Everything before `--`. */
export function bwrapBaseArgs(policy: DiskPolicy, procMode: ProcMode = "proc"): string[] {
  const a: string[] = ["--die-with-parent"];
  for (const p of policy.systemRead) a.push("--ro-bind-try", p, p);
  if (procMode === "proc") a.push("--proc", "/proc");
  else a.push("--ro-bind", "/proc", "/proc");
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
    ...bwrapBaseArgs(policy, extras.procMode),
    "--chdir",
    spec.cwd,
    "--",
    "/usr/bin/env",
    ...env,
    ...spec.argv,
  ];
}
