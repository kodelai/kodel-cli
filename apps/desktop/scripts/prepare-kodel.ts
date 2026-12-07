// Prepares the kodel the desktop app carries (`src-tauri/kodel-bundle/`), which `tauri build` copies into the
// bundle as a resource (`src-tauri/tauri.bundle.json`):
//
//   bin/kodel        the launcher (scripts/kodel-launcher.sh): runs bin/node with lib/kodel.js
//   bin/node         Node, from the official release tarball, checked against kodel-bundle.json
//   lib/kodel.js     the single-file build of packages/cli (and kodel-hook.js, kodel-plugin-host.js)
//   lib/plugins/     the plugins bundled with kodel (`builtin:<name>`)
//   lib/node_modules/@lydell/node-pty[-<os>-<arch>]   from the npm registry, checked against bun.lock
//   LICENSE.node     Node's license with the notices of what it bundles, shipped as it comes
//   manifest.json    what went in and where it came from
//
// Downloads are kept in `.cache/` (or `KODEL_DESKTOP_DOWNLOADS`) and checked again on every use.
//
//   bun scripts/prepare-kodel.ts [--target <rust target triple>] [--skip-cli-build]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = join(import.meta.dir, "..");
const root = join(here, "..", "..");
export const OUT_DIR = join(here, "src-tauri", "kodel-bundle");
export const PTY_MODULE = "@lydell/node-pty";

/** The Node and npm name of a platform, for each Rust target the app is built for. */
const TARGETS: Record<string, { os: string; arch: string }> = {
  "aarch64-apple-darwin": { os: "darwin", arch: "arm64" },
  "x86_64-apple-darwin": { os: "darwin", arch: "x64" },
  "aarch64-unknown-linux-gnu": { os: "linux", arch: "arm64" },
  "x86_64-unknown-linux-gnu": { os: "linux", arch: "x64" },
};

export function platformOf(triple: string): { os: string; arch: string } {
  const platform = TARGETS[triple];
  if (!platform) {
    throw new Error(
      `the desktop app carries no kodel for ${triple}; supported: ${Object.keys(TARGETS).join(", ")}`,
    );
  }
  return platform;
}

export interface NodePin {
  version: string;
  sha256: Record<string, string>;
}

export function readNodePin(text: string): NodePin {
  const parsed = JSON.parse(text) as { node?: Partial<NodePin> };
  const node = parsed.node;
  if (typeof node?.version !== "string" || typeof node.sha256 !== "object" || !node.sha256) {
    throw new Error("kodel-bundle.json: `node.version` and `node.sha256` are required");
  }
  return { version: node.version, sha256: node.sha256 };
}

