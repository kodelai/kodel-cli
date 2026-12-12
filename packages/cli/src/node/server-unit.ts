/**
 * A node on a server (`docs/daemon.md`, "On a server"): the systemd unit `kodel daemon unit` prints, and the report
 * `kodel daemon check` prints. Both only print: the person puts the unit in place and starts it.
 */
import { dirname } from "node:path";
import type { NodeReadiness, ReadinessState } from "@kodel-ai/node-client";
import { plain } from "../plain";

export interface UnitInput {
  /** The program that runs kodel (node, or bun from a checkout) and its arguments before `daemon run`. */
  exec: string;
  args: readonly string[];
  /** `user`: a unit of the user's own systemd (`systemctl --user`); `system`: one of the machine's, run as `user`. */
  scope: "user" | "system";
  /** The account a system unit runs as. */
  user?: string;
  /** The flags of `daemon run`. */
  host?: string;
  port?: number;
  url?: string;
  mcp?: boolean;
  ask?: boolean;
  /** `--self-update <channel>`: the node updates its own kodel from this channel of npm. */
  selfUpdate?: string;
  /** `KODEL_STATE_DIR`, when the person set one: the unit keeps the same state base. */
  stateDir?: string;
  /** Programs whose folders go on the unit's PATH: git and the engines found here. */
  programs: readonly string[];
}

const BASE_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

/** One word of a systemd command line or an `Environment=` value: quoted when it needs to be, `%` doubled. */
export function systemdWord(word: string): string {
  const escaped = word.replaceAll("%", "%%");
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(escaped)) return escaped;
  return `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * The PATH of the unit: the folders of the programs it must find, in the order given (the engines before git, so a
 * second, older engine beside git does not win), then the system's, each once.
 */
export function unitPath(exec: string, programs: readonly string[]): string {
  const dirs = [dirname(exec), ...programs.map((p) => dirname(p)), ...BASE_PATH];
  return [...new Set(dirs.filter((d) => d.startsWith("/") && !d.includes(":")))].join(":");
}

/** The unit's text. */
export function systemdUnit(input: UnitInput): string {
  const run = [
    input.exec,
    ...input.args,
    "daemon",
    "run",
    ...(input.host === undefined ? [] : ["--host", input.host]),
    ...(input.port === undefined ? [] : ["--port", String(input.port)]),
    ...(input.url === undefined ? [] : ["--url", input.url]),
    ...(input.mcp === true ? ["--mcp"] : []),
    ...(input.ask === true ? ["--ask"] : []),
    ...(input.selfUpdate === undefined ? [] : ["--self-update", input.selfUpdate]),
  ];
  const system = input.scope === "system";
  const lines = [
    `# ${system ? "/etc/systemd/system/kodel-daemon.service" : "~/.config/systemd/user/kodel-daemon.service"}`,
    '# Made by `kodel daemon unit`; docs/daemon.md, "On a server".',
    system
      ? "#   sudo systemctl daemon-reload && sudo systemctl enable --now kodel-daemon"
      : "#   systemctl --user daemon-reload && systemctl --user enable --now kodel-daemon",
    ...(system ? [] : ["#   loginctl enable-linger $USER   (so it runs with nobody signed in)"]),
    "[Unit]",
    "Description=Kodel node (kodel daemon)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(system && input.user !== undefined ? [`User=${systemdWord(input.user)}`] : []),
    `ExecStart=${run.map(systemdWord).join(" ")}`,
    `Environment=${systemdWord(`PATH=${unitPath(input.exec, input.programs)}`)}`,
    ...(input.stateDir === undefined
      ? []
      : [`Environment=${systemdWord(`KODEL_STATE_DIR=${input.stateDir}`)}`]),
    // 75: the build on disk changed, start it again; 78: what a restart does not fix.
    "Restart=on-failure",
    "RestartSec=10",
    "RestartPreventExitStatus=78",
    // The agents outlive the node: a stop or a restart of the node leaves them working.
    "KillMode=process",
    "",
    "[Install]",
    `WantedBy=${system ? "multi-user.target" : "default.target"}`,
    "",
  ];
  return lines.join("\n");
}

const MARKS: Record<ReadinessState, string> = { ok: "✓", problem: "✗", unknown: "?", off: "·" };
const COLOURS: Record<ReadinessState, string> = {
  ok: "32",
  problem: "31",
  unknown: "33",
  off: "2",
};
const LABEL_WIDTH = 28;

/** The report of `kodel daemon check`: a group a block, a line an item, what to do under each that does not hold. */
export function readinessLines(readiness: NodeReadiness, colour: boolean): string[] {
  const paint = (code: string, text: string) => (colour ? `\x1b[${code}m${text}\x1b[0m` : text);
  const lines: string[] = [];
  for (const group of readiness.groups) {
    lines.push(group.project === undefined ? group.title : `project ${plain(group.title)}`);
    for (const it of group.items) {
      const mark = paint(COLOURS[it.state], MARKS[it.state]);
      const value = it.value === undefined ? "" : plain(it.value);
      lines.push(
        value === ""
          ? `  ${mark} ${it.label}`
          : `  ${mark} ${it.label.padEnd(LABEL_WIDTH)}  ${paint("2", value)}`,
      );
      if ((it.state === "problem" || it.state === "unknown") && it.fix !== undefined) {
        lines.push(`      → ${plain(it.fix)}`);
      }
    }
    lines.push("");
  }
  const problems = readiness.groups.flatMap((g) => g.items).filter((i) => i.state === "problem");
  lines.push(
    readiness.ready
      ? `${paint("32", "✓")} the node can work on its own`
      : `${paint("31", "✗")} the node cannot work on its own yet: ${problems.length} ${problems.length === 1 ? "thing" : "things"} marked ✗ above`,
  );
  return lines;
}
