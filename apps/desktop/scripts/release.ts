// The desktop's part of a release (`.github/workflows/release.yml`, `docs/desktop.md`, "Releases and updates").
//
//   bun scripts/release.ts config --channel beta|latest [--no-updater] --out <file>
//       the Tauri configuration a release build adds: the dmg, and (unless --no-updater) the updater's public key,
//       the address of its channel's manifest and the signed update artifacts
//   bun scripts/release.ts check --version <v> --channel <c>     the version may go to that channel
//   bun scripts/release.ts channels --channel <c>                 the channels whose manifest the release replaces
//   bun scripts/release.ts manifest --version <v> --repo <owner/name> --dir <assets> [--notes <file>] --out <file>
//       latest.json for the updater, from the assets of the release
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = join(import.meta.dir, "..");

/** The updater's public key (`tauri signer generate`); its private key is only in CI's secrets. */
export const PUBKEY_FILE = join(here, "updater-key.pub");

/** Where the app looks for updates: a domain of our own, so where the files live can change without a new app. */
export const MANIFEST_BASE = "https://releases.kodel.ai/desktop";

export const CHANNELS = ["beta", "latest"] as const;
export type Channel = (typeof CHANNELS)[number];

export function isChannel(value: string): value is Channel {
  return (CHANNELS as readonly string[]).includes(value);
}

/** A semantic version as release.yml takes it: `1.2.3` or `1.2.3-beta.4`. */
export function isVersion(value: string): boolean {
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(value);
}

/** The channel a version goes to: a prerelease to `beta` only, a stable one to `latest`. */
export function checkChannel(version: string, channel: Channel): string | undefined {
  if (!isVersion(version)) return `not a semantic version: ${version}`;
  const pre = version.includes("-");
  if (channel === "latest" && pre) return "a prerelease must not go to the latest channel";
  if (channel === "beta" && !pre) return "a stable version must go to the latest channel";
  return undefined;
}

/**
 * The manifests a release writes: a beta to the beta channel; a stable release to both, so an app on the beta
 * channel moves on to it too.
 */
export function manifestChannels(channel: Channel): Channel[] {
  return channel === "latest" ? ["latest", "beta"] : ["beta"];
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
 * latest.json from the files in `dir`. Every platform must be there with its `.sig`, except the deb: the app never
 * installs one (the person installs the package), so its entry only tells it the version, and a missing signature is
 * written as `unsigned`.
 */
export function buildManifest(input: {
  version: string;
  repo: string;
  files: string[];
  read: (name: string) => string;
  notes: string;
  now: Date;
}): Manifest {
  const tag = `v${input.version}`;
  const platforms: Record<string, PlatformEntry> = {};
  const missing: string[] = [];
  for (const [key, name] of Object.entries(updaterAssets(input.version))) {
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
    const manifest = buildManifest({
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
  if (command === "check" || command === "channels") {
    const channel = required(args, "--channel");
    if (!isChannel(channel)) throw new Error(`no channel ${channel}: ${CHANNELS.join(" or ")}`);
    if (command === "channels") {
      console.log(manifestChannels(channel).join("\n"));
      return;
    }
    const problem = checkChannel(required(args, "--version"), channel);
    if (problem) throw new Error(problem);
    return;
  }
  throw new Error("usage: release.ts config|manifest|check|channels ...");
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
