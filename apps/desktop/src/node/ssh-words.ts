/**
 * The words of the wizard that sets up a node on a server over SSH (`ssh-wizard.tsx`): why the app does not get in and
 * what to do, what the server has, and the steps of the installation. Pure, so the words are tested without a window.
 */
import type { SshAuth, SshFacts, SshProbe } from "../bridge.ts";

/** What the person does about a server the app does not get in to. */
export interface AuthHelp {
  title: string;
  text: string;
  /** The fix that comes first, as `ssh_open_terminal` names it, with its command; none when no command helps. */
  fix?: { name: "keygen" | "copy_id" | "add"; command: string };
  /** A second fix, after the first (a key added to the agent may still be unknown to the server). */
  next?: { name: "keygen" | "copy_id" | "add"; command: string };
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
    case "unreachable":
      return {
        title: "Nothing answers",
        text: "Check the name, the port and the network (a VPN that is off, a firewall).",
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

/** What the server has, one line each. */
export function factLines(facts: SshFacts): string[] {
  return [
    `${facts.os} ${facts.arch}, user ${facts.user}`,
    facts.node === "" ? "Node.js: not there, the app installs it" : `Node.js ${facts.node}`,
    facts.git === "" ? "git: not there (the node needs it for projects)" : facts.git,
    facts.kodel === ""
      ? "kodel: not there"
      : `kodel ${facts.kodel}${facts.nodeRunning ? ", a node runs" : ""}`,
    facts.linger ? "runs while you are logged out" : "stops when you log out (linger is off)",
  ];
}

/** The steps of the installation, in order, with their names. */
export const STEPS: { step: string; name: string }[] = [
  { step: "node", name: "Node.js" },
  { step: "kodel", name: "kodel" },
  { step: "service", name: "The service (systemd --user)" },
  { step: "linger", name: "Running while you are logged out" },
  { step: "answer", name: "The node answers" },
  { step: "pair", name: "Connecting this app" },
];

/** An address of a private network the node listens at: an IP address or a host name, no scheme, no port. */
export function listenOk(text: string): boolean {
  return /^[A-Za-z0-9._-]{1,253}$/.test(text) && !text.startsWith("-");
}
