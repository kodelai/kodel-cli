/**
 * The `disk` sandbox (TASK-M4CA): the file system of a process isolated by macOS Seatbelt or Linux bubblewrap.
 * Ported from Kodel Server's runner (`disk.ts`). Network, processes and resources are not isolated, and
 * `capabilities` says so.
 *
 * The private home of an area is `<state base>/sandbox/homes/<name>-<hash of the area>`: outside the area (an agent
 * would otherwise plant files a person later runs) and inside the closed state base. It is made at the first start
 * in the area and removed with the area (`release`) or by the sweep of homes whose area is gone.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  type ProcessSandbox,
  SANDBOX_CAPABILITIES,
  type SandboxedSpawn,
  type SandboxSpawn,
} from "@kodel-ai/pipeline-core";
import { buildBwrapArgv } from "./bwrap";
import type { DiskBackendOk } from "./detect";
import { engineAccessFor } from "./engines";
import { gitAccessFor, gitGrantFor, mainCheckoutReadOnly } from "./git-paths";
import {
  AREA_MARKER,
  assertSafePath,
  buildDiskPolicy,
  canonicalPath,
  type DiskPolicy,
  isInside,
  isSameOrInside,
  PRIVATE_HOMES,
  privateHomeFor,
  sandboxEnvOverrides,
  validatePersonPaths,
} from "./policy";
import { programFolders } from "./programs";
import { buildSeatbeltProfile } from "./seatbelt";

export interface DiskSandboxOptions {
  stateBase: string;
  backend: DiskBackendOk;
  readPaths?: readonly string[];
  writePaths?: readonly string[];
  /** The person's home folder, closed whole; `os.homedir()` by default. */
  homeDir?: string;
  /** The `PATH` whose program folders are opened; the node's own by default. */
  pathEnv?: string;
  /** The path of `bwrap` when it is not on `PATH`. */
  bwrap?: string;
}

/**
 * The private home belongs to the AGENT: inside the sandbox it may replace any file or folder there with a link, the
 * home itself included (Seatbelt opens it as a subpath). The node writes there WITHOUT a sandbox, so a write through a
 * planted link would land in a folder of the person. A folder the node makes there is therefore made one level at a
 * time from `root` (a folder the agent cannot write), and whatever is not a real folder on the way (a link, a file) is
 * removed first; a file is created exclusively (`wx`: `O_EXCL` does not follow a link).
 */
