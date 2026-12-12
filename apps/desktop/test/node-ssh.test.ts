/** The words of the wizard that installs a node over SSH (TASK-NSHZ, `node/ssh-words.ts`), and its commands. */
import "./setup-window.ts";
import { afterEach, expect, test } from "bun:test";
import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  type InstallLine,
  nodeInstall,
  type SshFacts,
  type SshProbe,
  sshOpenTerminal,
  sshProbe,
  sshTrustHost,
} from "../src/bridge.ts";
import {
  authHelp,
  blocker,
  closestHost,
  factRows,
  lingerHelp,
  listenOk,
  STEPS,
} from "../src/node/ssh-words.ts";

afterEach(() => clearMocks());

const probe = (auth: SshProbe["auth"]): SshProbe => ({
  server: "deploy@box",
  auth,
  detail: "",
  fixes: {
    keygen: "ssh-keygen -t ed25519",
    copyId: "ssh-copy-id 'deploy@box'",
    add: "ssh-add '/u/.ssh/id_ed25519'",
    linger: `ssh -t 'deploy@box' 'sudo loginctl enable-linger "$(id -un)"'`,
  },
  agent: "/tmp/agent.sock",
  terminal: true,
});

const facts: SshFacts = {
  os: "Linux",
  arch: "x86_64",
  user: "deploy",
  home: "/home/deploy",
  systemd: true,
  linger: false,
  admin: true,
  node: "",
  git: "git version 2.43.0",
  kodel: "",
  nodeRunning: false,
};

test("tasknshz_each_way_the_person_is_kept_out_says_what_to_do", () => {
  expect(authHelp(probe("ok"))).toBeUndefined();
  expect(authHelp(probe("no_key"))?.fix?.name).toBe("keygen");
  expect(authHelp(probe("no_key"))?.next?.command).toBe("ssh-copy-id 'deploy@box'");
  expect(authHelp(probe("key_not_in_agent"))?.fix?.name).toBe("add");
  expect(authHelp(probe("key_not_on_server"))?.fix?.name).toBe("copy_id");
  for (const auth of [
    "denied",
    "host_unknown",
    "host_changed",
    "unknown_name",
    "unreachable",
  ] as const) {
    expect(authHelp(probe(auth))?.fix).toBeUndefined();
  }
  expect(authHelp(probe("key_not_on_server"))?.text).toContain("The app never sees it");
});

test("tasknshz_a_name_nobody_knows_is_not_a_server_that_is_down", () => {
  expect(authHelp(probe("unknown_name"))?.title).toBe("No server by that name");
  expect(authHelp(probe("unknown_name"))?.text).toContain("deploy@box");
  expect(authHelp(probe("unreachable"))?.title).toBe("The server does not answer");
  const hosts = ["kodel-stand-ubuntu", "kodel-stand-debian", "kodel-box"];
  expect(closestHost("kodel-stand-ubuntu1", hosts)).toBe("kodel-stand-ubuntu");
  expect(closestHost("Kodel-box", hosts)).toBeUndefined();
  expect(closestHost("kodle-box", hosts)).toBe("kodel-box");
  expect(closestHost("build-1.example.com", hosts)).toBeUndefined();
});

test("tasknshz_only_linux_with_systemd_is_installed_on", () => {
  expect(blocker(facts)).toBeUndefined();
  expect(blocker({ ...facts, os: "Darwin" })).toContain("macOS");
  expect(blocker({ ...facts, systemd: false })).toContain("systemd");
  const row = (f: SshFacts, name: string) => factRows(f).find((r) => r.name.startsWith(name));
  expect(row(facts, "Node.js")?.state).toBe("todo");
  expect(row({ ...facts, kodel: "0.1.0", nodeRunning: true }, "kodel")).toEqual({
    state: "ok",
    name: "kodel 0.1.0",
    text: "a node runs",
  });
  expect(row({ ...facts, git: "" }, "git")?.state).toBe("warn");
  expect(row({ ...facts, os: "Darwin" }, "Darwin")?.state).toBe("fail");
  expect(row(facts, "sudo")?.state).toBe("ok");
  expect(row({ ...facts, admin: false }, "sudo")?.state).toBe("todo");
  expect(row({ ...facts, linger: true }, "sudo")).toBeUndefined();
  expect(STEPS.map((s) => s.step)).toEqual([
    "node",
    "kodel",
    "service",
    "linger",
    "answer",
    "pair",
  ]);
});

test("tasknshz_the_address_the_node_listens_at_is_a_host_or_an_ip", () => {
  expect(listenOk("100.101.102.103")).toBe(true);
  expect(listenOk("kodel-box.tail1.ts.net")).toBe(true);
  for (const bad of ["", "http://x", "a b", "$(id)", "-x", "x:4317"])
    expect(listenOk(bad)).toBe(false);
});

test("tasknshz_the_ssh_wrappers_reach_their_commands", async () => {
  const calls: [string, unknown][] = [];
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "ssh_probe") return probe("ok");
    if (cmd === "ssh_trust_host") return { fingerprint: "SHA256:x", trusted: true };
    if (cmd === "node_install") return { list: { current: "box", nodes: [] } };
    return null;
  });
  expect((await sshProbe("box")).auth).toBe("ok");
  expect((await sshTrustHost("box")).trusted).toBe(true);
  await sshOpenTerminal("box", "copy_id");
  await nodeInstall(
    "box",
    { transport: "address", listenHost: "100.1.2.3", port: 4317, selfUpdate: true, sudo: true },
    new Channel<InstallLine>(),
  );
  expect(calls.map(([c]) => c)).toEqual([
    "ssh_probe",
    "ssh_trust_host",
    "ssh_open_terminal",
    "node_install",
  ]);
  expect(calls[2]?.[1]).toEqual({ host: "box", fix: "copy_id" });
});

test("tasknshz_linger_left_off_says_why_and_never_asks_for_a_password", () => {
  expect(lingerHelp("off").text).toContain("You did not let the app use sudo");
  expect(lingerHelp("password").text).toContain("never types one");
  expect(lingerHelp("no_sudo").text).toContain("no sudo on this server");
  for (const reason of ["off", "password", "no_sudo"])
    expect(lingerHelp(reason).text).toContain("does not start after a reboot");
});
