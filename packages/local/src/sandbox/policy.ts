/**
 * The policy of the `disk` sandbox (TASK-M4CA): one structure both backends are built from (Seatbelt on macOS,
 * bubblewrap on Linux), so they cannot drift apart. Ported from Kodel Server's runner (`disk-policy.ts`).
 *
 * `disk` isolates the file system only. A process writes its area (the working copy), its private home and the
 * folders the person opened; it reads everything but the closed trees (the person's home, the node's state base).
 * Network, processes and resources are not isolated (`docs/sandbox.md`).
 *
 * Every path that reaches a Seatbelt profile or a bubblewrap argv is an untrusted string until it passed
 * `assertSafePath` and was made canonical (`realpath`; on macOS `/tmp` is `/private/tmp`, and a rule on the other
 * spelling would match nothing).
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export type DiskPlatform = "darwin" | "linux";

/** The folder of the state base that holds the private homes of the areas. */
export const PRIVATE_HOMES = join("sandbox", "homes");

/** A file in a private home naming the area it belongs to (the sweep removes the homes of areas gone). */
export const AREA_MARKER = ".area";

/** The system folders bubblewrap mounts read-only on Linux. */
export const LINUX_SYSTEM_READ_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/etc",
  "/opt",
  "/nix",
  // `/etc/resolv.conf` of a systemd host is a link into `/run/systemd/resolve`.
  "/run/systemd/resolve",
] as const;

/** Folders that can never be the state base to close: closing them whole breaks the system. */
export const SYSTEM_DIRS = [
  "/",
  "/etc",
  "/private",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/opt",
  "/var",
  "/private/var",
  "/tmp",
  "/private/tmp",
  "/run",
  "/System",
  "/Library",
] as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_PATH_LEN = 4096;

