// The desktop's part of a release (`.github/workflows/release.yml`, `docs/desktop.md`, "Releases and updates").
//
//   bun scripts/release.ts config --channel alpha|beta|stable [--no-updater] --out <file>
//       the Tauri configuration a release build adds: the dmg, and (unless --no-updater) the updater's public key,
//       the address of its channel's manifest and the signed update artifacts
//   bun scripts/release.ts check --version <v> --channel <c>     the version may go to that channel
//   bun scripts/release.ts channels --channel <c>                 the channels whose manifest the release replaces
//   bun scripts/release.ts npm-tag --channel <c>                  the npm dist-tag of the channel
//   bun scripts/release.ts alpha-version --base <v> --run <n>     the version of an alpha build
//   bun scripts/release.ts alpha-next --base <v> < taken           the next alpha build, past the versions and tags
//       (one per line: `0.1.0-alpha.14`, `v0.1.0-alpha.14`, `refs/tags/v0.1.0-alpha.14`) already taken
//   bun scripts/release.ts manifest --version <v> --repo <owner/name> --dir <assets> [--platforms <k,k>]
//       [--notes <file>] --out <file>
//       latest.json for the updater, from the assets of the release
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = join(import.meta.dir, "..");

/** The updater's public key (`tauri signer generate`); its private key is only in CI's secrets. */
export const PUBKEY_FILE = join(here, "updater-key.pub");

/** Where the app looks for updates: a domain of our own, so where the files live can change without a new app. */
export const MANIFEST_BASE = "https://releases.kodel.ai/desktop";

/**
 * The update channels, from the least to the most tried: an alpha build of every change that lands in the working
 * branch, a beta and a stable release.
 */
export const CHANNELS = ["alpha", "beta", "stable"] as const;
export type Channel = (typeof CHANNELS)[number];

export function isChannel(value: string): value is Channel {
  return (CHANNELS as readonly string[]).includes(value);
}

/** A semantic version as release.yml takes it: `1.2.3` or `1.2.3-beta.4`. */
export function isVersion(value: string): boolean {
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(value);
}

/** The channel a version goes to: `1.2.3-alpha.N` to alpha, any other prerelease to beta, `1.2.3` to stable. */
export function checkChannel(version: string, channel: Channel): string | undefined {
  if (!isVersion(version)) return `not a semantic version: ${version}`;
  const dash = version.indexOf("-");
  const pre = dash === -1 ? undefined : version.slice(dash + 1);
  const alpha = pre !== undefined && /^alpha\.\d+$/.test(pre);
  if (channel === "stable" && pre !== undefined)
    return "a prerelease must not go to the stable channel";
  if (channel === "alpha" && !alpha) return "an alpha build is versioned <x.y.z>-alpha.<n>";
  if (channel === "beta" && pre === undefined)
    return "a stable version must go to the stable channel";
  if (channel === "beta" && alpha) return "an alpha build must go to the alpha channel";
  return undefined;
}

/**
 * The manifests a release writes: a stable release to the stable and the beta channel, so an app on the beta channel
 * moves on to it too; a beta to beta, an alpha build to alpha. The alpha channel takes only alpha builds: they are
 * built from the branch `alpha`, which has everything a release has, and their versions grow with each build, while
 * a beta of the same version would count as newer than every alpha of it and stop the channel there.
 */
export function manifestChannels(channel: Channel): Channel[] {
  if (channel === "stable") return ["stable", "beta"];
  return [channel];
}

/** npm's dist-tag of a channel: npm calls the stable one `latest`. */
export function npmTag(channel: Channel): string {
  return channel === "stable" ? "latest" : channel;
}

/**
 * The version of an alpha build: the version in the package.json of the branch `alpha` without its prerelease, and the
 * number of the build, which only grows.
 */
export function alphaVersion(base: string, run: number): string {
  if (!isVersion(base)) throw new Error(`not a semantic version: ${base}`);
  if (!Number.isSafeInteger(run) || run < 1) throw new Error(`not a build number: ${run}`);
  const dash = base.indexOf("-");
  return `${dash === -1 ? base : base.slice(0, dash)}-alpha.${run}`;
}

/**
 * The next alpha build of `base`: one past the highest number any taken version or tag of it carries, so builds made
 * by CI and on a person's machine never take the same number.
 */
