/**
 * Whether the backend of the `disk` sandbox works on THIS machine (TASK-M4CA, ported from Kodel Server's
 * `disk-detect.ts`). Not "is the program there" but "does it run": `true` is started under a minimal sandbox.
 * `sandbox-exec` fails inside another sandbox on macOS; `bwrap` may be installed and still refused without user
 * namespaces (a kernel setting, AppArmor on Ubuntu 24.04). Any refusal is an answer, never a quiet fall back to
 * `none`.
 */
import { spawnSync } from "node:child_process";
import type { ProcMode } from "./bwrap";

export interface DiskBackendOk {
  ok: true;
  kind: "seatbelt" | "bwrap";
  platform: "darwin" | "linux";
  /** Linux: how `/proc` was mounted in the probe that worked. */
  procMode?: ProcMode;
}

export interface BackendMissing {
  ok: false;
  reason: string;
  /** What the person can do. */
  hint: string;
}

export type DiskBackendState = DiskBackendOk | BackendMissing;

export interface ProbeResult {
  ok: boolean;
  /** The end of stderr, for the message. */
  stderr: string;
  /** The program is not there. */
  missing?: boolean;
}

export interface DetectDeps {
  platform: NodeJS.Platform;
  probe(cmd: string, args: string[]): ProbeResult;
}

export function defaultDetectDeps(): DetectDeps {
  return {
    platform: process.platform,
    probe(cmd, args) {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000, stdio: "pipe" });
      const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
      return {
        ok: r.status === 0 && !r.error,
        stderr: (r.stderr || (r.error ? String(r.error.message) : "")).trim().slice(-300),
        missing,
      };
    },
  };
}

/** `true` is not in the same place everywhere (Alpine, busybox: only `/bin/true`). */
const TRUE_BINS = ["/usr/bin/true", "/bin/true"] as const;

function bwrapProbeArgs(procMode: ProcMode, trueBin: string): string[] {
  return [
    "--die-with-parent",
    "--ro-bind-try",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/bin",
    "/bin",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    ...(procMode === "proc" ? ["--proc", "/proc"] : ["--ro-bind", "/proc", "/proc"]),
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--",
    trueBin,
  ];
}

export function detectDiskBackend(deps: DetectDeps = defaultDetectDeps()): DiskBackendState {
  if (deps.platform === "darwin") {
    const r = deps.probe("/usr/bin/sandbox-exec", [
      "-p",
      "(version 1)(allow default)",
      "/usr/bin/true",
    ]);
    if (r.ok) return { ok: true, kind: "seatbelt", platform: "darwin" };
    return {
      ok: false,
      reason: r.missing
        ? "sandbox-exec is not available on this macOS"
        : `sandbox-exec cannot apply a profile (${r.stderr || "unknown error"})`,
      hint: "run the node from a normal user session (not inside another sandbox), or set executor.sandbox.mode: none in the registry",
    };
  }
  if (deps.platform === "linux") {
    let last: ProbeResult = { ok: false, stderr: "" };
    outer: for (const procMode of ["proc", "bind"] as const) {
      for (const trueBin of TRUE_BINS) {
        last = deps.probe("bwrap", bwrapProbeArgs(procMode, trueBin));
        if (last.ok) return { ok: true, kind: "bwrap", platform: "linux", procMode };
        if (last.missing) break outer;
      }
    }
    return {
      ok: false,
      reason: last.missing
        ? "bubblewrap (bwrap) is not installed"
        : `bubblewrap cannot make a sandbox (${last.stderr || "unknown error"})`,
      hint: last.missing
        ? "install it (apt install bubblewrap, dnf install bubblewrap), or set executor.sandbox.mode: none in the registry"
        : "allow unprivileged user namespaces (sysctl kernel.unprivileged_userns_clone=1; on Ubuntu 24.04 kernel.apparmor_restrict_unprivileged_userns=0 or an AppArmor profile for bwrap), or set executor.sandbox.mode: none",
    };
  }
  return {
    ok: false,
    reason: `the sandbox mode "disk" is not supported on ${deps.platform}`,
    hint: "only executor.sandbox.mode: none is available on this platform",
  };
}
