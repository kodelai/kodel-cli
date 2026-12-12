// A release built on a person's Mac instead of on GitHub's runners: the steps of `.github/workflows/release.yml`
// (`docs/desktop.md`, "A release from this machine"). It builds the macOS app here and the Linux one in Docker, puts
// the release together, and only after the person types the version publishes the CLI to npm and the release to
// GitHub and moves the update channel on.
//
//   bun apps/desktop/scripts/release-local.ts [--channel alpha|beta|stable] [--version <v>] [--ref <ref>]
//       [--dry-run] [--no-linux]
//
// --channel     alpha (default): the next free alpha of the branch `alpha`; beta or stable: --version is required and
//               the release is built from `main` (as by hand in CI), for Apple silicon and Intel
// --ref         what to build instead of origin/alpha or origin/main: a commit of that branch; to publish it must be on
//               GitHub already
// --dry-run     build and put the release together in the output folder; publish nothing
// --no-linux    no Linux build (no Docker needed); the release then has no Linux assets
//
// Secrets come from the environment or, when it has none, from the login keychain (service `kodel-release`, the
// account named as the variable): TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD (the updater),
// APPLE_API_PRIVATE_KEY (notarization, unless APPLE_API_KEY_PATH names the .p8). APPLE_SIGNING_IDENTITY (a Developer
// ID certificate in the keychain), APPLE_API_ISSUER and APPLE_API_KEY come from the environment. The script never
// prints or writes a secret, except the .p8 into a private temporary file that it removes.
//
// KODEL_RELEASE_HOME (default ~/.cache/kodel-release) keeps the source of each build, the Rust build cache, the
// downloads and the output (`out/<version>`).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  buildManifest,
  type Channel,
  checkChannel,
  isChannel,
  manifestChannels,
  nextAlpha,
  npmTag,
  PUBKEY_FILE,
  releaseConfig,
} from "./release.ts";

const desktop = join(import.meta.dir, "..");
const root = join(desktop, "..", "..");
const NPM_PACKAGE = "@kodel-ai/kodel";
const KEYCHAIN_SERVICE = "kodel-release";

export interface Options {
  channel: Channel;
  version?: string;
  ref?: string;
  dryRun: boolean;
  linux: boolean;
}

export function parseArgs(argv: string[]): Options {
  const options: Options = { channel: "alpha", dryRun: false, linux: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--channel") {
      const channel = value();
      if (!isChannel(channel)) throw new Error(`no channel ${channel}: alpha, beta or stable`);
      options.channel = channel;
    } else if (arg === "--version") options.version = value();
    else if (arg === "--ref") options.ref = value();
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--no-linux") options.linux = false;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (options.channel === "alpha" && options.version !== undefined)
    throw new Error("an alpha takes the next free number: leave --version out");
  if (options.channel !== "alpha" && options.version === undefined)
    throw new Error(`a ${options.channel} release needs --version`);
  return options;
}

/** The Macs a channel is built for, as release.yml builds them: an alpha for Apple silicon only. */
export function macArches(channel: Channel): { arch: "aarch64" | "x64"; triple: string }[] {
  const arm = { arch: "aarch64" as const, triple: "aarch64-apple-darwin" };
  if (channel === "alpha") return [arm];
  return [arm, { arch: "x64" as const, triple: "x86_64-apple-darwin" }];
}

/** The keys of latest.json this build makes, for `buildManifest`. */
export function platformsOf(channel: Channel, linux: boolean): string[] {
  const keys: string[] = macArches(channel).map((m) =>
    m.arch === "aarch64" ? "darwin-aarch64-app" : "darwin-x86_64-app",
  );
  if (linux) keys.push("linux-x86_64-appimage", "linux-x86_64-deb");
  return keys;
}

