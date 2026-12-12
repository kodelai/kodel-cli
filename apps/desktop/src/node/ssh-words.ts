/**
 * The words of the wizard that sets up a node on a server over SSH (`ssh-wizard.tsx`): why the app does not get in and
 * what to do, what the server has, and the steps of the installation. Pure, so the words are tested without a window.
 */
import type { SshFacts, SshFix, SshProbe } from "../bridge.ts";

/** What the person does about a server the app does not get in to. */
export interface AuthHelp {
  title: string;
  text: string;
  /** The fix that comes first, as `ssh_open_terminal` names it, with its command; none when no command helps. */
  fix?: { name: SshFix; command: string };
  /** A second fix, after the first (a key added to the agent may still be unknown to the server). */
  next?: { name: SshFix; command: string };
}

export function authHelp(probe: SshProbe): AuthHelp | undefined {
  const copy = { name: "copy_id" as const, command: probe.fixes.copyId };
  switch (probe.auth) {
    case "ok":
      return undefined;
    case "no_key":
      return {
        title: "Set up sign-in with a key",
        text: "This computer has no SSH key yet. Make one (the passphrase is your choice), then copy it to the server: you type the server's password once, in Terminal. The app never sees it.",
        fix: { name: "keygen", command: probe.fixes.keygen },
        next: copy,
      };
    case "key_not_in_agent":
      return {
        title: "Set up sign-in with a key",
        text: "Your key is not in the SSH agent, so the app cannot use it without asking for its passphrase. Add it to the agent; if the server still says no, copy the key to it.",
        fix: { name: "add", command: probe.fixes.add },
        next: copy,
      };
    case "key_not_on_server":
      return {
        title: "Set up sign-in with a key",
        text: "The server does not know your key. Copy it there: you type the server's password once, in Terminal. The app never sees it.",
        fix: copy,
      };
    case "denied":
      return {
        title: "The server refuses",
        text: "The server takes no key from you. Check the user name and that the server allows sign-in with a key (PubkeyAuthentication).",
      };
    case "host_unknown":
      return {
        title: "This server is not known here",
        text: "Check its key: the app shows its fingerprint, and adds it to your known_hosts if you trust it.",
      };
    case "host_changed":
      return {
        title: "The server's key has changed",
        text: "The key it shows is not the one known here. That happens when a server is set up again, and when someone is in between. Check with whoever runs the server before you go on; the app changes nothing.",
      };
    case "unknown_name":
      return {
        title: "No server by that name",
        text: `${probe.server} is not an alias of your SSH config, and the network knows no such name. Check the spelling.`,
      };
    case "unreachable":
      return {
        title: "The server does not answer",
        text: "The name is known, but nothing answers on its port. Check the port and the network (a VPN that is off, a firewall).",
      };
  }
}

/** What stops an installation on a server the app got in to, if anything. */
export function blocker(facts: SshFacts): string | undefined {
  if (facts.os === "Darwin") return "A macOS server is not supported yet: Linux with systemd only.";
  if (facts.os !== "Linux")
    return `This is ${facts.os || "an unknown system"}: Linux with systemd only.`;
  if (!facts.systemd)
    return "systemd --user does not answer for this user: the node runs as a service of systemd.";
  return undefined;
}

/** One thing the server has, as a row of a checklist: ready, a caveat, what stops it, or what the installer adds. */
export interface FactRow {
  state: "ok" | "warn" | "fail" | "todo";
  name: string;
  text?: string;
}

/** What the server has, as a checklist. Sudo is listed only while linger is off: it is asked for linger only. */
export function factRows(facts: SshFacts): FactRow[] {
  const system = `${facts.os || "Unknown system"} ${facts.arch}`.trim();
  const rows: FactRow[] = [
    blocker(facts) === undefined
      ? { state: "ok", name: `${system}, systemd --user`, text: `signed in as ${facts.user}` }
      : { state: "fail", name: system, text: blocker(facts) },
    facts.node === ""
      ? { state: "todo", name: "Node.js", text: "not there: the installer adds it" }
      : { state: "ok", name: `Node.js ${facts.node}` },
    facts.git === ""
      ? { state: "warn", name: "git", text: "not there: the node needs it to work on projects" }
      : { state: "ok", name: facts.git.replace(/^git version /, "git ") },
    facts.kodel === ""
      ? { state: "todo", name: "kodel", text: "not there: the installer adds it" }
      : {
          state: "ok",
          name: `kodel ${facts.kodel}`,
          ...(facts.nodeRunning ? { text: "a node runs" } : {}),
        },
    facts.linger
      ? { state: "ok", name: "Linger", text: "a node runs after logout and reboot" }
      : { state: "warn", name: "Linger is off", text: "a node would stop when you log out" },
  ];
  if (!facts.linger) {
    rows.push(
      facts.admin
        ? { state: "ok", name: "sudo", text: "your groups let you use it: it can turn linger on" }
        : {
            state: "todo",
            name: "sudo",
            text: "you are in no sudo group: the installer tries it all the same",
          },
    );
  }
  return rows;
}

/** The steps of the installation, in order, with their names. */
export const STEPS: { step: string; name: string }[] = [
  { step: "node", name: "Node.js" },
  { step: "kodel", name: "kodel" },
  { step: "service", name: "The service (systemd --user)" },
  { step: "linger", name: "Running after logout and reboot (linger)" },
  { step: "answer", name: "The node answers" },
  { step: "pair", name: "Connecting this app" },
];

/** An address of a private network the node listens at: an IP address or a host name, no scheme, no port. */
export function listenOk(text: string): boolean {
  return /^[A-Za-z0-9._-]{1,253}$/.test(text) && !text.startsWith("-");
}

/**
 * Why linger is still off after the installation, by the word of the installer's warning: sudo was not allowed
 * (`off`), there is no sudo (`no_sudo`), or sudo wants a password, which the app never types (`password`).
 */
export function lingerHelp(reason: string): { title: string; text: string } {
  const title = "The node stops when you log out";
  const after =
    "Until then the node stops when your last session on the server ends, and does not start after a reboot.";
  switch (reason) {
    case "off":
      return {
        title,
        text: `You did not let the app use sudo. Turn linger on yourself: run this command, and type sudo's password in Terminal. ${after}`,
      };
    case "no_sudo":
      return {
        title,
        text: `There is no sudo on this server. Ask whoever runs it to turn linger on for your user (loginctl enable-linger, as root). ${after}`,
      };
    default:
      return {
        title,
        text: `sudo wants a password here, and the app never types one. Run this command and type it in Terminal. ${after}`,
      };
  }
}

/** The alias of the SSH config a mistyped name most likely meant: one or two letters away, or none. */
export function closestHost(name: string, hosts: string[]): string | undefined {
  const typed = name.trim().toLowerCase();
  let best: { host: string; d: number } | undefined;
  for (const host of hosts) {
    const d = distance(typed, host.toLowerCase());
    if (d > 0 && d <= 2 && (best === undefined || d < best.d)) best = { host, d };
  }
  return best?.host;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + cost);
    }
    row = next;
  }
  return row[b.length] ?? 0;
}