export function nextAlpha(base: string, taken: string[]): string {
  const probe = alphaVersion(base, 1);
  const prefix = probe.slice(0, probe.length - 1);
  let highest = 0;
  for (const line of taken) {
    const name = line
      .trim()
      .replace(/^refs\/tags\//, "")
      .replace(/^v/, "");
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    if (!/^\d+$/.test(rest)) continue;
    highest = Math.max(highest, Number(rest));
  }
  return alphaVersion(base, highest + 1);
}

export function releaseConfig(
  channel: Channel,
  pubkey: string | undefined,
): Record<string, unknown> {
  const bundle: Record<string, unknown> = { targets: ["app", "dmg", "deb", "appimage"] };
  if (pubkey === undefined) return { bundle };
  return {
    bundle: { ...bundle, createUpdaterArtifacts: true },
    plugins: {
      updater: {
        pubkey,
        endpoints: [`${MANIFEST_BASE}/${channel}/latest.json`],
      },
    },
  };
}

/** One platform of the manifest, as the updater looks it up (`{os}-{arch}-{bundle}`, then `{os}-{arch}`). */
export interface PlatformEntry {
  url: string;
  signature: string;
}

export interface Manifest {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, PlatformEntry>;
}

/**
 * The assets of a release (their names, as the workflow uploads them) that the updater installs, by the key the app
 * looks them up with. The `.app` comes as `Kodel_<v>_<arch>.app.tar.gz` (the workflow names it: Tauri names both
 * architectures alike), the AppImage and the deb as Tauri names them.
 */
export function updaterAssets(version: string): Record<string, string> {
  return {
    "darwin-aarch64-app": `Kodel_${version}_aarch64.app.tar.gz`,
    "darwin-x86_64-app": `Kodel_${version}_x64.app.tar.gz`,
    "linux-x86_64-appimage": `Kodel_${version}_amd64.AppImage`,
    "linux-x86_64-deb": `Kodel_${version}_amd64.deb`,
  };
}

/**
 * latest.json from the files in `dir`. Every platform built (all of them unless `platforms` names some: an alpha
 * build makes fewer) must be there with its `.sig`, except the deb: the app never installs one (the person installs
 * the package), so its entry only tells it the version, and a missing signature is written as `unsigned`.
 */
export function buildManifest(input: {
  version: string;
  repo: string;
  files: string[];
  read: (name: string) => string;
  notes: string;
  now: Date;
  platforms?: string[];
}): Manifest {
  const tag = `v${input.version}`;
  const assets = updaterAssets(input.version);
  const wanted = input.platforms ?? Object.keys(assets);
  const unknown = wanted.filter((key) => !(key in assets));
  if (unknown.length > 0) throw new Error(`no platform ${unknown.join(", ")}`);
  const platforms: Record<string, PlatformEntry> = {};
  const missing: string[] = [];
  for (const [key, name] of Object.entries(assets)) {
    if (!wanted.includes(key)) continue;
    const sig = `${name}.sig`;
    const deb = key.endsWith("-deb");
    if (!input.files.includes(name) || (!deb && !input.files.includes(sig))) {
      missing.push(input.files.includes(name) ? sig : name);
      continue;
    }
    platforms[key] = {
      url: `https://github.com/${input.repo}/releases/download/${tag}/${encodeURIComponent(name)}`,
      signature: input.files.includes(sig) ? input.read(sig).trim() : "unsigned",
    };
  }
  if (missing.length > 0) throw new Error(`the release lacks ${missing.join(", ")}`);
  return {
    version: input.version,
    notes: input.notes,
    pub_date: input.now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms,
  };
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function required(args: string[], name: string): string {
  const value = option(args, name);
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} is required`);
  return value;
}

function main(argv: string[]): void {
  const [command, ...args] = argv;
  if (command === "config") {
    const channel = required(args, "--channel");
    if (!isChannel(channel)) throw new Error(`no channel ${channel}: ${CHANNELS.join(" or ")}`);
    let pubkey: string | undefined;
    if (!args.includes("--no-updater")) {
      if (!existsSync(PUBKEY_FILE)) throw new Error(`no updater key at ${PUBKEY_FILE}`);
      pubkey = readFileSync(PUBKEY_FILE, "utf8").trim();
      if (pubkey === "") throw new Error(`${PUBKEY_FILE} is empty`);
    }
    writeFileSync(
      required(args, "--out"),
      `${JSON.stringify(releaseConfig(channel, pubkey), null, 2)}\n`,
    );
    return;
  }
  if (command === "manifest") {
    const dir = required(args, "--dir");
    const notesFile = option(args, "--notes");
    const only = option(args, "--platforms");
    const manifest = buildManifest({
      ...(only ? { platforms: only.split(",").filter((p) => p !== "") } : {}),
      version: required(args, "--version"),
      repo: required(args, "--repo"),
      files: readdirSync(dir),
      read: (name) => readFileSync(join(dir, name), "utf8"),
      notes: notesFile ? readFileSync(notesFile, "utf8").trim() : "",
      now: new Date(),
    });
    writeFileSync(required(args, "--out"), `${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  if (command === "alpha-version") {
    console.log(alphaVersion(required(args, "--base"), Number(required(args, "--run"))));
    return;
  }
  if (command === "alpha-next") {
    console.log(nextAlpha(required(args, "--base"), readFileSync(0, "utf8").split("\n")));
    return;
  }
  if (command === "check" || command === "channels" || command === "npm-tag") {
    const channel = required(args, "--channel");
    if (!isChannel(channel)) throw new Error(`no channel ${channel}: ${CHANNELS.join(" or ")}`);
    if (command === "channels") {
      console.log(manifestChannels(channel).join("\n"));
      return;
    }
    if (command === "npm-tag") {
      console.log(npmTag(channel));
      return;
    }
    const problem = checkChannel(required(args, "--version"), channel);
    if (problem) throw new Error(problem);
    return;
  }
  throw new Error(
    "usage: release.ts config|manifest|check|channels|npm-tag|alpha-version|alpha-next ...",
  );
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
