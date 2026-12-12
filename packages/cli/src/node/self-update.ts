/**
 * A node that updates its own kodel (`kodel daemon run --self-update <channel>`, `docs/daemon.md`, "Updating the
 * node"). The person asks for it from a window (`POST /v1/node/update`); the node takes the kodel of its channel from
 * npm, checks it against the integrity npm gives for it, and puts its files in place of its own. The node then sees a
 * new build on disk and stops to be started again (75), as after any update of its files: the calls in hand finish,
 * the agents go on, and the service manager starts the new kodel.
 *
 * Only the package `@kodel-ai/kodel` of npm's registry is taken, at the version its channel names: no address, no
 * package and no file comes from the request.
 */
import { createHash } from "node:crypto";
import { access, constants, copyFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { realPath } from "@kodel-ai/local";
import { compareReleases, type NodeSelfUpdateView } from "@kodel-ai/node-client";

export const PACKAGE = "@kodel-ai/kodel";
export const REGISTRY = "https://registry.npmjs.org";
/** The channels a node follows: npm's dist-tags of the package (`stable` is npm's `latest`). */
export const NODE_CHANNELS = ["alpha", "beta", "stable"] as const;
export type NodeChannel = (typeof NODE_CHANNELS)[number];

export function isNodeChannel(value: string): value is NodeChannel {
  return (NODE_CHANNELS as readonly string[]).includes(value);
}

const distTag = (channel: NodeChannel) => (channel === "stable" ? "latest" : channel);

/**
 * The files of the package's `dist` the node runs, put in place in this order: the program itself last, since its
 * change is what stops the node.
 */
export const DIST_FILES = ["kodel-hook.js", "kodel-plugin-host.js", "kodel.js"] as const;

/** A package of kodel is a few MiB; more than this is not one. */
const MAX_TARBALL = 64 * 1024 * 1024;
/** Each of the two asks of npm (the channel, the package): together within the two minutes a window waits. */
const FETCH_TIMEOUT_MS = 50_000;

export interface SelfUpdateDeps {
  channel: NodeChannel;
  /** The release the node runs (`0.1.0-alpha.41`, without the commit). */
  current: string;
  /** The program file the node was started from (`process.argv[1]`). */
  program: string | undefined;
  fetch: typeof fetch;
  now: () => number;
}

export interface SelfUpdateFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export type SelfUpdateCheck = { ok: true; update: NodeSelfUpdateView } | SelfUpdateFailure;
export type SelfUpdateInstall = { ok: true; version: string } | SelfUpdateFailure;

export interface SelfUpdate {
  readonly channel: NodeChannel;
  check(): Promise<SelfUpdateCheck>;
  /** Installs `version`, which must be the one the channel names now. */
  install(version: string): Promise<SelfUpdateInstall>;
}

const failure = (status: number, code: string, message: string): SelfUpdateFailure => ({
  ok: false,
  status,
  code,
  message,
});

interface Published {
  version: string;
  tarball: string;
  integrity: string;
}

/** What the registry says the channel's version is, and where its package is. */
export function publishedOf(document: unknown, channel: NodeChannel): Published | string {
  if (typeof document !== "object" || document === null)
    return "the registry's answer is not a package";
  const doc = document as {
    name?: unknown;
    "dist-tags"?: Record<string, unknown>;
    versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }>;
  };
  if (doc.name !== PACKAGE) return "the registry answered for another package";
  const version = doc["dist-tags"]?.[distTag(channel)];
  if (typeof version !== "string" || compareReleases(version, version) !== 0) {
    return `npm has no ${channel} version of ${PACKAGE}`;
  }
  const dist = doc.versions?.[version]?.dist;
  const tarball = dist?.tarball;
  const integrity = dist?.integrity;
  if (typeof tarball !== "string" || typeof integrity !== "string") {
    return `the registry gives no package for ${version}`;
  }
  // The package is taken only from the registry itself, under the package's own name.
  const expected = `${REGISTRY}/${PACKAGE}/-/kodel-${version}.tgz`;
  if (tarball !== expected) return `the registry names an unexpected package file for ${version}`;
  if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)) {
    return `the registry gives no sha512 integrity for ${version}`;
  }
  return { version, tarball, integrity };
}

