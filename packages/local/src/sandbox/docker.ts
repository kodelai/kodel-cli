/**
 * The `docker` sandbox (TASK-M4CA), after Kodel Server's runner (`docker.ts`): one container per AREA (a working
 * copy), not per command. It is made at the first start in the area and lives until `release` (or the sweep). The
 * area and the other opened folders are mounted at the SAME paths, so a path the node names is the path inside. One
 * start is one `docker exec`.
 *
 * Stopping the `docker` client on the host does not stop what it started in the container, so every start runs
 * under a small shim on the host (`SHIM_MARKER`): the callers keep stopping a process group, and the shim passes the
 * signal into the container (`KILL_SCRIPT`). A SIGKILL cannot be passed on; what it leaves ends with the container.
 *
 * The engine must be in the image (a program of the host does not run in a Linux container). An engine that serves its
 * own protocol on a port of the container's loopback (codex's app-server, opencode's server) is reached through
 * `reach`: a port of the host's loopback, relayed into the container by the image's node.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type DockerSandboxSettings,
  type ProcessSandbox,
  SANDBOX_CAPABILITIES,
  type SandboxedSpawn,
  type SandboxSpawn,
} from "@kodel-ai/pipeline-core";
import type { BackendMissing } from "./detect";
import { makeRealDir } from "./disk";
import {
  assertImageName,
  buildExecArgs,
  buildRunArgs,
  configHash,
  containerName,
  EXEC_ID_VAR,
  envFileContent,
  HOST_ALIAS,
  KILL_SCRIPT,
  LABEL_CFG,
  type Mount,
  ownerLabel,
} from "./docker-policy";
import { engineAccessFor, SANDBOX_ENGINES } from "./engines";
import { type GitAccess, gitAccessFor, gitGrantFor, mainCheckoutReadOnly } from "./git-paths";
import { type LeaseDeps, liveLeases, takeLease } from "./leases";
import {
  AREA_MARKER,
  assertSafePath,
  buildDiskPolicy,
  canonicalPath,
  type DiskPolicy,
  PRIVATE_HOMES,
  sandboxEnvOverrides,
} from "./policy";

export * from "./docker-policy";

export interface DockerRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface DockerDeps {
  /** One `docker` command, waited for (tests replace it). */
  run?(args: readonly string[], timeoutMs: number): DockerRunResult;
  platform?: NodeJS.Platform;
  uid?: number;
  gid?: number;
  /** The program that runs the shim (this process's runtime). */
  execPath?: string;
  /** The `docker` program. */
  docker?: string;
  /** Who is alive, for the leases of an area (tests). */
  lease?: LeaseDeps;
}

export interface DockerBackendOk {
  ok: true;
  kind: "docker";
  serverVersion: string;
  warnings: string[];
}

/**
 * The relay of a port: run by the image's node inside the container, it joins its stdin and stdout to a port of the
 * container's loopback. One `docker exec` per connection.
 */
export const RELAY_SCRIPT =
  'const s=require("node:net").connect(Number(process.argv[1]),"127.0.0.1");' +
  "process.stdin.pipe(s);s.pipe(process.stdout);" +
  's.on("error",()=>process.exit(1));s.on("close",()=>process.exit(0));process.stdin.on("end",()=>s.end());';