/** The notes of the release, as release.yml writes them. */
export function releaseNotes(input: {
  version: string;
  channel: Channel;
  sha: string;
  signed: boolean;
  updates: boolean;
  linux: boolean;
}): string {
  const v = input.version;
  const lines = [
    `Kodel ${v}: the desktop app and the \`kodel\` CLI (\`npm install -g ${NPM_PACKAGE}@${v}\`).`,
    "",
  ];
  if (input.channel === "alpha") {
    lines.push(
      `An alpha build of ${input.sha}: tested no more than its pull request.`,
      "",
      `- macOS: \`Kodel_${v}_aarch64.dmg\` (Apple silicon).`,
    );
  } else {
    lines.push(
      `- macOS: \`Kodel_${v}_aarch64.dmg\` (Apple silicon), \`Kodel_${v}_x64.dmg\` (Intel).`,
    );
  }
  if (input.linux)
    lines.push(`- Linux (x86_64): \`Kodel_${v}_amd64.AppImage\` or \`Kodel_${v}_amd64.deb\`.`);
  if (!input.signed) {
    lines.push(
      "",
      "**The macOS app is not signed yet.** macOS refuses to open it the first time: open it from",
      "System Settings → Privacy & Security → Open Anyway, or run `xattr -dr com.apple.quarantine /Applications/Kodel.app`.",
    );
  }
  if (!input.updates)
    lines.push("", "This build does not update itself: install the next release by hand.");
  return `${lines.join("\n")}\n`;
}

/**
 * Why the updater's private key cannot be what Tauri reads, without saying anything of the key itself: Tauri takes
 * a path to the key file or its content, the base64 of a minisign key (`untrusted comment: ...`). A key typed at
 * the prompt of `security add-generic-password -w` is cut to 128 characters, which still starts like a key.
 */
export function updaterKeyProblem(key: string, isFile: boolean): string | undefined {
  if (isFile) return undefined;
  const text = Buffer.from(key.trim(), "base64").toString("utf8");
  const line = text.split("\n")[1]?.trim() ?? "";
  // A minisign secret key: the algorithms, the KDF's salt and limits, and the key itself, 158 bytes.
  if (text.startsWith("untrusted comment:") && Buffer.from(line, "base64").length === 158)
    return undefined;
  return `TAURI_SIGNING_PRIVATE_KEY (${key.length} characters) is neither the path of the key file nor its whole content${
    key.length === 128
      ? ": cut to 128 characters, as the prompt of `security add-generic-password -w` cuts it"
      : ""
  }`;
}

/** SHA256SUMS as `sha256sum ./<file>` writes it. */
export function sha256sums(files: { name: string; bytes: Uint8Array }[]): string {
  return files
    .map((f) => `${createHash("sha256").update(f.bytes).digest("hex")}  ./${f.name}\n`)
    .join("");
}

// --- running things -------------------------------------------------------------------------------------------

function step(text: string): void {
  console.log(`\n=== ${text}`);
}

function fail(text: string): never {
  throw new Error(text);
}

function run(
  program: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
): void {
  const result = spawnSync(program, args, {
    cwd: opts.cwd ?? root,
    env: { ...process.env, ...opts.env },
    stdio: "inherit",
  });
  if (result.error) fail(`${program}: ${result.error.message}`);
  if (result.status !== 0) fail(`${program} ${args.join(" ")} exited with ${result.status}`);
}

function read(program: string, args: string[], cwd = root): string {
  const result = spawnSync(program, args, { cwd, encoding: "utf8" });
  if (result.error) fail(`${program}: ${result.error.message}`);
  if (result.status !== 0)
    fail(`${program} ${args.join(" ")} exited with ${result.status}: ${result.stderr.trim()}`);
  return result.stdout;
}

function succeeds(program: string, args: string[], cwd = root): boolean {
  const result = spawnSync(program, args, { cwd, stdio: "ignore" });
  return !result.error && result.status === 0;
}

/** A secret from the environment, else from the login keychain; never printed. */
function secret(name: string): string | undefined {
  const env = process.env[name];
  if (env) return env;
  if (process.platform !== "darwin") return undefined;
  const found = spawnSync(
    "security",
    ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"],
    { encoding: "utf8" },
  );
  if (found.status !== 0) return undefined;
  const value = found.stdout.replace(/\n$/, "");
  return value === "" ? undefined : value;
}

function setVersion(file: string, version: string): void {
  const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  pkg.version = version;
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}

