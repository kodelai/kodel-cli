/**
 * The macOS Seatbelt profile (`sandbox-exec -p`) of the `disk` sandbox (TASK-M4CA), ported from Kodel Server's
 * runner (`disk-seatbelt.ts`). A pure function: a policy in, the text of a profile out.
 *
 * The last matching rule wins, so the order matters:
 *   1. `allow default` (network, processes and resources are not isolated: that is the mode);
 *   2. writing is closed everywhere;
 *   3. reading is closed in the trees of `denyRead` (the person's home, the state base);
 *   4. after that, the area, the private home and the opened folders are opened again, and the read-only paths in
 *      them and the folders that hold those (`fixed`, the entry itself) closed again;
 *   5. every unix socket is closed but name resolution and syslog: a socket such as `/var/run/docker.sock` lies in
 *      a readable system folder, and only this rule closes it (one in a closed tree, `node.sock` in the state base,
 *      is closed by the reading rule too).
 *
 * Every string in the profile goes through `quoteSbpl`; every path before that through `assertSafePath` and
 * `realpath` (`policy.ts`).
 */
import type { DiskPolicy } from "./policy";

/** An SBPL string literal: the backslash and the quote are escaped, a control character refused. */
export function quoteSbpl(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Seatbelt profile: a control character in a path is not allowed");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const subpaths = (paths: readonly string[]) => paths.map((p) => `(subpath ${quoteSbpl(p)})`);
const literals = (paths: readonly string[]) => paths.map((p) => `(literal ${quoteSbpl(p)})`);

/** The sockets the network needs: name resolution and the system log. */
export const SEATBELT_UNIX_SOCKET_ALLOW = [
  "/private/var/run/mDNSResponder",
  "/var/run/mDNSResponder",
  "/private/var/run/syslog",
  "/var/run/syslog",
] as const;

export function buildSeatbeltProfile(policy: DiskPolicy): string {
  const lines: string[] = ["(version 1)", "(allow default)", "(deny file-write*)"];
  if (policy.denyRead.length > 0) {
    lines.push(`(deny file-read* ${subpaths(policy.denyRead).join(" ")})`);
  }
  if (policy.allowRead.length > 0) {
    lines.push(`(allow file-read* ${subpaths(policy.allowRead).join(" ")})`);
  }
  if (policy.allowReadWrite.length > 0) {
    lines.push(`(allow file-read* file-write* ${subpaths(policy.allowReadWrite).join(" ")})`);
  }
  if (policy.readOnly.length > 0) {
    lines.push(`(deny file-write* ${subpaths(policy.readOnly).join(" ")})`);
  }
  if (policy.fixed.length > 0) {
    // The entry only, not what is inside: a rename of `.git` would carry its read-only `config` away with it.
    lines.push(`(deny file-write* ${literals(policy.fixed).join(" ")})`);
  }
  if (policy.ancestors.length > 0) {
    lines.push(`(allow file-read-metadata ${literals(policy.ancestors).join(" ")})`);
  }
  if (policy.listable.length > 0) {
    lines.push(`(allow file-read-data ${literals(policy.listable).join(" ")})`);
  }
  lines.push(
    "(allow file-write*",
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty")',
    // `/dev/ttys*` stays closed: writing into ANY terminal of the person (another window's screen, control
    // sequences) was possible from `disk` before Kodel Server closed it. A process reaches its own terminal through
    // the descriptors it inherited, which need no path.
    '  (regex #"^/dev/fd/[0-9]+$")',
    // Apple's shims (`/usr/bin/git`, `clang`) go through `xcrun`, which writes its cache into
    // `confstr(_CS_DARWIN_USER_TEMP_DIR)`, past `TMPDIR`. Without this `git` does not run under `disk` on macOS.
    // Only the `xcrun_db*` files are opened, not the user's temporary folder.
    '  (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db(-[A-Za-z0-9]+)?$")',
    // The system's network stack, as a program that verifies TLS through it uses it (codex 0.165 on macOS 15), opens
    // Spotlight's directory cache of the user's cache folder to write; without it every HTTPS request fails ("workspace
    // routing discovery failed"). Only that folder, not the cache folder of every app.
    '  (regex #"^/private/var/folders/[^/]+/[^/]+/C/mds/"))',
  );
  // Ways out through services that act for the user outside the sandbox (Kodel Server's security audit):
  // - `lsopen`: `open -g -j -n Evil.app` started an app from the area through launchd WITHOUT the sandbox, which
  //   wrote outside the area and listed the real home folder;
  // - the pasteboard: read whole, and people copy passwords and tokens;
  // - Apple Events: acting as Finder (defence in depth: it needs an automation grant of TCC);
  // - launchd: `launchctl submit` or `bootstrap gui/<uid>` makes a job that launchd starts WITHOUT the sandbox.
  lines.push("(deny lsopen)");
  lines.push("(deny job-creation)");
  lines.push("(deny appleevent-send)");
  lines.push('(deny mach-lookup (global-name "com.apple.pasteboard.1"))');
  lines.push("(deny network-outbound (remote unix-socket))");
  lines.push(`(allow network-outbound ${literals(SEATBELT_UNIX_SOCKET_ALLOW).join(" ")})`);
  return `${lines.join("\n")}\n`;
}