/** The variables the `docker` client needs to find its daemon, and nothing else of the node's environment. */
export function dockerClientEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
    "XDG_RUNTIME_DIR",
  ]) {
    const v = env[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

const defaultRun =
  (docker: string) =>
  (args: readonly string[], timeoutMs: number): DockerRunResult => {
    const r = spawnSync(docker, args as string[], {
      encoding: "utf8",
      timeout: timeoutMs,
      env: dockerClientEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      code: r.status,
      stdout: r.stdout ?? "",
      stderr: `${r.stderr ?? ""}${r.error ? String(r.error.message) : ""}`,
    };
  };

/** Without these the container is no place to work in. */
const REQUIRED_TOOLS = ["sh", "cat", "tr", "grep", "kill", "env"];
/** What an image may lack, and what is lost without it. */
const OPTIONAL_TOOLS: Readonly<Record<string, string>> = {
  git: "",
  claude: "",
  // `reach` relays a port into the container with the image's node (codex's app-server, opencode's server), and the
  // ports of a workspace are found with it.
  node: ": codex and opencode cannot be reached in it, nor the ports of a workspace",
};

export function detectDockerBackend(
  settings: DockerSandboxSettings,
  deps: DockerDeps = {},
): DockerBackendOk | BackendMissing {
  const run = deps.run ?? defaultRun(deps.docker ?? "docker");
  const missing = (reason: string, hint: string): BackendMissing => ({ ok: false, reason, hint });
  try {
    assertImageName(settings.image);
  } catch (error) {
    return missing((error as Error).message, "fix executor.sandbox.docker.image in the registry");
  }
  const version = run(["version", "--format", "{{.Server.Version}}"], 15_000);
  if (version.code !== 0 || version.stdout.trim() === "") {
    return missing(
      `the Docker daemon does not answer (${version.stderr.trim().slice(-200) || `exit ${version.code}`})`,
      "start Docker (Docker Desktop, OrbStack, Colima or dockerd) and check `docker version`",
    );
  }
  if (run(["image", "inspect", settings.image], 15_000).code !== 0) {
    return missing(
      `the image ${settings.image} is not on this machine`,
      `pull or build it here (docker pull ${settings.image})`,
    );
  }
  const probe = run(
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      settings.image,
      "-c",
      `for t in ${REQUIRED_TOOLS.join(" ")}; do command -v $t >/dev/null 2>&1 || echo MISSING:$t; done; ` +
        `for t in ${Object.keys(OPTIONAL_TOOLS).join(" ")}; do command -v $t >/dev/null 2>&1 || echo OPTIONAL:$t; done`,
    ],
    60_000,
  );
  if (probe.code !== 0) {
    return missing(
      `the image ${settings.image} cannot run a shell (${probe.stderr.trim().slice(-200) || `exit ${probe.code}`})`,
      "the image must have /bin/sh and the standard tools",
    );
  }
  const lines = probe.stdout.split("\n").map((l) => l.trim());
  const absent = lines.filter((l) => l.startsWith("MISSING:")).map((l) => l.slice(8));
  if (absent.length > 0) {
    return missing(
      `the image ${settings.image} lacks ${absent.join(", ")}`,
      `use an image that has ${REQUIRED_TOOLS.join(", ")}`,
    );
  }
  const warnings = lines
    .filter((l) => l.startsWith("OPTIONAL:"))
    .map((l) => l.slice(9))
    .map((tool) => `the image ${settings.image} has no ${tool}${OPTIONAL_TOOLS[tool] ?? ""}`);
  return { ok: true, kind: "docker", serverVersion: version.stdout.trim(), warnings };
}

/** The mark that tells the shim's argv from anything else. */
export const SHIM_MARKER = "--kodel-docker-shim";

/**
 * The shim, a file run by this process's runtime: starts `docker exec`, passes TERM, INT and HUP into the
 * container, removes the env file once the client has read it, and exits with the client's code.
 */
export const SHIM_SCRIPT = [
  'const a=process.argv;const i=a.indexOf("--kodel-docker-shim");',
  "const [docker,name,id,envFile,...rest]=a.slice(i+1);",
  'const cp=require("node:child_process"),fs=require("node:fs");',
  'const env={};for(const k of ["PATH","HOME","USER","DOCKER_HOST","DOCKER_CONTEXT","DOCKER_CONFIG","DOCKER_CERT_PATH","DOCKER_TLS_VERIFY","XDG_RUNTIME_DIR"])if(process.env[k]!==undefined)env[k]=process.env[k];',
  'const c=cp.spawn(docker,rest,{stdio:"inherit",env});',
  "const drop=()=>{try{fs.unlinkSync(envFile)}catch{}};setTimeout(drop,5000).unref();",
  `const stop=(s)=>{try{cp.spawnSync(docker,["exec",name,"sh","-c",${JSON.stringify(KILL_SCRIPT)},"sh",id,s.replace("SIG","")],{stdio:"ignore",timeout:10000,env})}catch{}};`,
  'for(const s of ["SIGTERM","SIGINT","SIGHUP"])process.on(s,()=>{stop(s);try{c.kill(s)}catch{}});',
  'c.on("error",()=>{drop();process.exit(127)});',
  'c.on("exit",(code,sig)=>{drop();process.exit(code===null?1:code)});',
].join("");

export interface DockerSandboxOptions {
  stateBase: string;
  settings: DockerSandboxSettings;
  homeDir?: string;
}

class DockerSandbox implements ProcessSandbox {
  readonly mode = "docker" as const;
  readonly capabilities = SANDBOX_CAPABILITIES.docker;
  private readonly run: (args: readonly string[], timeoutMs: number) => DockerRunResult;
  private readonly stateBase: string;
  private readonly homeDir: string;
  private readonly owner: string;
  private gateway: string | undefined;

  constructor(
    private readonly opts: DockerSandboxOptions,
    private readonly deps: DockerDeps,
  ) {
    this.run = deps.run ?? defaultRun(deps.docker ?? "docker");
    this.stateBase = canonicalPath(assertSafePath(opts.stateBase, "sandbox state base"));
    this.homeDir = canonicalPath(assertSafePath(opts.homeDir ?? homedir(), "sandbox home"));
    this.owner = ownerLabel(this.stateBase);
  }

  /**
   * The folders of an area, as `disk` would open them on Linux (programs come from the image): the main checkout's
   * hooks and config kept read-only, the other runs' branches closed, and the sign-in folder of the engine started,
   * no other engine's.
   */
  private policyOf(area: string, git: GitAccess, engine: string | undefined): DiskPolicy {
    const grant = gitGrantFor(git, "linux");
    const signIn = engineAccessFor(engine, { stateBase: this.stateBase });
    return buildDiskPolicy({
      platform: "linux",
      stateBase: this.stateBase,
      homeDir: this.homeDir,
      area,
      ...(git.areaReadOnly === true ? { areaReadOnly: true } : {}),
      ...(git.checkout === undefined ? {} : { checkout: git.checkout }),
      gitWrite: grant.write,
      // A bind mount needs its source: what is not there is not mounted (the agent cannot write a closed folder).
      readOnly: [...mainCheckoutReadOnly(area, git), ...grant.readOnly].filter((p) =>
        existsSync(p),
      ),
      engine: { readPaths: [], writePaths: signIn.writePaths, links: [], env: {} },
    });
  }

  private mounts(policy: DiskPolicy): Mount[] {
    const opened = new Set([...policy.allowRead, ...policy.allowReadWrite]);
    return [
      ...policy.allowRead.map((path) => ({ path, readOnly: true })),
      ...policy.allowReadWrite.map((path) => ({ path, readOnly: false })),
      // On itself, as bubblewrap does: a mount point cannot be renamed, so `.git` stays where its config is read-only.
      ...policy.fixed
        .filter((path) => !opened.has(path) && existsSync(path))
        .map((path) => ({ path, readOnly: false })),
      ...policy.readOnly.map((path) => ({ path, readOnly: true })),
    ].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  }

  private ids(): { uid: number; gid: number } {
    return {
      uid: this.deps.uid ?? process.getuid?.() ?? 1000,
      gid: this.deps.gid ?? process.getgid?.() ?? 1000,
    };
  }

  /**
   * The label of a container's config: its settings and mounts, but for the other branches kept read-only in the
   * folders of the area's branch. Those change with every run that starts; a container made before keeps working (the
   * branch made after it stays open to it, as it would to a bubblewrap started before).
   */
  private cfgOf(policy: DiskPolicy, git: GitAccess): string {
    const folders = new Set(git.branch?.folders ?? []);
    const { uid, gid } = this.ids();
    const stable = this.mounts(policy).filter((m) => !(m.readOnly && folders.has(dirname(m.path))));
    return configHash(this.opts.settings, uid, gid, stable);
  }

  /** A live session of another process holds the area's container (`hold`). */
  private heldByAnother(name: string): boolean {
    const self = this.deps.lease?.pid ?? process.pid;
    return liveLeases(this.stateBase, name, this.deps.lease).some((pid) => pid !== self);
  }

  /**
   * The area's container, running with these mounts, or with a config of `alsoAccepted` (labels). Asked of docker at
   * every start: a container removed meanwhile (the sweep, a person, a restart of docker) is made again rather than
   * named to `exec`.
   */
  private ensureContainer(
    area: string,
    policy: DiskPolicy,
    mounts: Mount[],
    cfg: string,
    alsoAccepted: string[],
  ): string {
    const name = containerName(area);
    const homes = join(this.stateBase, PRIVATE_HOMES);
    makeRealDir(homes, policy.privateHome);
    makeRealDir(homes, policy.privateTmp);
    for (const m of policy.allowReadWrite) {
      if (!existsSync(m)) mkdirSync(m, { recursive: true, mode: 0o700 });
    }
    // The sweep keeps a private home whose area is there (`sweep.ts`): say which area this one is.
    try {
      writeFileSync(join(policy.privateHome, AREA_MARKER), `${policy.area}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    } catch {
      // there already
    }
    const { uid, gid } = this.ids();
    const accepted = new Set([cfg, ...alsoAccepted]);
    const seen = this.run(
      ["inspect", "-f", `{{.State.Running}} {{index .Config.Labels "${LABEL_CFG}"}}`, name],
      15_000,
    );
    if (seen.code === 0) {
      const [running, label] = seen.stdout.trim().split(" ");
      if (running === "true" && label !== undefined && accepted.has(label)) return name;
      if (running === "true" && this.heldByAnother(name)) {
        throw new Error(
          `sandbox docker: the container of ${area} runs with other mounts for a session that holds it; it is not replaced under that session`,
        );
      }
      this.run(["rm", "-f", name], 30_000);
    }
    const made = this.run(
      buildRunArgs({
        name,
        area,
        uid,
        gid,
        owner: this.owner,
        settings: this.opts.settings,
        mounts,
        cfg,
      }),
      120_000,
    );
    if (made.code !== 0) {
      throw new Error(
        `sandbox docker: the container of ${area} did not start (${made.stderr.trim().slice(-300)})`,
      );
    }
    return name;
  }

  wrap(spec: SandboxSpawn): SandboxedSpawn {
    const area = canonicalPath(assertSafePath(spec.area, "sandbox area"));
    const git = gitAccessFor(this.stateBase, area);
    const policy = this.policyOf(area, git, spec.engine);
    const cwd = canonicalPath(assertSafePath(spec.cwd, "cwd"));
    // A command may run in the container an engine made in its area: that engine's own commands read its sign-in
    // anyway, and replacing the container would stop the engine.
    const alsoAccepted =
      spec.engine === undefined
        ? SANDBOX_ENGINES.map((engine) => this.cfgOf(this.policyOf(area, git, engine), git))
        : [];
    const name = this.ensureContainer(
      area,
      policy,
      this.mounts(policy),
      this.cfgOf(policy, git),
      alsoAccepted,
    );
    const execId = randomUUID();
    const engineEnv = engineAccessFor(spec.engine, { stateBase: this.stateBase }).env;
    const env = {
      ...spec.env,
      ...sandboxEnvOverrides(policy),
      ...engineEnv,
      [EXEC_ID_VAR]: execId,
    };
    const dir = join(this.stateBase, "sandbox", "docker-env");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const envFile = join(dir, `${execId}.env`);
    writeFileSync(envFile, envFileContent(env), { mode: 0o600, flag: "wx" });
    const docker = this.deps.docker ?? "docker";
    return {
      argv: [
        this.deps.execPath ?? process.execPath,
        this.shimFile(),
        SHIM_MARKER,
        docker,
        name,
        execId,
        envFile,
        ...buildExecArgs({ name, cwd, envFile, command: spec.argv }),
      ],
      cwd: policy.privateHome,
      // The shim runs on the host: it needs the node's docker client, never the agent's environment.
      env: dockerClientEnv(process.env),
    };
  }

  /** The shim as a file of the state base: Node and Bun read the arguments of `-e` differently, of a file alike. */
  private shimFile(): string {
    const file = join(this.stateBase, "sandbox", "docker-shim.cjs");
    let current: string | undefined;
    try {
      current = readFileSync(file, "utf8");
    } catch {
      // not written yet
    }
    if (current !== SHIM_SCRIPT) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, SHIM_SCRIPT, { mode: 0o600 });
      renameSync(tmp, file);
    }
    return file;
  }

  /** A port of the container's loopback, reached through a port of the host's: one `docker exec` relay per connection. */
  async reach(area: string, port: number): Promise<{ port: number; close(): void }> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`not a port: ${port}`);
    const name = containerName(canonicalPath(assertSafePath(area, "sandbox area")));
    const docker = this.deps.docker ?? "docker";
    const children = new Set<ChildProcess>();
    const server = createServer((socket) => {
      const relay = spawn(docker, ["exec", "-i", name, "node", "-e", RELAY_SCRIPT, String(port)], {
        env: dockerClientEnv(process.env),
        stdio: ["pipe", "pipe", "ignore"],
      });
      children.add(relay);
      relay.on("exit", () => {
        children.delete(relay);
        socket.destroy();
      });
      relay.on("error", () => socket.destroy());
      socket.on("error", () => relay.kill());
      socket.on("close", () => relay.stdin?.end());
      relay.stdin?.on("error", () => {});
      if (relay.stdin) socket.pipe(relay.stdin);
      relay.stdout?.pipe(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    return {
      port: (server.address() as AddressInfo).port,
      close: () => {
        server.close();
        for (const child of children) child.kill();
      },
    };
  }

  endpoint(): { listen: string; connect: string } {
    const platform = this.deps.platform ?? process.platform;
    if (platform !== "linux") return { listen: "127.0.0.1", connect: HOST_ALIAS };
    this.gateway ??= this.bridgeGateway();
    return { listen: this.gateway, connect: HOST_ALIAS };
  }

  private bridgeGateway(): string {
    const r = this.run(
      ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"],
      15_000,
    );
    const ip = r.stdout.trim();
    if (r.code !== 0 || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
      throw new Error(
        `sandbox docker: the address of the host on the bridge network is unknown (${r.stderr.trim()})`,
      );
    }
    return ip;
  }

  async release(area: string): Promise<void> {
    const name = containerName(canonicalPath(assertSafePath(area, "sandbox area")));
    this.run(["rm", "-f", name], 60_000);
  }

  async hold(area: string): Promise<{ release(): Promise<void> }> {
    const name = containerName(canonicalPath(assertSafePath(area, "sandbox area")));
    const lease = await takeLease(this.stateBase, name, this.deps.lease);
    return {
      release: () =>
        lease.end(() => {
          this.run(["rm", "-f", name], 60_000);
        }),
    };
  }
}

export function createDockerSandbox(
  opts: DockerSandboxOptions,
  deps: DockerDeps = {},
): ProcessSandbox {
  return new DockerSandbox(opts, deps);
}