// --- the release ----------------------------------------------------------------------------------------------

interface Signing {
  env: Record<string, string>;
  signed: boolean;
  updates: boolean;
  cleanup: () => void;
}

function signing(dryRun: boolean): Signing {
  const env: Record<string, string> = {};
  const cleanups: (() => void)[] = [];
  const key = secret("TAURI_SIGNING_PRIVATE_KEY");
  const pub = existsSync(PUBKEY_FILE) && readFileSync(PUBKEY_FILE, "utf8").trim() !== "";
  if (key && !pub) fail(`the updater key is set but ${PUBKEY_FILE} is missing`);
  if (!key && pub && !dryRun)
    fail(
      `no TAURI_SIGNING_PRIVATE_KEY (environment or keychain service ${KEYCHAIN_SERVICE}): the updater needs it beside ${PUBKEY_FILE}`,
    );
  if (key) {
    const problem = updaterKeyProblem(key, existsSync(key));
    if (problem) fail(problem);
    env.TAURI_SIGNING_PRIVATE_KEY = key;
    const password = secret("TAURI_SIGNING_PRIVATE_KEY_PASSWORD");
    if (password) env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = password;
  }
  const identity = process.env.APPLE_SIGNING_IDENTITY;
  if (identity) {
    const issuer = process.env.APPLE_API_ISSUER;
    const apiKey = process.env.APPLE_API_KEY;
    if (!issuer || !apiKey) fail("APPLE_SIGNING_IDENTITY needs APPLE_API_ISSUER and APPLE_API_KEY");
    let keyPath = process.env.APPLE_API_KEY_PATH;
    if (!keyPath) {
      const p8 = secret("APPLE_API_PRIVATE_KEY");
      if (!p8) fail("notarization needs APPLE_API_KEY_PATH or APPLE_API_PRIVATE_KEY");
      const dir = mkdtempSync(join(tmpdir(), "kodel-release-"));
      keyPath = join(dir, `AuthKey_${apiKey}.p8`);
      writeFileSync(keyPath, p8, { mode: 0o600 });
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    }
    Object.assign(env, {
      APPLE_SIGNING_IDENTITY: identity,
      APPLE_API_ISSUER: issuer,
      APPLE_API_KEY: apiKey,
      APPLE_API_KEY_PATH: keyPath,
    });
  } else {
    console.warn("warning: no APPLE_SIGNING_IDENTITY: the macOS app is built unsigned");
  }
  if (!key) console.warn("warning: no updater key: this build does not update itself");
  return {
    env,
    signed: Boolean(identity),
    updates: Boolean(key),
    cleanup: () => {
      for (const c of cleanups) c();
    },
  };
}

function takenVersions(): string[] {
  const tags = read("git", ["ls-remote", "--tags", "origin", "refs/tags/v*"])
    .split("\n")
    .map((line) => line.split(/\s+/)[1] ?? "");
  const npm = spawnSync("npm", ["view", NPM_PACKAGE, "versions", "--json"], { encoding: "utf8" });
  let published: string[] = [];
  if (npm.status === 0) {
    const parsed = JSON.parse(npm.stdout) as string[] | string;
    published = Array.isArray(parsed) ? parsed : [parsed];
  } else {
    console.warn("warning: npm did not list the published versions; going by the tags only");
  }
  return [...tags, ...published];
}