export function makeRealDir(root: string, dir: string): void {
  const target = resolve(dir);
  if (!isInside(root, target)) throw new Error(`refusing to make ${dir}: outside ${root}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let current = root;
  for (const part of relative(root, target).split(sep)) {
    current = join(current, part);
    const found = lstatSync(current, { throwIfNoEntry: false });
    if (found?.isDirectory()) continue;
    if (found !== undefined) rmSync(current, { force: true });
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      // made meanwhile: still checked by the next look of a start
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

function writeFileExclusive(path: string, data: string): void {
  try {
    rmSync(path, { force: true });
    writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  } catch {
    // a folder in its place, or a race with the agent: left as it is rather than written through
  }
}

/** The most areas whose policy is kept: bounds the memory of a node that sees thousands of runs. */
export const AREA_CACHE_MAX = 256;

interface AreaEntry {
  policy: DiskPolicy;
  profile?: string;
  ensured: boolean;
}

export class DiskSandbox implements ProcessSandbox {
  readonly mode = "disk" as const;
  readonly capabilities = SANDBOX_CAPABILITIES.disk;

  private readonly stateBase: string;
  private readonly homeDir: string;
  private readonly programs: string[];
  private readonly areas = new Map<string, AreaEntry>();

  /** Counts of work, for the tests of scale: one policy and one home per area, however many starts. */
  readonly stats = { policyBuilds: 0, areaEnsures: 0, profileBuilds: 0 };

  constructor(private readonly opts: DiskSandboxOptions) {
    this.stateBase = canonicalPath(assertSafePath(opts.stateBase, "sandbox state base"));
    this.homeDir = canonicalPath(assertSafePath(opts.homeDir ?? homedir(), "sandbox home"));
    this.programs = programFolders({
      pathEnv: opts.pathEnv ?? process.env.PATH,
      home: this.homeDir,
      platform: opts.backend.platform,
    });
    // The person's folders are checked at the start of the node, not at the first agent.
    validatePersonPaths(
      { readPaths: opts.readPaths ?? [], writePaths: opts.writePaths ?? [] },
      { stateBase: this.stateBase, homeDir: this.homeDir },
    );
  }

  private policyInput(area: string, engine?: string) {
    const platform = this.opts.backend.platform;
    const git = gitAccessFor(this.stateBase, area);
    const grant = gitGrantFor(git, platform);
    return {
      platform,
      stateBase: this.stateBase,
      homeDir: this.homeDir,
      area,
      ...(git.areaReadOnly === true ? { areaReadOnly: true } : {}),
      ...(git.checkout === undefined ? {} : { checkout: git.checkout }),
      gitWrite: grant.write,
      readPaths: this.opts.readPaths ?? [],
      writePaths: this.opts.writePaths ?? [],
      programPaths: this.programs,
      readOnly: [...mainCheckoutReadOnly(area, git), ...grant.readOnly],
      engine: engineAccessFor(engine, { stateBase: this.stateBase }),
    };
  }

  private entryFor(area: string, engine?: string): AreaEntry {
    const input = this.policyInput(area, engine);
    // What git opens and keeps closed is part of the key: a workspace of clones that gains a repository, or a
    // branch folder that gains another run's branch, gets a new policy.
    const key = [area, engine ?? "", ...input.gitWrite, "", ...input.readOnly].join("\0");
    const hit = this.areas.get(key);
    if (hit) return hit;
    const policy = buildDiskPolicy(input);
    this.stats.policyBuilds++;
    if (this.areas.size >= AREA_CACHE_MAX) {
      const oldest = this.areas.keys().next().value;
      if (oldest !== undefined) this.areas.delete(oldest);
    }
    const entry: AreaEntry = { policy, ensured: false };
    this.areas.set(key, entry);
    return entry;
  }

  /** The policy of an area (tests, diagnostics). */
  policyFor(area: string, engine?: string): DiskPolicy {
    return this.entryFor(area, engine).policy;
  }

  wrap(spec: SandboxSpawn): SandboxedSpawn {
    const entry = this.entryFor(spec.area, spec.engine);
    const policy = entry.policy;
    // The process must start inside its area or its private home: else its own folder would be closed to it, and a
    // refusal here is clearer than a strange error under the sandbox.
    const cwd = canonicalPath(assertSafePath(spec.cwd, "cwd"));
    if (!isSameOrInside(policy.area, cwd) && !isSameOrInside(policy.privateHome, cwd)) {
      throw new Error(`sandbox disk: the folder ${cwd} is outside the area ${policy.area}`);
    }
    this.ensure(entry);
    const overrides = {
      ...sandboxEnvOverrides(policy),
      // opencode is kept from the person's config by an empty folder of its own; the adapter's is in the state base.
      ...(spec.engine === "opencode"
        ? { OPENCODE_CONFIG_DIR: this.opencodeConfigDir(policy) }
        : {}),
    };
    const env = { ...spec.env, ...overrides };
    if (this.opts.backend.kind === "seatbelt") {
      entry.profile ??= this.buildProfile(policy);
      return {
        argv: [
          "/usr/bin/sandbox-exec",
          "-p",
          entry.profile,
          "/usr/bin/env",
          ...Object.entries(overrides).map(([k, v]) => `${k}=${v}`),
          ...spec.argv,
        ],
        cwd,
        env,
      };
    }
    return {
      argv: buildBwrapArgv(
        policy,
        { argv: spec.argv, cwd },
        this.opts.bwrap ? { bwrap: this.opts.bwrap } : {},
      ),
      cwd,
      env,
    };
  }

  endpoint(): { listen: string; connect: string } {
    return { listen: "127.0.0.1", connect: "127.0.0.1" };
  }

  async release(area: string): Promise<void> {
    const home = privateHomeFor(this.stateBase, canonicalPath(assertSafePath(area, "area")));
    this.forget(home);
    this.removeHome(home);
  }

  private opencodeConfigDir(policy: DiskPolicy): string {
    const dir = join(policy.privateHome, ".config", "kodel-opencode");
    this.makeInHomes(dir);
    return dir;
  }

  /** A folder of a private home, made without following what the agent planted there. */
  private makeInHomes(dir: string): void {
    makeRealDir(join(this.stateBase, PRIVATE_HOMES), dir);
  }

  private buildProfile(policy: DiskPolicy): string {
    this.stats.profileBuilds++;
    return buildSeatbeltProfile(policy);
  }

  private forget(privateHome: string): void {
    for (const [key, e] of this.areas) {
      if (e.policy.privateHome === privateHome) this.areas.delete(key);
    }
  }

  private ensure(entry: AreaEntry): void {
    // One `stat` per start rather than five `mkdir`s and a marker; a sweep may have removed the home.
    if (!entry.ensured || !existsSync(entry.policy.privateTmp)) {
      const { policy } = entry;
      this.makeInHomes(policy.privateTmp);
      for (const sub of [".cache", ".config", join(".local", "share"), join(".local", "state")]) {
        this.makeInHomes(join(policy.privateHome, sub));
      }
      writeFileExclusive(join(policy.privateHome, AREA_MARKER), `${policy.area}\n`);
      for (const dir of policy.engine.writePaths) mkdirSync(dir, { recursive: true, mode: 0o700 });
      entry.ensured = true;
      this.stats.areaEnsures++;
    }
    if (entry.policy.engine.links.length > 0) this.linkEngine(entry.policy);
  }

  /** The links to the engine's sign-in: made again only when missing or pointing elsewhere. */
  private linkEngine(policy: DiskPolicy): void {
    for (const { link, target } of policy.engine.links) {
      const at = join(policy.privateHome, link);
      // The folders on the way first: `readlink` and `unlink` would follow a link planted among them.
      this.makeInHomes(dirname(at));
      try {
        if (readlinkSync(at) === target) continue;
      } catch {
        // no link yet, or a plain file in its place
      }
      try {
        rmSync(at, { force: true });
      } catch {
        // a folder in its place: the link is not made, and the engine finds no sign-in
      }
      try {
        symlinkSync(target, at);
      } catch {
        // a race with the agent: the next start tries again
      }
    }
  }

  private removeHome(dir: string): boolean {
    const base = join(this.stateBase, PRIVATE_HOMES);
    // Only inside `<state base>/sandbox/homes/`: the path was made from an untrusted string.
    if (!isInside(base, dir)) throw new Error(`refusing to remove ${dir}: outside ${base}`);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