/** An absolute, normalized path with no control character (NUL and newline included). */
export function assertSafePath(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${what}: the path must be a non-empty string`);
  }
  if (value.length > MAX_PATH_LEN) throw new Error(`${what}: the path is too long`);
  if (CONTROL_CHARS.test(value)) throw new Error(`${what}: the path has a control character`);
  if (!isAbsolute(value)) throw new Error(`${what}: the path must be absolute (got ${value})`);
  return resolve(value);
}

/**
 * `realpath` of the part of the path that exists, and the rest as it is: a path not made yet (a private home before
 * its first start) is made canonical by its nearest existing parent.
 */
export function canonicalPath(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return resolve(path);
    tail.unshift(basename(head));
    head = parent;
  }
  return join(realpathSync(head), ...tail);
}

/**
 * The parents made canonical, the last part kept as it is: a link there is never followed. For the files of a git grant
 * (the run's ref, its lock, its log), which the agent may replace with a link to any file it wants opened next time
 * (`.git/config`, a file of the person). A rule on the link itself opens nothing: Seatbelt judges the path a link leads
 * to.
 */
export function canonicalParentPath(path: string): string {
  const resolved = resolve(path);
  const parent = dirname(resolved);
  return parent === resolved ? resolved : join(canonicalPath(parent), basename(resolved));
}

/**
 * A small file of a folder an agent writes (a marker, a git pointer), read without following a link and without
 * waiting: a FIFO in its place would hold the node's thread forever. Anything but a plain file is `undefined`.
 */
export function readPlainFile(path: string, maxBytes = 64 * 1024): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const buffer = Buffer.alloc(stat.size);
    const read = readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The folder of the state base that holds the working folders of the plugins developed on the node. */
export const DEV_PLUGINS = join("plugins", "dev");

const DEV_PLUGIN_ID = /^[a-z][a-z0-9-]{1,30}$/;

/**
 * The one area the state base may hold (TASK-YX58, `docs/sandbox.md`, "The working folder of a plugin"): the working
 * folder of a plugin developed on the node, `<state base>/plugins/dev/<id>`, exactly, as its canonical path (a link
 * that leads elsewhere is judged where it leads). Not its parent, not a folder inside it, nothing else of the base.
 */
export function isDevPluginArea(stateBase: string, area: string): boolean {
  const parent = join(stateBase, DEV_PLUGINS);
  return dirname(area) === parent && DEV_PLUGIN_ID.test(basename(area));
}

/** `child` is strictly inside `parent`. */
export function isInside(parent: string, child: string): boolean {
  const p = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(p) && child !== parent;
}

export function isSameOrInside(parent: string, child: string): boolean {
  return child === parent || isInside(parent, child);
}

/** The folders from the root down to `path` (neither `/` nor `path` itself): `getcwd` and `realpath` need them. */
export function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  let current = dirname(path);
  while (current !== dirname(current)) {
    out.unshift(current);
    current = dirname(current);
  }
  return out;
}

/** The private home of an area: in the state base, outside the area (the agent must not plant files there). */
export function privateHomeFor(stateBase: string, area: string): string {
  const key = createHash("sha256").update(area).digest("hex").slice(0, 12);
  const label = basename(area)
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_");
  return join(stateBase, PRIVATE_HOMES, `${label.slice(0, 48) || "area"}-${key}`);
}

/** What an engine needs of its own sign-in (`engines.ts`). */
export interface EngineAccess {
  readPaths: string[];
  writePaths: string[];
  /** Links put in the private home: `link` (relative to the home) to `target` on the host. */
  links: { link: string; target: string }[];
  /** The engine's variables, over `HOME` and `TMPDIR`. */
  env: Record<string, string>;
}

export const NO_ENGINE_ACCESS: EngineAccess = { readPaths: [], writePaths: [], links: [], env: {} };

export interface DiskPolicyInput {
  platform: DiskPlatform;
  /** The node's state base: closed whole, but for the private home and the engine's folder. */
  stateBase: string;
  /** The person's home folder: closed whole. */
  homeDir: string;
  /** The working copy: read and written (only read with `areaReadOnly`). */
  area: string;
  /** The area is read only; what is written in it is named by `gitWrite` (a workspace of clones). */
  areaReadOnly?: boolean;
  /** The main checkout the area is a worktree of: read only (`.git` is shared). */
  checkout?: string;
  /** The parts of the main checkout's `.git` a commit from the area writes (`gitWritePaths`). */
  gitWrite?: readonly string[];
  /** The person's folders (`executor.sandbox.read_paths` and `write_paths`). */
  readPaths?: readonly string[];
  writePaths?: readonly string[];
  /** Folders of programs the process runs (the engine, the toolchains on `PATH`): read only. */
  programPaths?: readonly string[];
  /** Paths inside the opened folders that stay read-only (`.git/hooks` and `.git/config` of a main checkout). */
  readOnly?: readonly string[];
  engine?: EngineAccess;
}

export interface DiskPolicy {
  platform: DiskPlatform;
  stateBase: string;
  area: string;
  privateHome: string;
  privateTmp: string;
  /** Trees closed to reading (macOS: `deny`; Linux: never mounted). */
  denyRead: string[];
  /** Opened after the closing, to read and write. */
  allowReadWrite: string[];
  /** Opened after the closing, to read. */
  allowRead: string[];
  /** Inside the opened folders, closed to writing again (last). */
  readOnly: string[];
  /**
   * The entries that hold a read-only path inside a writable folder, that folder included: they may not be renamed,
   * removed or replaced, or the agent would move the read-only path aside with its folder and put its own in its place
   * (`mv .git .git-old; mkdir .git; echo ... > .git/config`). What is inside them stays writable. Seatbelt closes the
   * entry itself (`literal`); bubblewrap and docker mount each on itself, and a mount point cannot be renamed.
   */
  fixed: string[];
  /** The parents of the opened folders: metadata only (`getcwd`, `realpath`), no listing. */
  ancestors: string[];
  /**
   * The direct parents of the area and of the private home: their listing is open (names, not contents). Real tools
   * need it: bun starts with an EMPTY environment when its parent cannot be listed (found on a live Seatbelt by
   * Kodel Server). The price: the names of the neighbours are seen, not their files. Not needed on Linux, where there
   * are no neighbours in the sandbox at all.
   */
  listable: string[];
  /** Linux: system folders mounted read-only. */
  systemRead: string[];
  /** Linux: closed folders inside a system folder, hidden by an empty tmpfs. */
  maskDirs: string[];
  engine: EngineAccess;
}

/** The person's folders: checked and made canonical; refused when they would open what is closed. */
export function validatePersonPaths(
  paths: { readPaths: readonly string[]; writePaths: readonly string[] },
  ctx: { stateBase: string; homeDir: string },
): { readPaths: string[]; writePaths: string[] } {
  const stateBase = canonicalPath(assertSafePath(ctx.stateBase, "sandbox state base"));
  const homeDir = canonicalPath(assertSafePath(ctx.homeDir, "sandbox home"));
  const check = (raw: string, kind: "read_paths" | "write_paths"): string => {
    const label = `executor.sandbox.${kind}`;
    const path = canonicalPath(assertSafePath(raw, label));
    if (path === "/") throw new Error(`${label}: "/" is not allowed`);
    if (path === homeDir) {
      throw new Error(
        `${label}: the whole home folder (${path}) is not allowed; name its sub-folders`,
      );
    }
    if (isSameOrInside(path, stateBase) || isSameOrInside(stateBase, path)) {
      throw new Error(`${label}: ${path} overlaps the state base of the node ${stateBase}`);
    }
    return path;
  };
  return {
    readPaths: [...new Set(paths.readPaths.map((p) => check(p, "read_paths")))],
    writePaths: [...new Set(paths.writePaths.map((p) => check(p, "write_paths")))],
  };
}

const canonical = (paths: readonly string[] | undefined, what: string): string[] =>
  (paths ?? []).map((p) => canonicalPath(assertSafePath(p, what)));

export function buildDiskPolicy(input: DiskPolicyInput): DiskPolicy {
  const stateBase = canonicalPath(assertSafePath(input.stateBase, "sandbox state base"));
  const homeDir = canonicalPath(assertSafePath(input.homeDir, "sandbox home"));
  const area = canonicalPath(assertSafePath(input.area, "sandbox area"));
  if ((SYSTEM_DIRS as readonly string[]).includes(stateBase)) {
    throw new Error(
      `sandbox disk: the state base ${stateBase} is a system folder and cannot be closed; keep it in a folder of its own (KODEL_STATE_DIR)`,
    );
  }
  if (area === "/" || area === homeDir || isSameOrInside(area, homeDir)) {
    throw new Error(`sandbox disk: the area ${area} would open the whole home folder`);
  }
  if (
    (isSameOrInside(area, stateBase) || isSameOrInside(stateBase, area)) &&
    !isDevPluginArea(stateBase, area)
  ) {
    throw new Error(`sandbox disk: the area ${area} overlaps the state base ${stateBase}`);
  }
  const person = validatePersonPaths(
    { readPaths: input.readPaths ?? [], writePaths: input.writePaths ?? [] },
    { stateBase, homeDir },
  );
  const privateHome = privateHomeFor(stateBase, area);
  const engine = input.engine ?? NO_ENGINE_ACCESS;
  const engineRead = canonical(engine.readPaths, "engine path");
  const engineWrite = canonical(engine.writePaths, "engine path");
  // Not followed at the last part: a file of the run's branch the agent made a link must not open what it names.
  const gitWrite = (input.gitWrite ?? []).map((p) =>
    canonicalParentPath(assertSafePath(p, "git path")),
  );
  const checkout =
    input.checkout === undefined ? [] : [canonicalPath(assertSafePath(input.checkout, "checkout"))];
  const programs = canonical(input.programPaths, "program path").filter(
    // A program folder never opens the home folder, the state base or anything that holds them.
    (p) =>
      !isSameOrInside(p, homeDir) && !isSameOrInside(p, stateBase) && !isSameOrInside(stateBase, p),
  );
  const denyRead = [
    ...new Set([homeDir, stateBase, ...(input.platform === "darwin" ? ["/Volumes"] : [])]),
  ];
  const allowReadWrite = [
    ...new Set([
      ...(input.areaReadOnly === true ? [] : [area]),
      privateHome,
      ...gitWrite,
      ...person.writePaths,
      ...engineWrite,
    ]),
  ];
  const allowRead = [
    ...new Set([
      ...(input.areaReadOnly === true ? [area] : []),
      ...checkout,
      ...person.readPaths,
      ...programs,
      ...engineRead,
    ]),
  ].filter((p) => !allowReadWrite.includes(p));
  const opened = [...allowReadWrite, ...allowRead];
  const ancestors = [...new Set(opened.flatMap(ancestorsOf))].filter((p) => !opened.includes(p));
  const listable =
    input.platform === "darwin" ? [...new Set([dirname(area), dirname(privateHome)])] : [];
  const readOnly = readOnlyPaths(input.platform, input.readOnly);
  return {
    platform: input.platform,
    stateBase,
    area,
    privateHome,
    privateTmp: join(privateHome, "tmp"),
    denyRead,
    allowReadWrite,
    allowRead,
    readOnly,
    fixed: fixedEntries(readOnly, allowReadWrite),
    ancestors,
    listable,
    systemRead: input.platform === "linux" ? [...LINUX_SYSTEM_READ_PATHS] : [],
    maskDirs:
      input.platform === "linux"
        ? [stateBase].filter((d) => LINUX_SYSTEM_READ_PATHS.some((r) => isInside(r, d)))
        : [],
    engine,
  };
}

/**
 * The read-only paths, canonical. On Linux a path whose last part is a link is dropped: a mount follows it, and the
 * agent may have made `.git/config` a link to a file of the person, which the next start would then mount for it to
 * read. Seatbelt only closes paths, so there a link is closed where it leads, as before.
 */
function readOnlyPaths(platform: DiskPlatform, paths: readonly string[] | undefined): string[] {
  const out = (paths ?? []).map((p) => {
    const path = assertSafePath(p, "read-only path");
    if (platform === "darwin") return canonicalPath(path);
    const parentOnly = canonicalParentPath(path);
    try {
      return lstatSync(parentOnly).isSymbolicLink() ? undefined : parentOnly;
    } catch {
      return parentOnly;
    }
  });
  return [...new Set(out.filter((p): p is string => p !== undefined))];
}

/** Every folder from a read-only path's parent up to the top of the writable folders that hold it. */
function fixedEntries(readOnly: readonly string[], writable: readonly string[]): string[] {
  const covered = (dir: string) => writable.some((w) => isSameOrInside(w, dir));
  const out = new Set<string>();
  for (const path of readOnly) {
    let dir = dirname(path);
    while (covered(dir) && dir !== dirname(dir)) {
      out.add(dir);
      dir = dirname(dir);
    }
  }
  return [...out];
}

/** `HOME`, `TMPDIR` and the XDG folders of a sandboxed process: all in its private home. */
export function sandboxEnvOverrides(policy: DiskPolicy): Record<string, string> {
  return {
    HOME: policy.privateHome,
    TMPDIR: policy.privateTmp,
    // claude keeps its own temp files (the shell's working-folder file, `/tmp/claude-<uid>` by default) apart from
    // TMPDIR; the sandbox's /tmp is read only, so without this its Bash tool fails before any command runs.
    CLAUDE_CODE_TMPDIR: policy.privateTmp,
    XDG_CACHE_HOME: join(policy.privateHome, ".cache"),
    XDG_CONFIG_HOME: join(policy.privateHome, ".config"),
    XDG_DATA_HOME: join(policy.privateHome, ".local", "share"),
    XDG_STATE_HOME: join(policy.privateHome, ".local", "state"),
    ...policy.engine.env,
  };
}