/** Whether `bytes` are what `integrity` (`sha512-<base64>`) says. */
export function integrityMatches(bytes: Uint8Array, integrity: string): boolean {
  const want = integrity.slice("sha512-".length);
  return createHash("sha512").update(bytes).digest("base64") === want;
}

/**
 * The regular files of a tar archive by their names. npm's packages are ustar archives; a pax or GNU header for a
 * long name is followed, and anything that is not a plain file is left out.
 */
export function untar(archive: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const text = (from: number, length: number) => {
    const slice = archive.subarray(from, from + length);
    const end = slice.indexOf(0);
    return new TextDecoder().decode(end === -1 ? slice : slice.subarray(0, end));
  };
  let at = 0;
  let longName: string | undefined;
  while (at + 512 <= archive.length) {
    if (archive.subarray(at, at + 512).every((b) => b === 0)) break;
    const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("a damaged archive");
    const type = String.fromCharCode(archive[at + 156] ?? 0);
    const prefix = text(at + 345, 155);
    const name = longName ?? (prefix === "" ? text(at, 100) : `${prefix}/${text(at, 100)}`);
    const start = at + 512;
    if (start + size > archive.length) throw new Error("a damaged archive");
    const body = archive.subarray(start, start + size);
    longName = undefined;
    if (type === "x") {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(body));
      if (path?.[1] !== undefined) longName = path[1];
    } else if (type === "L") {
      longName = new TextDecoder().decode(body).replace(/\0+$/, "");
    } else if (type === "0" || type === "\0") {
      files.set(name, body);
    }
    at = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** The node's `dist` folder, when it runs from one with kodel's files; otherwise why it cannot update itself. */
export async function distOf(program: string | undefined): Promise<string | { why: string }> {
  if (program === undefined) return { why: "the node does not know its program file" };
  let file: string;
  try {
    file = await realPath(program);
  } catch {
    return { why: "the node's program file is not found" };
  }
  if (basename(file) !== "kodel.js") {
    return { why: "the node runs from source, not from a built kodel" };
  }
  const dir = dirname(file);
  try {
    await access(dir, constants.W_OK);
    for (const name of DIST_FILES) await access(join(dir, name), constants.W_OK);
  } catch {
    return { why: `the node cannot write its own files in ${dir}` };
  }
  return dir;
}

export function createSelfUpdate(deps: SelfUpdateDeps): SelfUpdate {
  let installing = false;
  let installed: string | undefined;

  const published = async (): Promise<Published | SelfUpdateFailure> => {
    let document: unknown;
    try {
      const response = await deps.fetch(`${REGISTRY}/${PACKAGE.replace("/", "%2f")}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        return failure(502, "registry_failed", `npm answered ${response.status}`);
      }
      document = await response.json();
    } catch (error) {
      return failure(502, "registry_failed", `npm cannot be reached: ${messageOf(error)}`);
    }
    const found = publishedOf(document, deps.channel);
    return typeof found === "string" ? failure(502, "registry_failed", found) : found;
  };

  const viewOf = (latest: string | undefined, why: string | undefined): NodeSelfUpdateView => {
    const current = installed ?? deps.current;
    const order = latest === undefined ? undefined : compareReleases(latest, current);
    return {
      channel: deps.channel,
      current: deps.current,
      ...(latest === undefined ? {} : { latest }),
      // A channel the person moved the node to may name an older release: it is still the one to take.
      available: latest !== undefined && latest !== current && why === undefined,
      ...(order !== undefined && order < 0 ? { older: true } : {}),
      ...(installed === undefined ? {} : { installed }),
      ...(installing ? { installing: true } : {}),
      ...(why === undefined ? {} : { unavailable: why }),
      checked_at: deps.now(),
    };
  };

  return {
    channel: deps.channel,
    async check() {
      const dist = await distOf(deps.program);
      const latest = await published();
      if (!("version" in latest)) return latest;
      return {
        ok: true,
        update: viewOf(latest.version, typeof dist === "string" ? undefined : dist.why),
      };
    },
    async install(version) {
      if (installing) return failure(409, "update_busy", "The node is already updating itself.");
      if (installed !== undefined) {
        return failure(409, "update_done", `kodel ${installed} is in place; the node restarts.`);
      }
      installing = true;
      try {
        const dist = await distOf(deps.program);
        if (typeof dist !== "string") return failure(409, "update_unavailable", dist.why);
        const latest = await published();
        if (!("version" in latest)) return latest;
        if (latest.version !== version) {
          return failure(
            409,
            "update_moved",
            `The ${deps.channel} channel now names ${latest.version}, not ${version}: check again.`,
          );
        }
        let archive: Uint8Array;
        try {
          const response = await deps.fetch(latest.tarball, {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
          if (!response.ok) {
            return failure(
              502,
              "registry_failed",
              `npm answered ${response.status} for the package`,
            );
          }
          const length = Number(response.headers.get("content-length") ?? "0");
          if (length > MAX_TARBALL)
            return failure(502, "registry_failed", "the package is too large");
          archive = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
          return failure(
            502,
            "registry_failed",
            `the package cannot be downloaded: ${messageOf(error)}`,
          );
        }
        if (archive.length > MAX_TARBALL)
          return failure(502, "registry_failed", "the package is too large");
        if (!integrityMatches(archive, latest.integrity)) {
          return failure(502, "integrity_failed", "the package is not what npm's integrity says");
        }
        let files: Map<string, Uint8Array>;
        try {
          files = untar(gunzipSync(archive, { maxOutputLength: MAX_TARBALL * 4 }));
        } catch (error) {
          return failure(502, "package_refused", `the package cannot be read: ${messageOf(error)}`);
        }
        const manifest = files.get("package/package.json");
        let named: { name?: unknown; version?: unknown } = {};
        try {
          named = manifest ? JSON.parse(new TextDecoder().decode(manifest)) : {};
        } catch {
          // Refused below.
        }
        if (named.name !== PACKAGE || named.version !== version) {
          return failure(502, "package_refused", `the package is not ${PACKAGE} ${version}`);
        }
        const wanted = DIST_FILES.map((name) => ({
          name,
          body: files.get(`package/dist/${name}`),
        }));
        const lacking = wanted.filter((f) => f.body === undefined).map((f) => f.name);
        if (lacking.length > 0) {
          return failure(502, "package_refused", `the package lacks ${lacking.join(", ")}`);
        }
        try {
          await putInPlace(
            dist,
            wanted.map((f) => ({ name: f.name, body: f.body as Uint8Array })),
          );
        } catch (error) {
          return failure(
            500,
            "install_failed",
            `kodel ${version} could not be put in place: ${messageOf(error)}`,
          );
        }
        installed = version;
        return { ok: true, version };
      } finally {
        installing = false;
      }
    },
  };
}

/**
 * Writes the new files beside the old ones and renames them over, the program last: a rename within one folder is
 * whole, so the node never starts from a half-written file. The old files are copied aside first, and a rename that
 * fails midway puts back the ones already renamed over, so the folder never holds parts of two versions.
 */
async function putInPlace(dir: string, files: { name: string; body: Uint8Array }[]): Promise<void> {
  const staged: { from: string; to: string; kept: string }[] = [];
  const clean = () =>
    Promise.all(staged.flatMap((s) => [rm(s.from, { force: true }), rm(s.kept, { force: true })]));
  try {
    for (const file of files) {
      const to = join(dir, file.name);
      const from = join(dir, `.${file.name}.update-${process.pid}`);
      const kept = join(dir, `.${file.name}.previous-update-${process.pid}`);
      const mode = (await stat(to)).mode & 0o777;
      staged.push({ from, to, kept });
      await writeFile(from, file.body, { mode });
      await copyFile(to, kept);
    }
  } catch (error) {
    await clean();
    throw new Error(`${messageOf(error)}; the installed version is kept`);
  }
  const renamed: { to: string; kept: string }[] = [];
  try {
    for (const { from, to, kept } of staged) {
      await rename(from, to);
      renamed.push({ to, kept });
    }
  } catch (error) {
    // A copy that could not be put back is the only one of that old file left: it stays, and the answer names it.
    const stuck: string[] = [];
    for (const { to, kept } of renamed.reverse()) {
      await rename(kept, to).catch(() => stuck.push(kept));
    }
    await Promise.all(
      staged.flatMap((s) => [
        rm(s.from, { force: true }),
        ...(stuck.includes(s.kept) ? [] : [rm(s.kept, { force: true })]),
      ]),
    );
    if (stuck.length > 0) {
      throw new Error(
        `${messageOf(error)}; the previous files could not all be put back, they are kept as ${stuck.join(", ")}`,
      );
    }
    throw new Error(`${messageOf(error)}; the installed version is kept`);
  }
  await clean();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
