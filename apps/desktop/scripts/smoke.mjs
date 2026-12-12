// Smoke check of a built bundle (`tauri build`): starts the app the bundle holds with `--smoke`, which exits 0
// once the main window has loaded its page, and checks that the release binary carries no test-only code (the
// embedded WebDriver server of the e2e builds). Then it runs the kodel the bundle carries: `--version` (the
// version of packages/cli) and `pty-check --spawn` (Node loads node-pty and a terminal starts), and checks that
// Node's license ships with it. An AppImage's kodel is run as its `kodel` command runs it, `<image> --kodel`.
// On Linux run it under a display (`xvfb-run`).
//
//   node scripts/smoke.mjs            every bundle built for this platform
//
// KODEL_BUNDLE_DIR names another bundle folder (a build with its own CARGO_TARGET_DIR or --target).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(fileURLToPath(import.meta.url), "..", "..");
const KODEL_VERSION = JSON.parse(
  readFileSync(join(here, "..", "..", "packages", "cli", "package.json"), "utf8"),
).version;
const bundleDir =
  process.env.KODEL_BUNDLE_DIR || join(here, "src-tauri", "target", "release", "bundle");
const BINARY = "kodel-desktop";
const TIMEOUT_MS = 90_000;
/**
 * Strings only the e2e plugin puts into a binary; a release bundle must have none of them. The name of the
 * variable it reads is a string literal, so it stays in a stripped, optimized binary too.
 */
const TEST_ONLY_MARKERS = [
  "TAURI_WEBDRIVER_PORT",
  "tauri_plugin_wdio_webdriver",
  "tauri-plugin-wdio-webdriver",
];

const fail = (message) => {
  console.error(`smoke: ${message}`);
  process.exit(1);
};

if (!existsSync(bundleDir)) fail(`no bundle in ${bundleDir}: run \`bun run build\` first`);

const only = (dir, suffix) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => join(dir, name));
};

/** Runs the kodel a bundle carries, as its launcher (or an AppImage's `--kodel`) runs it. */
function checkKodel(bundle) {
  if (bundle.kodelDir) {
    for (const file of ["bin/node", "bin/kodel", "lib/kodel.js", "LICENSE.node", "manifest.json"]) {
      if (!existsSync(join(bundle.kodelDir, file)))
        fail(`${bundle.name}: kodel/${file} is missing`);
    }
  }
  const [program, ...pre] = bundle.kodel;
  const kodel = (args) => {
    const run = spawnSync(program, [...pre, ...args], {
      env: { ...process.env, ...bundle.env },
      encoding: "utf8",
      timeout: TIMEOUT_MS,
    });
    return {
      status: run.status,
      output: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim(),
      error: run.error,
    };
  };
  const version = kodel(["--version"]);
  if (version.error || version.status !== 0 || version.output !== KODEL_VERSION) {
    fail(
      `${bundle.name}: the bundled kodel --version answered ${version.status}: ${version.error?.message ?? version.output} (expected ${KODEL_VERSION})`,
    );
  }
  const pty = kodel(["pty-check", "--spawn"]);
  if (pty.status !== 0 || !pty.output.includes('"ok":true')) {
    fail(`${bundle.name}: the bundled kodel cannot start a terminal: ${pty.output}`);
  }
  console.log(`smoke: ${bundle.name}: kodel ${version.output}, terminal ${pty.output}`);
}

/** Each bundle as the binary to start, with a cleanup for what was unpacked to reach it. */
function bundles() {
  const found = [];
  if (process.platform === "darwin") {
    for (const app of only(join(bundleDir, "macos"), ".app")) {
      const kodel = join(app, "Contents", "Resources", "kodel");
      found.push({
        name: app,
        binary: join(app, "Contents", "MacOS", BINARY),
        env: {},
        kodel: [join(kodel, "bin", "kodel")],
        kodelDir: kodel,
      });
    }
  } else if (process.platform === "linux") {
    for (const deb of only(join(bundleDir, "deb"), ".deb")) {
      const dir = mkdtempSync(join(tmpdir(), "kodel-desktop-deb-"));
      const unpacked = spawnSync("dpkg-deb", ["-x", deb, dir], { stdio: "inherit" });
      if (unpacked.status !== 0) fail(`could not unpack ${deb}`);
      const kodel = join(dir, "usr", "lib", "Kodel", "kodel");
      found.push({
        name: deb,
        binary: join(dir, "usr", "bin", BINARY),
        env: {},
        kodel: [join(kodel, "bin", "kodel")],
        kodelDir: kodel,
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      });
    }
    for (const image of only(join(bundleDir, "appimage"), ".AppImage")) {
      // No FUSE in containers and on most CI runners: the AppImage runtime unpacks itself instead.
      found.push({
        name: image,
        binary: image,
        env: { APPIMAGE_EXTRACT_AND_RUN: "1" },
        kodel: [image, "--kodel"],
      });
    }
  } else {
    fail(`no smoke check for ${process.platform} yet`);
  }
  if (found.length === 0) fail(`no bundle for ${process.platform} in ${bundleDir}`);
  return found;
}

for (const bundle of bundles()) {
  try {
    if (!existsSync(bundle.binary)) fail(`${bundle.name}: ${bundle.binary} is missing`);
    // An AppImage is compressed: its markers are checked in the binary of the deb built beside it.
    if (!bundle.binary.endsWith(".AppImage")) {
      const bytes = readFileSync(bundle.binary).toString("latin1");
      const marker = TEST_ONLY_MARKERS.find((m) => bytes.includes(m));
      if (marker) fail(`${bundle.name}: the release binary carries test-only code (${marker})`);
    }
    const run = spawnSync(bundle.binary, ["--smoke"], {
      env: { ...process.env, ...bundle.env },
      encoding: "utf8",
      timeout: TIMEOUT_MS,
    });
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
    if (run.error) fail(`${bundle.name}: ${run.error.message}\n${output}`);
    if (run.status !== 0)
      fail(`${bundle.name}: exited with ${run.status ?? run.signal}\n${output}`);
    if (!/smoke: main window loaded/.test(output))
      fail(`${bundle.name}: no load reported\n${output}`);
    // The app itself runs the kodel it carries, unless KODEL_DESKTOP_KODEL names another.
    const chosen = /smoke: kodel (.*)/.exec(output)?.[1] ?? "";
    if (!process.env.KODEL_DESKTOP_KODEL && !/\/kodel\/bin\/kodel$/.test(chosen))
      fail(`${bundle.name}: the app runs ${chosen || "no kodel"}, not the one it carries`);
    checkKodel(bundle);
    console.log(`smoke: ${bundle.name} ok`);
  } finally {
    bundle.cleanup?.();
  }
}