function startLinux(src: string, out: string, version: string, sign: Signing): ChildProcess {
  const dockerfile = join(desktop, "scripts", "release-linux.Dockerfile");
  const hash = createHash("sha256").update(readFileSync(dockerfile)).digest("hex").slice(0, 12);
  const image = `kodel-release-linux:${hash}`;
  if (!succeeds("docker", ["image", "inspect", image])) {
    step(`Linux: building the image ${image}`);
    run("docker", [
      "build",
      "--platform",
      "linux/amd64",
      "-t",
      image,
      "-f",
      dockerfile,
      join(desktop, "scripts"),
    ]);
  }
  const env = Object.keys(sign.env).filter((name) => name.startsWith("TAURI_SIGNING_"));
  const script = `
set -euo pipefail
rsync -a --delete --exclude node_modules --exclude .cache --exclude target --exclude dist --exclude kodel-bundle /src/ /work/
cd /work
bun install --frozen-lockfile
cd apps/desktop
rustup toolchain install
rm -rf src-tauri/target/release/bundle
APPIMAGE_EXTRACT_AND_RUN=1 bun run build -- --config /work/.release/tauri.json
APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a bun run smoke
b=src-tauri/target/release/bundle
cp "$b/deb/Kodel_${version}_amd64.deb" "$b/appimage/Kodel_${version}_amd64.AppImage" /out/
cp "$b"/appimage/*.AppImage.sig "$b"/deb/*.deb.sig /out/ 2>/dev/null || true
`;
  const args = [
    "run",
    "--rm",
    "--platform",
    "linux/amd64",
    "-v",
    `${src}:/src:ro`,
    "-v",
    `${out}:/out`,
    "-v",
    "kodel-release-rustup:/root/.rustup",
    "-v",
    "kodel-release-cargo:/root/.cargo/registry",
    "-v",
    "kodel-release-bun:/root/.bun/install/cache",
    "-v",
    "kodel-release-target:/work/apps/desktop/src-tauri/target",
    "-v",
    "kodel-release-downloads:/work/apps/desktop/.cache",
    // The values pass through the environment of docker, never on its command line.
    ...env.flatMap((name) => ["-e", name]),
    image,
    "bash",
    "-c",
    script,
  ];
  const log = createWriteStream(join(out, "..", `linux-${version}.log`));
  const child = spawn("docker", args, {
    env: { ...process.env, ...sign.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

function waitFor(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.on("exit", (code) => resolve(code ?? 1));
  });
}

function buildMac(
  src: string,
  home: string,
  out: string,
  version: string,
  target: { arch: "aarch64" | "x64"; triple: string },
  config: string,
  sign: Signing,
): void {
  const app = join(src, "apps", "desktop");
  const cargoTarget = join(home, "target");
  const native =
    target.triple === `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`;
  const bundle = native
    ? join(cargoTarget, "release", "bundle")
    : join(cargoTarget, target.triple, "release", "bundle");
  rmSync(bundle, { recursive: true, force: true });
  if (!native) run("rustup", ["target", "add", target.triple], { cwd: app });
  const env = {
    ...sign.env,
    CARGO_TARGET_DIR: cargoTarget,
    KODEL_DESKTOP_DOWNLOADS: join(home, "downloads"),
  };
  step(`macOS ${target.arch}: build`);
  run(
    "bun",
    // --ci, as on a runner: the dmg is made without laying out its window through Finder, whose AppleScript times
    // out (or waits for an Automation permission) on a person's Mac.
    [
      "run",
      "build",
      "--",
      "--ci",
      "--config",
      config,
      ...(native ? [] : ["--target", target.triple]),
    ],
    {
      cwd: app,
      env,
    },
  );
  if (native || succeeds("arch", ["-x86_64", "/usr/bin/true"])) {
    step(`macOS ${target.arch}: smoke check`);
    run("bun", ["run", "smoke"], { cwd: app, env: { KODEL_BUNDLE_DIR: bundle } });
  } else {
    console.warn(`warning: no Rosetta: the ${target.arch} app is not smoke-checked`);
  }
  const appPath = join(bundle, "macos", "Kodel.app");
  if (sign.signed) {
    step(`macOS ${target.arch}: signature and notarization`);
    run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
    const entitlements = read("codesign", [
      "-d",
      "--entitlements",
      "-",
      join(appPath, "Contents", "Resources", "kodel", "bin", "node"),
    ]);
    if (!entitlements.includes("allow-jit"))
      fail("the bundled node lacks the allow-jit entitlement");
    // The voice of a manager needs the microphone under the hardened runtime (docs/voice.md).
    const own = read("codesign", ["-d", "--entitlements", "-", appPath]);
    if (!own.includes("com.apple.security.device.audio-input"))
      fail("the app lacks the audio-input entitlement: its voice would get no microphone");
    run("spctl", ["--assess", "--type", "execute", "--verbose", appPath]);
    run("xcrun", ["stapler", "validate", appPath]);
  }
  const dmg = `Kodel_${version}_${target.arch}.dmg`;
  copyFileSync(join(bundle, "dmg", dmg), join(out, dmg));
  if (sign.updates) {
    const tar = join(bundle, "macos", "Kodel.app.tar.gz");
    copyFileSync(tar, join(out, `Kodel_${version}_${target.arch}.app.tar.gz`));
    copyFileSync(`${tar}.sig`, join(out, `Kodel_${version}_${target.arch}.app.tar.gz.sig`));
  }
}

async function confirm(version: string): Promise<boolean> {
  if (!process.stdin.isTTY)
    fail("publishing asks the person at a terminal; run it in one, or pass --dry-run");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`\nType ${version} to publish it to npm and GitHub: `);
    return answer.trim() === version;
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (process.platform !== "darwin") fail("a release from this machine is built on a Mac");
  const home = process.env.KODEL_RELEASE_HOME || join(homedir(), ".cache", "kodel-release");
  mkdirSync(home, { recursive: true });

  step("Tools");
  for (const tool of ["git", "bun", "rustup", "gh", "npm"]) {
    if (!succeeds("which", [tool])) fail(`${tool} is not installed`);
  }
  if (options.linux && !succeeds("docker", ["info"]))
    fail("Docker does not answer (or pass --no-linux)");
  if (!options.dryRun) {
    if (!succeeds("gh", ["auth", "status"])) fail("gh is not signed in: gh auth login");
    if (!succeeds("npm", ["whoami"])) fail("npm is not signed in: npm login");
  }

  step("Source");
  const branch = options.channel === "alpha" ? "alpha" : "main";
  run("git", ["fetch", "--quiet", "origin", branch]);
  const ref = options.ref ?? `origin/${branch}`;
  const sha = read("git", ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  // A channel is released from its own branch: --ref may pick an earlier commit of it, never one from elsewhere.
  if (!succeeds("git", ["merge-base", "--is-ancestor", sha, `origin/${branch}`]))
    fail(
      `${sha} (${ref}) is not on origin/${branch}: a ${options.channel} is released from ${branch}`,
    );
  if (!options.dryRun && read("git", ["branch", "-r", "--contains", sha]).trim() === "")
    fail(`${sha} is not on GitHub: push it first`);
  const repo = read("gh", [
    "repo",
    "view",
    "--json",
    "nameWithOwner",
    "-q",
    ".nameWithOwner",
  ]).trim();

  const taken = takenVersions();
  let version: string;
  if (options.channel === "alpha") {
    const pkg = JSON.parse(read("git", ["show", `${sha}:packages/cli/package.json`])) as {
      version: string;
    };
    version = nextAlpha(pkg.version, taken);
  } else {
    version = options.version ?? fail("--version is required");
  }
  const problem = checkChannel(version, options.channel);
  if (problem) fail(problem);
  if (taken.some((t) => t.replace(/^refs\/tags\/v/, "") === version))
    fail(`${version} is already released`);
  console.log(`${version} on ${options.channel} from ${sha} (${ref}) for ${repo}`);

  const src = join(home, "src");
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  const tarball = join(home, "src.tar");
  run("git", ["archive", "--format=tar", "-o", tarball, sha]);
  run("tar", ["-xf", tarball, "-C", src]);
  rmSync(tarball);

  step(`Checks: typecheck, lint${options.channel === "alpha" ? "" : ", tests"}`);
  run("bun", ["install", "--frozen-lockfile"], { cwd: src });
  run("bun", ["run", "typecheck"], { cwd: src });
  run("bun", ["run", "lint"], { cwd: src });
  if (options.channel !== "alpha") run("bun", ["test"], { cwd: src });

  setVersion(join(src, "packages", "cli", "package.json"), version);
  setVersion(join(src, "apps", "desktop", "package.json"), version);

  const sign = signing(options.dryRun);
  try {
    const out = join(home, "out", version);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    mkdirSync(join(src, ".release"), { recursive: true });
    const config = join(src, ".release", "tauri.json");
    const pubkey = sign.updates ? readFileSync(PUBKEY_FILE, "utf8").trim() : undefined;
    writeFileSync(config, `${JSON.stringify(releaseConfig(options.channel, pubkey), null, 2)}\n`);

    let linux: ChildProcess | undefined;
    if (options.linux) {
      step(`Linux: building in Docker (log: ${join(home, "out", `linux-${version}.log`)})`);
      linux = startLinux(src, out, version, sign);
    }
    try {
      for (const target of macArches(options.channel))
        buildMac(src, home, out, version, target, config, sign);
    } catch (error) {
      // No release follows: the Linux build stops too rather than run on for nothing.
      linux?.kill();
      throw error;
    }
    if (linux) {
      step("Linux: waiting for the build");
      const code = await waitFor(linux);
      if (code !== 0) {
        const log = readFileSync(join(home, "out", `linux-${version}.log`), "utf8");
        console.error(log.split("\n").slice(-40).join("\n"));
        fail(`the Linux build exited with ${code}`);
      }
    }

    step("Assemble");
    const notes = releaseNotes({
      version,
      channel: options.channel,
      sha,
      signed: sign.signed,
      updates: sign.updates,
      linux: options.linux,
    });
    writeFileSync(join(out, "notes.md"), notes);
    if (sign.updates) {
      const manifest = buildManifest({
        version,
        repo,
        files: readdirSync(out),
        read: (name) => readFileSync(join(out, name), "utf8"),
        notes: notes.trim(),
        now: new Date(),
        platforms: platformsOf(options.channel, options.linux),
      });
      writeFileSync(join(out, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    const assets = readdirSync(out).filter((n) => /\.(dmg|deb|AppImage|app\.tar\.gz)$/.test(n));
    writeFileSync(
      join(out, "SHA256SUMS"),
      sha256sums(assets.sort().map((name) => ({ name, bytes: readFileSync(join(out, name)) }))),
    );
    for (const name of readdirSync(out).sort()) console.log(`  ${name}`);
    console.log(`\n${notes}`);

    if (options.dryRun) {
      console.log(`Dry run: nothing published. The release is in ${out}`);
      return;
    }
    if (!(await confirm(version))) {
      console.log(`Not published. The release is in ${out}`);
      return;
    }

    step("npm");
    run("bun", ["run", "build"], { cwd: src });
    run("node", ["scripts/check-artifact.mjs"], { cwd: src });
    for (const file of ["LICENSE", "README.md"])
      copyFileSync(join(src, file), join(src, "packages", "cli", file));
    run("npm", ["publish", "--tag", npmTag(options.channel), "--access", "public"], {
      cwd: join(src, "packages", "cli"),
    });

    step("GitHub release");
    const files = readdirSync(out)
      .filter((n) => n !== "notes.md")
      .map((n) => join(out, n));
    run("gh", [
      "release",
      "create",
      `v${version}`,
      ...(options.channel === "stable" ? [] : ["--prerelease"]),
      "--repo",
      repo,
      "--target",
      sha,
      "--title",
      `Kodel ${version}`,
      "--notes-file",
      join(out, "notes.md"),
      ...files,
    ]);

    if (sign.updates) {
      step("Update channels");
      for (const channel of manifestChannels(options.channel)) {
        const tag = `updates-${channel}`;
        if (!succeeds("gh", ["release", "view", tag, "--repo", repo])) {
          run("gh", [
            "release",
            "create",
            tag,
            "--prerelease",
            "--repo",
            repo,
            "--target",
            sha,
            "--title",
            `Update channel: ${channel}`,
            "--notes",
            `The manifest the desktop app checks for updates on the ${channel} channel. Not a release.`,
          ]);
        }
        run("gh", [
          "release",
          "upload",
          tag,
          join(out, "latest.json"),
          "--clobber",
          "--repo",
          repo,
        ]);
      }
    } else {
      console.log("No latest.json: no update channel moves");
    }
    console.log(`\nReleased ${version}: https://github.com/${repo}/releases/tag/v${version}`);
  } finally {
    sign.cleanup();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`release-local: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