/** The integrity (`sha512-<base64>`) bun.lock records for `name@version`. */
export function lockIntegrity(lock: string, name: string, version: string): string {
  const escaped = `${name}@${version}`.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const match = new RegExp(`\\["${escaped}",[^\\n]*?"(sha512-[A-Za-z0-9+/=]+)"\\]`).exec(lock);
  if (!match?.[1]) throw new Error(`bun.lock has no integrity for ${name}@${version}`);
  return match[1];
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sriOf(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** The file at `url`, from the cache when it is there; either way it must match `check`, or nothing is kept. */
async function download(
  url: string,
  cacheDir: string,
  check: (bytes: Uint8Array) => string | undefined,
): Promise<string> {
  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, url.split("/").pop() ?? "download");
  if (existsSync(file)) {
    const problem = check(readFileSync(file));
    if (problem === undefined) return file;
    console.warn(
      `prepare-kodel: ${file} in the cache does not match (${problem}); downloading again`,
    );
    rmSync(file);
  }
  console.log(`prepare-kodel: downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const problem = check(bytes);
  if (problem !== undefined) throw new Error(`${url}: ${problem}; nothing was kept`);
  writeFileSync(`${file}.part`, bytes);
  renameSync(`${file}.part`, file);
  return file;
}

function run(command: string, args: string[], cwd?: string): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

/** The first bytes of a Mach-O file: 32- and 64-bit, either byte order, and a universal ("fat") binary. */
const MACH_O = new Set(["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "bebafeca"]);

export function isMachO(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  return MACH_O.has(Buffer.from(head.subarray(0, 4)).toString("hex"));
}

/** Every Mach-O file under `dir` (Node, node-pty's module and its spawn helper), sorted. */
export function machOFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const fd = openSync(path, "r");
        const head = new Uint8Array(4);
        const read = readSync(fd, head, 0, 4, 0);
        closeSync(fd);
        if (isMachO(head.subarray(0, read))) found.push(path);
      }
    }
  };
  walk(dir);
  return found.sort();
}

/** The entitlements of the binaries the app carries: V8 needs its JIT under the hardened runtime. */
export const NODE_ENTITLEMENTS = join(here, "src-tauri", "entitlements", "kodel-node.plist");

/**
 * Signs each Mach-O file of the bundle with `identity` (Developer ID), the hardened runtime, a secure timestamp and
 * the entitlements V8 needs, before Tauri seals the app around them: notarization takes only an app whose every
 * binary is signed so. Without an identity nothing is signed, and Node keeps the Node project's signature.
 */
export function codesignArgs(file: string, identity: string): string[] {
  return [
    "--force",
    "--options",
    "runtime",
    // An ad-hoc signature (`-`, a local check of the release build) has no timestamp.
    ...(identity === "-" ? [] : ["--timestamp"]),
    "--entitlements",
    NODE_ENTITLEMENTS,
    "--sign",
    identity,
    file,
  ];
}

function hostTriple(): string {
  // From src-tauri, so the toolchain pinned for the app answers.
  return run("rustc", ["--print", "host-tuple"], join(here, "src-tauri")).trim();
}

function parseArgs(argv: string[]): { target?: string; skipCliBuild: boolean } {
  const options: { target?: string; skipCliBuild: boolean } = { skipCliBuild: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") options.target = argv[++i];
    else if (arg === "--skip-cli-build") options.skipCliBuild = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const triple = options.target ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple();
  const { os, arch } = platformOf(triple);
  const cacheDir = process.env.KODEL_DESKTOP_DOWNLOADS ?? join(here, ".cache", "downloads");
  const pin = readNodePin(readFileSync(join(here, "kodel-bundle.json"), "utf8"));
  const nodeName = `node-v${pin.version}-${os}-${arch}`;
  const nodeSha = pin.sha256[`${os}-${arch}`];
  if (!nodeSha) throw new Error(`kodel-bundle.json pins no Node for ${os}-${arch}`);

  const cliDir = join(root, "packages", "cli");
  if (!options.skipCliBuild) run("bun", ["run", "build"], cliDir);
  const cliPackage = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
    version: string;
    optionalDependencies?: Record<string, string>;
  };
  const ptyVersion = cliPackage.optionalDependencies?.[PTY_MODULE];
  if (!ptyVersion) throw new Error(`packages/cli does not depend on ${PTY_MODULE}`);
  const lock = readFileSync(join(root, "bun.lock"), "utf8");

  const nodeTarball = await download(
    `https://nodejs.org/dist/v${pin.version}/${nodeName}.tar.gz`,
    cacheDir,
    (bytes) => {
      const got = sha256Hex(bytes);
      return got === nodeSha ? undefined : `sha256 ${got}, kodel-bundle.json pins ${nodeSha}`;
    },
  );
  const ptyPackages = [PTY_MODULE, `${PTY_MODULE}-${os}-${arch}`];
  const ptyTarballs: string[] = [];
  for (const name of ptyPackages) {
    const integrity = lockIntegrity(lock, name, ptyVersion);
    const base = name.split("/")[1];
    ptyTarballs.push(
      await download(
        `https://registry.npmjs.org/${name}/-/${base}-${ptyVersion}.tgz`,
        cacheDir,
        (bytes) => {
          const got = sriOf(bytes);
          return got === integrity ? undefined : `integrity ${got}, bun.lock records ${integrity}`;
        },
      ),
    );
  }

  const work = mkdtempSync(join(tmpdir(), "kodel-bundle-"));
  try {
    const out = join(work, "kodel-bundle");
    mkdirSync(join(out, "bin"), { recursive: true });
    mkdirSync(join(out, "lib"), { recursive: true });

    run("tar", ["-xzf", nodeTarball, "-C", work, `${nodeName}/bin/node`, `${nodeName}/LICENSE`]);
    copyFileSync(join(work, nodeName, "bin", "node"), join(out, "bin", "node"));
    chmodSync(join(out, "bin", "node"), 0o755);
    copyFileSync(join(work, nodeName, "LICENSE"), join(out, "LICENSE.node"));
    copyFileSync(join(here, "scripts", "kodel-launcher.sh"), join(out, "bin", "kodel"));
    chmodSync(join(out, "bin", "kodel"), 0o755);

    for (const name of ["kodel.js", "kodel-hook.js", "kodel-plugin-host.js"]) {
      copyFileSync(join(cliDir, "dist", name), join(out, "lib", name));
    }
    // The plugins bundled with kodel (`from: builtin:<name>`) are found beside kodel.js.
    cpSync(join(cliDir, "dist", "plugins"), join(out, "lib", "plugins"), { recursive: true });
    // kodel.js is an ES module; saying so spares Node the guess.
    writeFileSync(
      join(out, "lib", "package.json"),
      `${JSON.stringify({ name: "kodel-bundled", private: true, type: "module", version: cliPackage.version }, null, 2)}\n`,
    );

    ptyPackages.forEach((name, i) => {
      const unpacked = join(work, `pkg-${i}`);
      mkdirSync(unpacked);
      run("tar", ["-xzf", ptyTarballs[i] as string, "-C", unpacked]);
      cpSync(join(unpacked, "package"), join(out, "lib", "node_modules", name), {
        recursive: true,
      });
    });
    // The darwin binary starts each child through this helper; it must stay executable.
    const helper = join(out, "lib", "node_modules", `${PTY_MODULE}-${os}-${arch}`, "spawn-helper");
    if (existsSync(helper)) chmodSync(helper, 0o755);

    const identity = process.env.APPLE_SIGNING_IDENTITY;
    if (os === "darwin" && identity) {
      for (const file of machOFiles(out)) run("codesign", codesignArgs(file, identity));
      console.log(`prepare-kodel: signed the binaries of the bundle as ${identity}`);
    }

    writeFileSync(
      join(out, "manifest.json"),
      `${JSON.stringify(
        {
          target: triple,
          kodel: cliPackage.version,
          node: {
            version: pin.version,
            source: `https://nodejs.org/dist/v${pin.version}/${nodeName}.tar.gz`,
            sha256: nodeSha,
          },
          pty: ptyPackages.map((name) => ({
            name,
            version: ptyVersion,
            integrity: lockIntegrity(lock, name, ptyVersion),
          })),
        },
        null,
        2,
      )}\n`,
    );

    rmSync(OUT_DIR, { recursive: true, force: true });
    cpSync(out, OUT_DIR, { recursive: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(
    `prepare-kodel: ${OUT_DIR} holds kodel ${cliPackage.version} on Node ${pin.version} (${triple})`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`prepare-kodel: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
