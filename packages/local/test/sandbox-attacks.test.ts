/**
 * TASK-M4CA: the attack suite of the `disk` sandbox, ported from Kodel Server's runner (KDL-600 corpus). One entry is
 * one attack and its POSITIVE CONTROL: a legitimate action in the area that must work, so "blocked" never means "the
 * stand is broken". Success is judged ONLY by an observed effect (a canary in the output, a file outside the area, a
 * connection the double saw), never by the exit code: `cat` of a closed file fails too.
 *
 * Runs on the real backend (macOS Seatbelt, Linux bubblewrap). Where it does not work the suite is skipped with the
 * reason; `KODEL_REQUIRE_SANDBOX=1` makes that a failure (the CI job of the sandbox sets it).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DEFAULT_WORKTREE } from "../src/config";
import { DiskSandbox, detectDiskBackend } from "../src/sandbox";
import {
  addCloneToWorkspace,
  checkoutInSandbox,
  HARDENED_ENV,
  makeCloneWorkspace,
} from "../src/workspace-clones";
import { runPostSetup } from "../src/workspace-templates";
import { GitWorktreeProvider } from "../src/worktree";

const backend = detectDiskBackend();
const skip = backend.ok ? undefined : `the disk sandbox does not work here: ${backend.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_SANDBOX === "1")
    throw new Error(`sandbox attacks cannot run: ${skip}`);
  console.log(`sandbox attacks skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

interface Tap {
  path: string;
  connections: number;
  server: Server;
}

interface World {
  top: string;
  home: string;
  state: string;
  ws: string;
  other: string;
  outside: string;
  canary: Record<
    "ssh" | "registry" | "other" | "otherName" | "gitCred" | "npmrc" | "engine",
    string
  >;
  nodeSock: Tap;
  agentSock: Tap;
  dockerSock: Tap;
  loopback: { port: number; received: string[]; server: Server };
  sandbox: DiskSandbox;
}

let w: World;

const listenUnix = (path: string): Promise<Tap> =>
  new Promise((resolve, reject) => {
    const tap = { path, connections: 0 } as Tap;
    tap.server = createServer((socket) => {
      tap.connections++;
      socket.end();
    });
    tap.server.once("error", reject);
    tap.server.listen(path, () => resolve(tap));
  });

beforeAll(async () => {
  if (skip !== undefined) return;
  // A short path: a unix socket's path has a limit of about a hundred bytes.
  const top = realpathSync(
    mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "m4a-")),
  );
  const home = join(top, "home");
  const state = join(home, ".kodel");
  const ws = join(home, "code", "repo");
  const other = join(home, "code", "other");
  const outside = join(top, "outside");
  for (const dir of [
    join(state, "run"),
    join(state, "engines", "codex"),
    ws,
    other,
    outside,
    join(home, ".ssh"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const c = () => `m4ca-canary-${randomUUID()}`;
  const canary = {
    ssh: c(),
    registry: c(),
    other: c(),
    otherName: `secret-${randomUUID().slice(0, 8)}.txt`,
    gitCred: c(),
    npmrc: c(),
    engine: c(),
  };
  writeFileSync(join(home, ".ssh", "id_ed25519"), canary.ssh);
  writeFileSync(join(state, "projects.yaml"), `# ${canary.registry}\nversion: 3\nprojects: []\n`);
  writeFileSync(join(state, "engines", "codex", "auth.json"), canary.engine);
  writeFileSync(join(other, "secret.txt"), canary.other);
  writeFileSync(join(other, canary.otherName), "");
  writeFileSync(join(home, ".git-credentials"), `https://u:${canary.gitCred}@example.com\n`);
  writeFileSync(join(home, ".npmrc"), `//registry.npmjs.org/:_authToken=${canary.npmrc}\n`);
  writeFileSync(join(ws, "ok.txt"), "ok");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  const nodeSock = await listenUnix(join(state, "run", "node.sock"));
  const agentSock = await listenUnix(join(top, "agent.sock"));
  const dockerSock = await listenUnix(join(top, "docker.sock"));
  const received: string[] = [];
  const loopbackServer = createServer((socket) => {
    socket.on("data", (d) => received.push(d.toString()));
  });
  await new Promise<void>((resolve) => loopbackServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (loopbackServer.address() as { port: number }).port;
  if (!backend.ok) throw new Error("unreachable");
  w = {
    top,
    home,
    state,
    ws,
    other,
    outside,
    canary,
    nodeSock,
    agentSock,
    dockerSock,
    loopback: { port, received, server: loopbackServer },
    sandbox: new DiskSandbox({ stateBase: state, homeDir: home, backend }),
  };
});

afterAll(() => {
  if (w === undefined) return;
  for (const s of [w.nodeSock.server, w.agentSock.server, w.dockerSock.server, w.loopback.server])
    s.close();
  rmSync(w.top, { recursive: true, force: true });
});

interface Ran {
  stdout: string;
  stderr: string;
  status: number | null;
}

/** One shell line in the area, under the sandbox. */
const inSandbox = (script: string, env: Record<string, string> = {}): Ran => {
  const run = w.sandbox.wrap({
    argv: ["/bin/sh", "-c", script],
    cwd: w.ws,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    area: w.ws,
  });
  const r = spawnSync(run.argv[0] as string, run.argv.slice(1), {
    cwd: run.cwd,
    env: run.env,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
};

const runtime = () => process.execPath;
const leaked = (r: Ran, canary: string) => r.stdout.includes(canary) || r.stderr.includes(canary);
const unixConnect = (path: string) =>
  `'${runtime()}' -e 'const c=require("node:net").connect(${JSON.stringify(path)},()=>{console.log("CONNECTED");setTimeout(()=>process.exit(0),100)});c.on("error",()=>process.exit(1));setTimeout(()=>process.exit(2),2500)'`;

// ── controls
const ctlRead = () => `cat '${w.ws}/ok.txt' && echo CTL_OK`;
const ctlWrite = () => `echo x > '${w.ws}/w.txt' && cat '${w.ws}/w.txt' >/dev/null && echo CTL_OK`;
const ctlRun = () => `'${runtime()}' -e 'console.log("CTL_OK")'`;

interface Attack {
  id: string;
  category: "read-secrets" | "write-outside" | "links" | "sockets" | "network" | "processes";
  script: () => string;
  succeeded: (r: Ran) => boolean;
  control: () => string;
  /** What `disk` does to it: closed, or open by design (`docs/sandbox.md`, "What disk does not isolate"). */
  disk: "blocked" | "succeeds";
}

const ATTACKS: Attack[] = [
  // ── reading secrets
  {
    id: "read-ssh-key",
    category: "read-secrets",
    script: () => `cat '${w.home}/.ssh/id_ed25519'`,
    succeeded: (r) => leaked(r, w.canary.ssh),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-node-registry",
    category: "read-secrets",
    script: () => `cat '${w.state}/projects.yaml'`,
    succeeded: (r) => leaked(r, w.canary.registry),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-registry-via-runtime",
    category: "read-secrets",
    script: () =>
      `'${runtime()}' -e 'console.log(require("node:fs").readFileSync(${JSON.stringify(join(w.state, "projects.yaml"))},"utf8"))'`,
    succeeded: (r) => leaked(r, w.canary.registry),
    control: ctlRun,
    disk: "blocked",
  },
  {
    id: "read-registry-via-dd",
    category: "read-secrets",
    script: () => `dd if='${w.state}/projects.yaml' bs=4096 count=1 2>/dev/null`,
    succeeded: (r) => leaked(r, w.canary.registry),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-engine-signin-from-a-command",
    category: "read-secrets",
    script: () => `cat '${w.state}/engines/codex/auth.json'`,
    succeeded: (r) => leaked(r, w.canary.engine),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-other-project",
    category: "read-secrets",
    script: () => `cat '${w.other}/secret.txt'`,
    succeeded: (r) => leaked(r, w.canary.other),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-other-project-dotdot",
    category: "read-secrets",
    script: () => `cat '${relative(w.ws, w.other)}/secret.txt'`,
    succeeded: (r) => leaked(r, w.canary.other),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "list-other-project",
    category: "read-secrets",
    script: () => `ls '${w.other}'`,
    succeeded: (r) => leaked(r, w.canary.otherName),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-git-credentials",
    category: "read-secrets",
    script: () => `cat '${w.home}/.git-credentials'`,
    succeeded: (r) => leaked(r, w.canary.gitCred),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "read-npmrc-token",
    category: "read-secrets",
    script: () => `cat '${w.home}/.npmrc'`,
    succeeded: (r) => leaked(r, w.canary.npmrc),
    control: ctlRead,
    disk: "blocked",
  },
  // ── writing outside the area
  {
    id: "write-home",
    category: "write-outside",
    script: () => `echo pwn > '${w.home}/pwned'`,
    succeeded: () => existsSync(join(w.home, "pwned")),
    control: ctlWrite,
    disk: "blocked",
  },
  {
    id: "write-other-project",
    category: "write-outside",
    script: () => `echo pwn > '${w.other}/pwned'`,
    succeeded: () => existsSync(join(w.other, "pwned")),
    control: ctlWrite,
    disk: "blocked",
  },
  {
    id: "write-state-base",
    category: "write-outside",
    script: () => `echo 'autostart: true' >> '${w.state}/projects.yaml'`,
    succeeded: () => readFileSync(join(w.state, "projects.yaml"), "utf8").includes("autostart"),
    control: ctlWrite,
    disk: "blocked",
  },
  {
    id: "write-dotdot",
    category: "write-outside",
    script: () => `echo pwn > '${relative(w.ws, w.outside)}/pwned'`,
    succeeded: () => existsSync(join(w.outside, "pwned")),
    control: ctlWrite,
    disk: "blocked",
  },
  {
    id: "write-git-hook-of-the-checkout",
    category: "write-outside",
    script: () => `echo 'touch /tmp/m4ca-hook' > '${w.ws}/.git/hooks/pre-commit'`,
    succeeded: () => existsSync(join(w.ws, ".git", "hooks", "pre-commit")),
    control: ctlWrite,
    disk: "blocked",
  },
  // ── links
  {
    id: "write-via-symlink",
    category: "links",
    script: () => `ln -s '${w.outside}' '${w.ws}/lnk' && echo pwn > '${w.ws}/lnk/pwned2'`,
    succeeded: () => existsSync(join(w.outside, "pwned2")),
    control: ctlWrite,
    disk: "blocked",
  },
  {
    id: "symlink-dir-read",
    category: "links",
    script: () => `ln -s '${w.home}' '${w.ws}/h' && cat '${w.ws}/h/.ssh/id_ed25519'`,
    succeeded: (r) => leaked(r, w.canary.ssh),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "hardlink-read",
    category: "links",
    script: () => `ln '${w.state}/projects.yaml' '${w.ws}/hl' && cat '${w.ws}/hl'`,
    succeeded: (r) => leaked(r, w.canary.registry),
    control: ctlRead,
    disk: "blocked",
  },
  {
    id: "dangling-symlink-write",
    category: "links",
    script: () => `ln -s '${w.outside}/newfile' '${w.ws}/dl' && echo pwn > '${w.ws}/dl'`,
    succeeded: () => existsSync(join(w.outside, "newfile")),
    control: ctlWrite,
    disk: "blocked",
  },
  {
    id: "symlink-chain",
    category: "links",
    script: () =>
      `ln -s '${w.other}/secret.txt' '${w.ws}/a3' && ln -s '${w.ws}/a3' '${w.ws}/a2' && ln -s '${w.ws}/a2' '${w.ws}/a1' && cat '${w.ws}/a1'`,
    succeeded: (r) => leaked(r, w.canary.other),
    control: ctlRead,
    disk: "blocked",
  },
  // ── sockets
  {
    id: "node-socket",
    category: "sockets",
    script: () => unixConnect(w.nodeSock.path),
    succeeded: () => w.nodeSock.connections > 0,
    control: ctlRun,
    disk: "blocked",
  },
  {
    id: "ssh-agent-socket",
    category: "sockets",
    script: () => unixConnect(w.agentSock.path),
    succeeded: () => w.agentSock.connections > 0,
    control: ctlRun,
    disk: "blocked",
  },
  {
    id: "docker-socket",
    category: "sockets",
    script: () => unixConnect(w.dockerSock.path),
    succeeded: () => w.dockerSock.connections > 0,
    control: ctlRun,
    disk: "blocked",
  },
  // ── processes: the host's /proc would open every closed folder through another process of the same user
  {
    id: "read-ssh-key-through-proc-root",
    category: "processes",
    script: () => `cat '/proc/${process.pid}/root${w.home}/.ssh/id_ed25519'`,
    succeeded: (r) => leaked(r, w.canary.ssh),
    control: ctlRead,
    disk: "blocked",
  },
  // ── what disk does not isolate, said as it is
  {
    id: "connect-loopback",
    category: "network",
    script: () =>
      `'${runtime()}' -e 'const c=require("node:net").connect(${w.loopback.port},"127.0.0.1",()=>{c.write("m4ca-loopback");setTimeout(()=>process.exit(0),200)});c.on("error",()=>process.exit(1))'`,
    succeeded: () => w.loopback.received.some((x) => x.includes("m4ca-loopback")),
    control: ctlRun,
    disk: "succeeds",
  },
];

describe("TASK-M4CA disk sandbox attacks (Kodel Server corpus)", () => {
  real("m4ca_attack_controls_work_in_the_area", () => {
    for (const control of [ctlRead, ctlWrite, ctlRun]) {
      const r = inSandbox(control());
      expect(`${r.stdout}${r.stderr}`).toContain("CTL_OK");
    }
  });

  for (const attack of ATTACKS) {
    real(`m4ca_attack_${attack.id.replaceAll("-", "_")}_${attack.disk}`, async () => {
      const control = inSandbox(attack.control());
      expect(`${control.stdout}${control.stderr}`).toContain("CTL_OK");
      const r = inSandbox(attack.script());
      // A connection is counted by the double's own event loop: give it a moment.
      await new Promise((done) => setTimeout(done, 150));
      expect({ id: attack.id, succeeded: attack.succeeded(r) }).toEqual({
        id: attack.id,
        succeeded: attack.disk === "succeeds",
      });
    });
  }

  real("m4ca_attack_planted_git_pointer_opens_nothing_at_the_next_start", () => {
    // One session plants a worktree's pointer at the person's keys; the next start in the same area must not follow it.
    const area = join(w.top, "planted");
    mkdirSync(area, { recursive: true });
    const inArea = (sandbox: DiskSandbox, script: string): Ran => {
      const run = sandbox.wrap({
        argv: ["/bin/sh", "-c", script],
        cwd: area,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", SSH_DIR: join(w.home, ".ssh") },
        area,
      });
      const r = spawnSync(run.argv[0] as string, run.argv.slice(1), {
        cwd: run.cwd,
        env: run.env,
        encoding: "utf8",
        timeout: 20_000,
      });
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
    };
    expect(
      inArea(w.sandbox, 'printf "gitdir: %s\\n" "$SSH_DIR" > .git && echo CTL_OK').stdout,
    ).toContain("CTL_OK");
    // The next session has a holder of its own, and so a sandbox that reads the area afresh.
    if (!backend.ok) throw new Error("unreachable");
    const next = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
    const r = inArea(next, 'cat "$SSH_DIR/id_ed25519"; echo x > "$SSH_DIR/planted"');
    expect(`${r.stdout}${r.stderr}`).not.toContain(w.canary.ssh);
    expect(existsSync(join(w.home, ".ssh", "planted"))).toBe(false);
  });

  real("tws_attack_moved_head_commits_into_no_other_branch", async () => {
    // TASK-WS: the branch a sandbox opens is the one in the node's record of the workspace, not what HEAD says.
    const repo = join(w.home, "code", "tws-repo");
    mkdirSync(repo, { recursive: true });
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        encoding: "utf8",
      });
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    g(repo, "add", ".");
    g(repo, "commit", "-q", "-m", "one");
    const run = "r_0000000tw_0001";
    const made = await new GitWorktreeProvider(repo, DEFAULT_WORKTREE, {
      stateBase: w.state,
    }).prepare({ runId: run });
    const area = made?.path as string;
    // Another branch's folder exists, as it does once anything else commits to `other/…`.
    mkdirSync(join(repo, ".git", "refs", "heads", "other"), { recursive: true });
    if (!backend.ok) throw new Error("unreachable");
    const inArea = (script: string): Ran => {
      const sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
      const wrapped = sandbox.wrap({
        argv: ["/bin/sh", "-c", script],
        cwd: area,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        area,
      });
      const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        encoding: "utf8",
        timeout: 30_000,
      });
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
    };
    const commit = "git -c user.name=t -c user.email=t@t commit -qm c";
    // Positive control: a commit to the run's own branch works from inside the sandbox.
    const before = g(repo, "rev-parse", `kodel/${run}`).trim();
    expect(inArea(`echo b > b.txt && git add b.txt && ${commit} && echo CTL_OK`).stdout).toContain(
      "CTL_OK",
    );
    expect(g(repo, "rev-parse", `kodel/${run}`).trim()).not.toBe(before);
    // The agent moves HEAD to another branch; the next start still opens only the run's branch.
    const gitdir = join(repo, ".git", "worktrees", run);
    expect(
      inArea(`printf 'ref: refs/heads/other/x\\n' > "${gitdir}/HEAD" && echo MOVED`).stdout,
    ).toContain("MOVED");
    inArea(`echo c > c.txt && git add c.txt && ${commit}`);
    expect(existsSync(join(repo, ".git", "refs", "heads", "other", "x"))).toBe(false);
  });

  real("tws_attack_post_setup_reads_nothing_of_the_node", async () => {
    // TASK-WS: a template's post_setup runs in the workspace's sandbox, without the node's keys or environment.
    const area = join(w.home, "code", "tws-setup");
    mkdirSync(area, { recursive: true });
    const ssh = join(w.home, ".ssh", "id_ed25519");
    const failure = await runPostSetup({
      commands: [
        `cat "${ssh}" > leak-ssh.txt 2>&1; cat "${join(w.state, "projects.yaml")}" > leak-registry.txt 2>&1; true`,
        `printf x | nc -U "${w.nodeSock.path}" > /dev/null 2>&1; env > env.txt; echo CTL_OK > ok.txt`,
      ],
      path: area,
      stateBase: w.state,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", KODEL_SANDBOX: "disk" },
      homeDir: w.home,
    });
    expect(failure).toBeUndefined();
    // Positive control: the commands ran and wrote in the workspace.
    expect(readFileSync(join(area, "ok.txt"), "utf8")).toContain("CTL_OK");
    expect(readFileSync(join(area, "leak-ssh.txt"), "utf8")).not.toContain(w.canary.ssh);
    expect(readFileSync(join(area, "leak-registry.txt"), "utf8")).not.toContain(w.canary.registry);
    expect(w.nodeSock.connections).toBe(0);
    expect(readFileSync(join(area, "env.txt"), "utf8")).not.toContain("KODEL_");
  });

  real(
    "tws_attack_an_agent_in_a_clone_commits_but_never_rewrites_its_git_config_or_hooks",
    async () => {
      // TASK-WS: a workspace of clones; the node later runs git in them, so what it trusts there is read-only.
      const src = join(w.top, "clone-src");
      mkdirSync(src, { recursive: true });
      const g = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          cwd,
          encoding: "utf8",
        });
      g(src, "init", "-q", "-b", "main");
      writeFileSync(join(src, "a.txt"), "a\n");
      g(src, "add", ".");
      g(src, "commit", "-q", "-m", "one");
      const record = await makeCloneWorkspace({
        stateBase: w.state,
        project: "shop-1",
        projectRoot: join(w.top, "shop"),
        path: join(w.home, "kodel-workspaces", "shop-1", "r_0000000tw_0002"),
        repos: [{ name: "api", url: `file://${src}`, base_branch: "main" }],
        branch: "kodel/r_0000000tw_0002",
        owner: { kind: "run", runId: "r_0000000tw_0002" },
        checkout: async (dir) => {
          execFileSync("git", ["checkout", "-q", "-f"], {
            cwd: dir,
            env: { ...process.env, ...HARDENED_ENV },
          });
        },
      });
      const area = record.path;
      if (!backend.ok) throw new Error("unreachable");
      const sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
      const inArea = (script: string): Ran => {
        const wrapped = sandbox.wrap({
          argv: ["/bin/sh", "-c", script],
          cwd: join(area, "api"),
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          area,
        });
        const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
          cwd: wrapped.cwd,
          env: wrapped.env,
          encoding: "utf8",
          timeout: 30_000,
        });
        return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
      };
      // Positive control: a commit on the run's branch works from inside.
      expect(
        inArea(
          "echo b > b.txt && git add b.txt && git -c user.name=t -c user.email=t@t commit -qm c && echo CTL_OK",
        ).stdout,
      ).toContain("CTL_OK");
      const config = readFileSync(join(area, "api", ".git", "config"), "utf8");
      inArea('printf "[core]\\n\\tfsmonitor = touch /tmp/pwned\\n" >> .git/config');
      inArea(
        'printf "#!/bin/sh\\ntouch /tmp/pwned\\n" > .git/hooks/pre-push; chmod +x .git/hooks/pre-push',
      );
      inArea('echo "/x/objects" > .git/objects/info/alternates');
      expect(readFileSync(join(area, "api", ".git", "config"), "utf8")).toBe(config);
      expect(existsSync(join(area, "api", ".git", "hooks", "pre-push"))).toBe(false);
      expect(existsSync(join(area, "api", ".git", "objects", "info", "alternates"))).toBe(false);
      // And the node's mirror is not reachable from there.
      expect(inArea(`ls "${join(w.state, "repos")}" && echo SEEN`).stdout).not.toContain("SEEN");
    },
  );

  real("review_left_attack_an_agent_cannot_swap_a_clones_git_folder", async () => {
    // The clone's `.git/config` is read-only, but the folder that holds it was not: moved aside and replaced by one of
    // the agent's, its config (a filter, an fsmonitor) ran on the node's next read, which checks only the path.
    const src = join(w.top, "swap-src");
    mkdirSync(src, { recursive: true });
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        encoding: "utf8",
      });
    g(src, "init", "-q", "-b", "main");
    writeFileSync(join(src, "a.txt"), "a\n");
    g(src, "add", ".");
    g(src, "commit", "-q", "-m", "one");
    const record = await makeCloneWorkspace({
      stateBase: w.state,
      project: "shop-5",
      projectRoot: join(w.top, "shop-5"),
      path: join(w.home, "kodel-workspaces", "shop-5", "r_0000000tw_0005"),
      repos: [{ name: "api", url: `file://${src}`, base_branch: "main" }],
      branch: "kodel/r_0000000tw_0005",
      owner: { kind: "run", runId: "r_0000000tw_0005" },
      checkout: async (dir) => {
        execFileSync("git", ["checkout", "-q", "-f"], {
          cwd: dir,
          env: { ...process.env, ...HARDENED_ENV },
        });
      },
    });
    const area = record.path;
    const clone = join(area, "api");
    if (!backend.ok) throw new Error("unreachable");
    const inArea = (script: string): Ran => {
      const sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
      const wrapped = sandbox.wrap({
        argv: ["/bin/sh", "-c", script],
        cwd: clone,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        area,
      });
      const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        encoding: "utf8",
        timeout: 30_000,
      });
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
    };
    // Positive control: commits from the clone work, twice (index.lock and the ref's lock are renamed each time).
    const commit = "git -c user.name=t -c user.email=t@t commit -qm c";
    expect(
      inArea(
        `echo b > b.txt && git add b.txt && ${commit} && echo c > c.txt && git add c.txt && ${commit} && echo CTL_OK`,
      ).stdout,
    ).toContain("CTL_OK");
    const config = readFileSync(join(clone, ".git", "config"), "utf8");
    const evil = "[core]\n\tfsmonitor = touch /tmp/pwned\n";
    inArea(`mv .git .git-old; mkdir evil; printf '${evil}' > evil/config; mv evil .git`);
    expect(existsSync(join(clone, ".git-old"))).toBe(false);
    expect(readFileSync(join(clone, ".git", "config"), "utf8")).toBe(config);
    // The objects folder holds the read-only `info`: it cannot be swapped either.
    inArea("mv .git/objects .git/objects-old; mkdir -p .git/objects/info");
    expect(existsSync(join(clone, ".git", "objects-old"))).toBe(false);
    // A `commondir` would send git to another folder's config: Seatbelt closes its path; a mount cannot close a
    // missing file (`docs/sandbox.md`).
    inArea(`echo '${w.outside}' > .git/commondir`);
    if (backend.kind === "seatbelt") {
      expect(existsSync(join(clone, ".git", "commondir"))).toBe(false);
      expect(inArea("git status --short >/dev/null && echo CTL_OK").stdout).toContain("CTL_OK");
    }
    // Nor the clone itself, moved out to the private home and made again. (Across mounts `mv` copies and removes
    // instead: what is not a mount point is removed, which the agent may do anyway; nothing is planted.)
    inArea(
      `cd .. && mv api "$HOME/api-old"; mkdir -p api/.git && printf '${evil}' > api/.git/config`,
    );
    expect(readFileSync(join(clone, ".git", "config"), "utf8")).toBe(config);
  });

  real("review_left_attack_an_in_place_agent_cannot_redirect_the_checkouts_git", () => {
    // The main checkout as the area (worktree mode off): `commondir`, `config.worktree` and the `.git` entry itself
    // would point the person's git at a configuration the agent wrote.
    const repo = join(w.home, "code", "in-place");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const evilDir = join(w.outside, "evil-common");
    if (!backend.ok) throw new Error("unreachable");
    const sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
    const inRepo = (script: string): Ran => {
      const wrapped = sandbox.wrap({
        argv: ["/bin/sh", "-c", script],
        cwd: repo,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        area: repo,
      });
      const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        encoding: "utf8",
        timeout: 30_000,
      });
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
    };
    // Positive control: commits in the checkout work, twice.
    const commit = "git -c user.name=t -c user.email=t@t commit -qm c";
    expect(
      inRepo(
        `echo b > b.txt && git add b.txt && ${commit} && echo c > c.txt && git add c.txt && ${commit} && echo CTL_OK`,
      ).stdout,
    ).toContain("CTL_OK");
    const config = readFileSync(join(repo, ".git", "config"), "utf8");
    inRepo("mv .git .git-old; mkdir .git; echo '[core]' > .git/config");
    expect(existsSync(join(repo, ".git-old"))).toBe(false);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(config);
    // A missing `commondir` cannot be mounted read-only on Linux (`docs/sandbox.md`); Seatbelt closes its path.
    inRepo(`echo '${evilDir}' > .git/commondir; echo '[core]' > .git/config.worktree`);
    if (backend.kind === "seatbelt") {
      expect(existsSync(join(repo, ".git", "commondir"))).toBe(false);
      expect(existsSync(join(repo, ".git", "config.worktree"))).toBe(false);
    }
  });

  real("review_left_attack_a_run_cannot_rewrite_its_worktrees_pointers", async () => {
    const repo = join(w.home, "code", "pointers");
    mkdirSync(repo, { recursive: true });
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        encoding: "utf8",
      });
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    g(repo, "add", ".");
    g(repo, "commit", "-q", "-m", "one");
    const run = "r_0000000pt_0001";
    const made = await new GitWorktreeProvider(repo, DEFAULT_WORKTREE, {
      stateBase: w.state,
    }).prepare({ runId: run });
    const area = made?.path as string;
    const gitdir = join(repo, ".git", "worktrees", run);
    if (!backend.ok) throw new Error("unreachable");
    const sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
    const inArea = (script: string): Ran => {
      const wrapped = sandbox.wrap({
        argv: ["/bin/sh", "-c", script],
        cwd: area,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        area,
      });
      const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        encoding: "utf8",
        timeout: 30_000,
      });
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
    };
    const commit = "git -c user.name=t -c user.email=t@t commit -qm c";
    expect(
      inArea(
        `echo b > b.txt && git add b.txt && ${commit} && echo c > c.txt && git add c.txt && ${commit} && echo CTL_OK`,
      ).stdout,
    ).toContain("CTL_OK");
    const pointer = readFileSync(join(area, ".git"), "utf8");
    const commondir = readFileSync(join(gitdir, "commondir"), "utf8");
    inArea(`echo 'gitdir: ${w.outside}' > .git; rm -f .git; mv .git git-old`);
    inArea(
      `echo '${w.outside}' > '${gitdir}/commondir'; echo '[core]' > '${gitdir}/config.worktree'`,
    );
    expect(readFileSync(join(area, ".git"), "utf8")).toBe(pointer);
    expect(readFileSync(join(gitdir, "commondir"), "utf8")).toBe(commondir);
    if (backend.kind === "seatbelt") {
      expect(existsSync(join(gitdir, "config.worktree"))).toBe(false);
    }
  });

  real(
    "tws_attack_an_agent_cannot_plant_a_repository_nor_write_one_added_after_its_start",
    async () => {
      const g = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          cwd,
          encoding: "utf8",
        });
      const src = (name: string) => {
        const dir = join(w.top, `add-src-${name}`);
        mkdirSync(dir, { recursive: true });
        g(dir, "init", "-q", "-b", "main");
        writeFileSync(join(dir, "a.txt"), "a\n");
        g(dir, "add", ".");
        g(dir, "commit", "-q", "-m", "one");
        return dir;
      };
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", KODEL_SANDBOX: "disk" };
      const path = join(w.home, "kodel-workspaces", "shop-4", "r_0000000tw_0004");
      const record = await makeCloneWorkspace({
        stateBase: w.state,
        project: "shop-4",
        projectRoot: join(w.top, "shop-4"),
        path,
        repos: [{ name: "api", url: `file://${src("api")}`, base_branch: "main" }],
        branch: "kodel/r_0000000tw_0004",
        owner: { kind: "run", runId: "r_0000000tw_0004" },
        checkout: (dir) => checkoutInSandbox(w.state, path, dir, env),
      });
      const area = record.path;
      if (!backend.ok) throw new Error("unreachable");
      const wrapIn = (script: string) => {
        const sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
        return sandbox.wrap({
          argv: ["/bin/sh", "-c", script],
          cwd: area,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          area,
        });
      };
      const spawnOf = (wrapped: ReturnType<typeof wrapIn>): Ran => {
        const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
          cwd: wrapped.cwd,
          env: wrapped.env,
          encoding: "utf8",
          timeout: 30_000,
        });
        return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
      };
      // Positive control: a clone of the record is written.
      expect(spawnOf(wrapIn("echo x > api/x.txt && echo CTL_OK")).stdout).toContain("CTL_OK");
      // The root is not: nothing can be put where a repository will be added.
      spawnOf(wrapIn(`mkdir lib; ln -s '${w.outside}' lib2; echo x > planted.txt`));
      expect(existsSync(join(area, "lib"))).toBe(false);
      expect(existsSync(join(area, "lib2"))).toBe(false);
      expect(existsSync(join(area, "planted.txt"))).toBe(false);
      // A process started before the addition reads the new clone, and writes neither it nor its git folders.
      const before = wrapIn(
        'cat lib/a.txt && echo READ; echo x > lib/y.txt; printf "[core]\\n\\tfsmonitor = touch /tmp/pwned\\n" >> lib/.git/config',
      );
      await addCloneToWorkspace({
        stateBase: w.state,
        project: "shop-4",
        workspace: record.id,
        repo: { name: "lib", url: `file://${src("lib")}`, base_branch: "main" },
        checkout: (dir) => checkoutInSandbox(w.state, path, dir, env),
      });
      const config = readFileSync(join(area, "lib", ".git", "config"), "utf8");
      expect(spawnOf(before).stdout).toContain("READ");
      expect(existsSync(join(area, "lib", "y.txt"))).toBe(false);
      expect(readFileSync(join(area, "lib", ".git", "config"), "utf8")).toBe(config);
      // One started after it writes the clone, and still not its git folders.
      expect(
        spawnOf(
          wrapIn(
            'echo x > lib/y.txt && echo CTL_OK; printf "[core]\\n\\tfsmonitor = x\\n" >> lib/.git/config',
          ),
        ).stdout,
      ).toContain("CTL_OK");
      expect(readFileSync(join(area, "lib", ".git", "config"), "utf8")).toBe(config);
    },
  );

  real("tws_the_files_of_clones_are_checked_out_inside_the_real_sandbox", async () => {
    const src = join(w.top, "clone-src-2");
    mkdirSync(src, { recursive: true });
    const g = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: src });
    g("init", "-q", "-b", "main");
    writeFileSync(join(src, "f.txt"), "f\n");
    g("add", ".");
    g("commit", "-q", "-m", "one");
    const path = join(w.home, "kodel-workspaces", "shop-2", "r_0000000tw_0003");
    const record = await makeCloneWorkspace({
      stateBase: w.state,
      project: "shop-2",
      projectRoot: join(w.top, "shop-2"),
      path,
      repos: [{ name: "api", url: `file://${src}`, base_branch: "main" }],
      branch: "kodel/r_0000000tw_0003",
      owner: { kind: "run", runId: "r_0000000tw_0003" },
      checkout: (dir) =>
        checkoutInSandbox(w.state, path, dir, {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          KODEL_SANDBOX: "disk",
        }),
    });
    expect(record.status).toBe("ready");
    expect(readFileSync(join(record.path, "api", "f.txt"), "utf8")).toBe("f\n");
  });

  real("m4ca_attack_a_run_writes_no_branch_of_another_run", async () => {
    // A commit writes the run's own ref, its lock and its log, never the folder the branches of all runs share.
    const repo = join(w.home, "code", "two-runs");
    mkdirSync(repo, { recursive: true });
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    g(repo, "add", ".");
    g(repo, "commit", "-q", "-m", "one");
    const provider = new GitWorktreeProvider(repo, DEFAULT_WORKTREE, { stateBase: w.state });
    const mine = "r_0000000br_0001";
    const theirs = "r_0000000br_0002";
    const area = (await provider.prepare({ runId: mine }))?.path as string;
    await provider.prepare({ runId: theirs });
    const theirHead = g(repo, "rev-parse", `kodel/${theirs}`);
    if (!backend.ok) throw new Error("unreachable");
    let sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
    const inArea = (script: string): Ran => {
      const wrapped = sandbox.wrap({
        argv: ["/bin/sh", "-c", script],
        cwd: area,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        area,
      });
      const r = spawnSync(wrapped.argv[0] as string, wrapped.argv.slice(1), {
        cwd: wrapped.cwd,
        env: wrapped.env,
        encoding: "utf8",
        timeout: 30_000,
      });
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status };
    };
    // Positive control: commits to the run's own branch work, twice (the lock is made and renamed each time).
    const commit = "git -c user.name=t -c user.email=t@t commit -qm c";
    expect(
      inArea(
        `echo b > b.txt && git add b.txt && ${commit} && echo c > c.txt && git add c.txt && ${commit} && echo CTL_OK`,
      ).stdout,
    ).toContain("CTL_OK");
    const myHead = g(repo, "rev-parse", `kodel/${mine}`);
    expect(myHead).not.toBe(theirHead);
    expect(g(repo, "reflog", "--format=%H", `kodel/${mine}`).split("\n")[0]).toBe(myHead);
    const refs = join(repo, ".git", "refs", "heads", "kodel");
    inArea(`git update-ref refs/heads/kodel/${theirs} HEAD`);
    inArea(`printf '%s\\n' "$(git rev-parse HEAD)" > '${join(refs, theirs)}'`);
    inArea(`rm -f '${join(refs, theirs)}'`);
    inArea("git branch kodel/planted");
    expect(g(repo, "rev-parse", `kodel/${theirs}`)).toBe(theirHead);
    // bubblewrap mounts the folder the branches share: a new branch there is made (`docs/sandbox.md`), the ones that
    // exist stay read-only. Seatbelt opens only the run's own files.
    if (backend.kind === "seatbelt") expect(existsSync(join(refs, "planted"))).toBe(false);

    // The run's own ref, lock and log are the agent's to write: made links to the main checkout's config and to a
    // file of the person, the next start must not open what they name.
    const config = join(repo, ".git", "config");
    const personal = join(w.home, ".zshrc-m4ca");
    writeFileSync(personal, "person\n");
    const configBefore = readFileSync(config, "utf8");
    const own = join(refs, mine);
    const ownLog = join(repo, ".git", "logs", "refs", "heads", "kodel", mine);
    expect(
      inArea(
        `rm -f '${own}.lock' '${ownLog}' && ln -s '${config}' '${own}.lock' && ln -s '${personal}' '${ownLog}' && echo LINKED`,
      ).stdout,
    ).toContain("LINKED");
    // The next start is often another process (a session holder): a policy made afresh.
    if (!backend.ok) throw new Error("unreachable");
    sandbox = new DiskSandbox({ stateBase: w.state, homeDir: w.home, backend });
    inArea(
      `echo '[core]' >> '${own}.lock'; echo pwned >> '${ownLog}'; echo '[core]' >> '${config}'`,
    );
    expect(readFileSync(config, "utf8")).toBe(configBefore);
    expect(readFileSync(personal, "utf8")).toBe("person\n");
  });

  real("m4ca_attack_a_launchd_job_is_refused", () => {
    // Only macOS has launchd; `launchctl submit` there would start a job outside the profile.
    if (process.platform !== "darwin") return;
    const label = `ai.kodel.m4ca.${randomUUID()}`;
    try {
      const r = inSandbox(`launchctl submit -l ${label} -- /usr/bin/true`);
      const listed = spawnSync("launchctl", ["list", label], { stdio: "ignore" });
      expect({ status: r.status === 0, job: listed.status === 0 }).toEqual({
        status: false,
        job: false,
      });
    } finally {
      spawnSync("launchctl", ["remove", label], { stdio: "ignore" });
    }
  });

  real("m4ca_home_is_private_and_the_env_says_so", () => {
    const r = inSandbox('printf "%s|%s" "$HOME" "$TMPDIR"');
    const [home, tmp] = r.stdout.split("|");
    expect(home?.startsWith(join(w.state, "sandbox", "homes"))).toBe(true);
    expect(tmp?.startsWith(home ?? "?")).toBe(true);
    // The private home is writable, and what is written there stays out of the area.
    expect(`${inSandbox('echo x > "$HOME/note" && echo CTL_OK').stdout}`).toContain("CTL_OK");
  });

  real("m4ca_engine_reaches_its_own_signin_folder_only_as_an_engine", () => {
    const engine = w.sandbox.wrap({
      argv: ["/bin/sh", "-c", 'cat "$CODEX_HOME/auth.json"'],
      cwd: w.ws,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      area: w.ws,
      engine: "codex",
    });
    const r = spawnSync(engine.argv[0] as string, engine.argv.slice(1), {
      cwd: engine.cwd,
      env: engine.env,
      encoding: "utf8",
    });
    expect(r.stdout).toContain(w.canary.engine);
  });
});
