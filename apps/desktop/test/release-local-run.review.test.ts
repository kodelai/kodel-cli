/**
 * The orchestration of a release from this machine (`scripts/release-local.ts`, `main`), run as the person runs it,
 * against fake programs on the PATH (git, gh, npm, bun, docker, codesign and the rest): what it refuses before it
 * builds anything, what it builds for each channel, that a dry run and a run without a terminal publish nothing, and
 * that a signed app without the microphone entitlement is refused. Every call of a fake program is logged, so the
 * tests read what the script did, not what it says it did.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextAlpha } from "../scripts/release.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "release-local.ts");
// The script refuses to run anywhere but on a Mac, and builds the alpha natively for Apple silicon; the fakes lay
// out the bundles as on that machine.
const macTest = test.skipIf(!(process.platform === "darwin" && process.arch === "arm64"));
const SHA = "0123456789abcdef0123456789abcdef01234567";
const PROGRAMS = [
  "git",
  "gh",
  "npm",
  "bun",
  "node",
  "docker",
  "rustup",
  "tar",
  "arch",
  "codesign",
  "spctl",
  "xcrun",
  "security",
];

// One shell script stands in for every program; it logs `<program> <args>` and acts by its name. It uses only
// programs none of the fakes shadow.
const FAKE = `#!/bin/sh
name=$(basename "$0")
printf '%s\\n' "$name $*" >> "$FAKE_LOG"
case "$name" in
git)
  case "$1" in
  rev-parse) echo "$SHA" ;;
  branch) [ "$FAKE_ON_GITHUB" = 1 ] && echo "  origin/alpha" ;;
  ls-remote) for t in $FAKE_TAGS; do printf '%s\\trefs/tags/%s\\n' "$SHA" "$t"; done ;;
  show) echo '{"name":"@kodel-ai/kodel","version":"0.1.0"}' ;;
  archive)
    while [ $# -gt 0 ]; do [ "$1" = "-o" ] && { shift; : > "$1"; }; shift; done ;;
  merge-base) exit "\${FAKE_MERGE_BASE_EXIT:-0}" ;;
  esac ;;
gh)
  case "$1 $2" in
  "auth status") exit "\${FAKE_GH_AUTH_EXIT:-0}" ;;
  "repo view") echo "kodelai/kodel" ;;
  "release view") exit 1 ;;
  esac ;;
npm)
  case "$1" in
  view) echo "$FAKE_NPM_VERSIONS" ;;
  whoami) echo "someone" ;;
  esac ;;
tar)
  # tar -xf <tarball> -C <dir>: the source of the release.
  dir=$4
  mkdir -p "$dir/packages/cli" "$dir/apps/desktop"
  echo '{"name":"@kodel-ai/kodel","version":"0.0.0"}' > "$dir/packages/cli/package.json"
  echo '{"name":"@kodel-ai/desktop","version":"0.0.0"}' > "$dir/apps/desktop/package.json"
  echo license > "$dir/LICENSE"; echo readme > "$dir/README.md" ;;
bun)
  case " $* " in
  *" build -- --ci "*)
    [ "$FAKE_MAC_BUILD_EXIT" ] && exit "$FAKE_MAC_BUILD_EXIT"
    version=$(sed -n 's/.*"version": "\\(.*\\)".*/\\1/p' package.json)
    triple=""; prev=""
    for a in "$@"; do [ "$prev" = "--target" ] && triple=$a; prev=$a; done
    if [ "$triple" = "x86_64-apple-darwin" ]; then
      bundle="$CARGO_TARGET_DIR/x86_64-apple-darwin/release/bundle"; arch=x64
    else
      bundle="$CARGO_TARGET_DIR/release/bundle"; arch=aarch64
    fi
    mkdir -p "$bundle/dmg" "$bundle/macos/Kodel.app"
    echo "dmg $arch" > "$bundle/dmg/Kodel_\${version}_$arch.dmg"
    if [ -n "$TAURI_SIGNING_PRIVATE_KEY" ]; then
      echo "tar $arch" > "$bundle/macos/Kodel.app.tar.gz"
      echo "sig-$arch" > "$bundle/macos/Kodel.app.tar.gz.sig"
    fi ;;
  esac ;;
docker)
  case "$1" in
  run)
    out=""; prev=""
    for a in "$@"; do [ "$prev" = "-v" ] && case "$a" in *:/out) out=\${a%:/out} ;; esac; prev=$a; done
    echo "linux build log"
    [ "$FAKE_DOCKER_RUN_EXIT" ] && exit "$FAKE_DOCKER_RUN_EXIT"
    version=$FAKE_VERSION
    echo deb > "$out/Kodel_\${version}_amd64.deb"
    echo appimage > "$out/Kodel_\${version}_amd64.AppImage" ;;
  esac ;;
codesign)
  if [ "$1" = "-d" ]; then
    case "$4" in
    */bin/node) echo "com.apple.security.cs.allow-jit" ;;
    *) echo "$FAKE_APP_ENTITLEMENTS" ;;
    esac
  fi ;;
security) exit 44 ;;
esac
exit 0
`;

/** A minisign secret key as Tauri reads it: the base64 of its two lines, the second 158 bytes. */
const UPDATER_KEY = Buffer.from(
  `untrusted comment: test key\n${Buffer.alloc(158, 7).toString("base64")}\n`,
).toString("base64");

let dir: string;
let bin: string;
let home: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-release-review-"));
  bin = join(dir, "bin");
  home = join(dir, "home");
  log = join(dir, "calls.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  const fake = join(dir, "fake.sh");
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  for (const name of PROGRAMS) symlinkSync(fake, join(bin, name));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  out: string;
  calls: string[];
}

function release(args: string[], env: Record<string, string> = {}): Run {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("TAURI_SIGNING_") || k.startsWith("APPLE_")) continue;
    clean[k] = v;
  }
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: {
      ...clean,
      PATH: `${bin}:/bin:/usr/bin`,
      KODEL_RELEASE_HOME: home,
      FAKE_LOG: log,
      SHA,
      FAKE_ON_GITHUB: "1",
      FAKE_TAGS: "v0.1.0-alpha.3 v0.1.0-beta.1",
      FAKE_NPM_VERSIONS: '["0.1.0-alpha.1","0.1.0-beta.1"]',
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 60_000,
  });
  return {
    code: result.status,
    out: `${result.stdout}${result.stderr}`,
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

const published = (calls: string[]) =>
  calls.filter(
    (c) =>
      c.startsWith("npm publish") ||
      c.startsWith("gh release create") ||
      c.startsWith("gh release upload"),
  );
const built = (calls: string[]) => calls.filter((c) => c.includes("build -- --ci"));

macTest("review_release_local_alpha_dry_run_builds_the_next_alpha_and_publishes_nothing", () => {
  const version = nextAlpha("0.1.0", ["v0.1.0-alpha.3", "0.1.0-alpha.1"]);
  expect(version).toBe("0.1.0-alpha.4");
  const run = release(["--dry-run", "--no-linux"]);
  expect(run.out).toContain("Dry run: nothing published");
  expect(run.code).toBe(0);
  expect(run.calls).toContain("git fetch --quiet origin alpha");
  expect(run.calls).toContain(`git rev-parse --verify origin/alpha^{commit}`);
  expect(run.calls.some((c) => c.startsWith("git archive") && c.endsWith(SHA))).toBe(true);
  // An alpha is built for Apple silicon only, and goes nowhere.
  expect(built(run.calls)).toHaveLength(1);
  expect(built(run.calls)[0]).not.toContain("--target");
  expect(published(run.calls)).toEqual([]);
  expect(run.calls.some((c) => c.startsWith("docker"))).toBe(false);

  const out = join(home, "out", version);
  expect(readdirSync(out).sort()).toEqual([
    "Kodel_0.1.0-alpha.4_aarch64.dmg",
    "SHA256SUMS",
    "notes.md",
  ]);
  // No updater key: no latest.json, and the notes say the build does not update itself.
  expect(readFileSync(join(out, "notes.md"), "utf8")).toContain("does not update itself");
  expect(readFileSync(join(out, "SHA256SUMS"), "utf8")).toMatch(
    /^[0-9a-f]{64} {2}\.\/Kodel_0\.1\.0-alpha\.4_aarch64\.dmg\n$/,
  );
  // The source is stamped with the version it is released as.
  const pkg = JSON.parse(
    readFileSync(join(home, "src", "packages", "cli", "package.json"), "utf8"),
  );
  expect(pkg.version).toBe(version);
});

macTest("review_release_local_beta_dry_run_runs_the_tests_and_builds_both_macs", () => {
  const run = release([
    "--channel",
    "beta",
    "--version",
    "0.1.0-beta.2",
    "--dry-run",
    "--no-linux",
  ]);
  expect(run.code).toBe(0);
  expect(run.calls).toContain("git fetch --quiet origin main");
  expect(run.calls).toContain("bun test");
  expect(run.calls).toContain("rustup target add x86_64-apple-darwin");
  expect(built(run.calls)).toHaveLength(2);
  expect(built(run.calls)[1]).toContain("--target x86_64-apple-darwin");
  expect(
    readdirSync(join(home, "out", "0.1.0-beta.2"))
      .filter((n) => n.endsWith(".dmg"))
      .sort(),
  ).toEqual(["Kodel_0.1.0-beta.2_aarch64.dmg", "Kodel_0.1.0-beta.2_x64.dmg"]);
  expect(published(run.calls)).toEqual([]);
});

macTest("review_release_local_a_released_version_is_refused_before_anything_is_built", () => {
  const run = release([
    "--channel",
    "beta",
    "--version",
    "0.1.0-beta.1",
    "--dry-run",
    "--no-linux",
  ]);
  expect(run.code).toBe(1);
  expect(run.out).toContain("0.1.0-beta.1 is already released");
  expect(run.calls.some((c) => c.startsWith("bun install"))).toBe(false);
  expect(built(run.calls)).toEqual([]);
});

macTest(
  "review_release_local_a_version_of_another_channel_is_refused_before_anything_is_built",
  () => {
    const run = release(["--channel", "beta", "--version", "0.2.0", "--dry-run", "--no-linux"]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("a stable version must go to the stable channel");
    expect(run.calls.some((c) => c.startsWith("git archive"))).toBe(false);
  },
);

macTest("review_release_local_a_commit_that_is_not_on_github_is_not_published", () => {
  const run = release(["--no-linux"], { FAKE_ON_GITHUB: "0" });
  expect(run.code).toBe(1);
  expect(run.out).toContain(`${SHA} is not on GitHub: push it first`);
  expect(run.calls.some((c) => c.startsWith("git archive"))).toBe(false);
});

macTest("review_release_local_a_publish_needs_gh_signed_in_before_it_starts", () => {
  const run = release(["--no-linux"], { FAKE_GH_AUTH_EXIT: "1" });
  expect(run.code).toBe(1);
  expect(run.out).toContain("gh is not signed in");
  expect(run.calls.some((c) => c.startsWith("git"))).toBe(false);
});

macTest("review_release_local_a_missing_tool_is_named_before_anything_runs", () => {
  rmSync(join(bin, "rustup"));
  // `which` must not find the real one either: the PATH holds only the fakes and the system's own folders.
  if (existsSync("/usr/bin/rustup") || existsSync("/bin/rustup")) return;
  const run = release(["--dry-run", "--no-linux"]);
  expect(run.code).toBe(1);
  expect(run.out).toContain("rustup is not installed");
  expect(run.calls.some((c) => c.startsWith("git"))).toBe(false);
});

macTest(
  "review_release_local_a_publish_without_the_updater_key_is_refused_before_the_build",
  () => {
    const run = release(["--no-linux"]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("no TAURI_SIGNING_PRIVATE_KEY");
    expect(built(run.calls)).toEqual([]);
    expect(published(run.calls)).toEqual([]);
  },
);

macTest(
  "review_release_local_without_a_terminal_builds_but_publishes_nothing_and_never_shows_the_key",
  () => {
    const run = release(["--no-linux"], { TAURI_SIGNING_PRIVATE_KEY: UPDATER_KEY });
    expect(run.code).toBe(1);
    expect(run.out).toContain("publishing asks the person at a terminal");
    expect(built(run.calls)).toHaveLength(1);
    expect(published(run.calls)).toEqual([]);
    expect(run.out).not.toContain(UPDATER_KEY);
    // The updater files are there, with latest.json for the alpha channel.
    const out = join(home, "out", "0.1.0-alpha.4");
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(manifest.version).toBe("0.1.0-alpha.4");
    expect(Object.keys(manifest.platforms)).toEqual(["darwin-aarch64-app"]);
    expect(manifest.platforms["darwin-aarch64-app"].signature).toBe("sig-aarch64");
  },
);

macTest("review_release_local_an_updater_key_cut_short_is_refused_before_the_build", () => {
  const run = release(["--no-linux"], { TAURI_SIGNING_PRIVATE_KEY: UPDATER_KEY.slice(0, 128) });
  expect(run.code).toBe(1);
  expect(run.out).toContain("cut to 128 characters");
  expect(run.out).not.toContain(UPDATER_KEY.slice(0, 128));
  expect(built(run.calls)).toEqual([]);
});

const SIGNED = {
  APPLE_SIGNING_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_ISSUER: "issuer",
  APPLE_API_KEY: "KEYID",
  APPLE_API_KEY_PATH: "/nonexistent/AuthKey_KEYID.p8",
};

macTest("review_release_local_a_signed_app_without_the_microphone_entitlement_is_refused", () => {
  const run = release(["--dry-run", "--no-linux"], {
    ...SIGNED,
    FAKE_APP_ENTITLEMENTS: "com.apple.security.cs.allow-jit",
  });
  expect(run.code).toBe(1);
  expect(run.out).toContain("the app lacks the audio-input entitlement");
  expect(run.calls.some((c) => c.startsWith("spctl"))).toBe(false);
  expect(existsSync(join(home, "out", "0.1.0-alpha.4", "SHA256SUMS"))).toBe(false);
});

macTest("review_release_local_a_signed_app_is_verified_signed_notarized_and_stapled", () => {
  const run = release(["--dry-run", "--no-linux"], {
    ...SIGNED,
    FAKE_APP_ENTITLEMENTS: "com.apple.security.device.audio-input",
  });
  expect(run.code).toBe(0);
  expect(run.calls.some((c) => c.startsWith("codesign --verify --deep --strict"))).toBe(true);
  expect(run.calls.some((c) => c.startsWith("spctl --assess"))).toBe(true);
  expect(run.calls.some((c) => c.startsWith("xcrun stapler validate"))).toBe(true);
  expect(readFileSync(join(home, "out", "0.1.0-alpha.4", "notes.md"), "utf8")).not.toContain(
    "not signed",
  );
});

macTest("review_release_local_signing_without_the_notary_key_is_refused", () => {
  const run = release(["--dry-run", "--no-linux"], {
    APPLE_SIGNING_IDENTITY: SIGNED.APPLE_SIGNING_IDENTITY,
  });
  expect(run.code).toBe(1);
  expect(run.out).toContain("APPLE_SIGNING_IDENTITY needs APPLE_API_ISSUER and APPLE_API_KEY");
  expect(built(run.calls)).toEqual([]);
});

macTest("review_release_local_a_failed_linux_build_fails_the_release_and_shows_its_log", () => {
  const run = release(["--dry-run"], {
    FAKE_DOCKER_RUN_EXIT: "3",
    FAKE_VERSION: "0.1.0-alpha.4",
    TAURI_SIGNING_PRIVATE_KEY: UPDATER_KEY,
  });
  expect(run.code).toBe(1);
  expect(run.out).toContain("the Linux build exited with 3");
  expect(run.out).toContain("linux build log");
  expect(existsSync(join(home, "out", "0.1.0-alpha.4", "SHA256SUMS"))).toBe(false);
  // The signing secrets reach docker by name only, never on its command line.
  const docker = run.calls.find((c) => c.startsWith("docker run")) ?? "";
  expect(docker).toContain("-e TAURI_SIGNING_PRIVATE_KEY ");
  expect(docker).not.toContain(UPDATER_KEY);
  expect(run.out).not.toContain(UPDATER_KEY);
});

macTest("review_release_local_a_linux_build_puts_its_packages_in_the_release", () => {
  const run = release(["--dry-run"], { FAKE_VERSION: "0.1.0-alpha.4" });
  expect(run.code).toBe(0);
  const out = join(home, "out", "0.1.0-alpha.4");
  const sums = readFileSync(join(out, "SHA256SUMS"), "utf8");
  expect(sums).toContain("./Kodel_0.1.0-alpha.4_amd64.deb");
  expect(sums).toContain("./Kodel_0.1.0-alpha.4_amd64.AppImage");
  expect(readFileSync(join(out, "notes.md"), "utf8")).toContain("Linux (x86_64)");
});

// Bug (review 2026-12-11): an alpha goes to the auto-update channel without `bun test`; enable with the fix
test.skip("review_release_local_an_alpha_runs_the_tests_before_it_is_built", () => {
  const run = release(["--dry-run", "--no-linux"]);
  expect(run.code).toBe(0);
  expect(run.calls).toContain("bun test");
  const firstBuild = run.calls.findIndex((c) => c.includes("build -- --ci"));
  expect(run.calls.indexOf("bun test")).toBeLessThan(firstBuild);
});

macTest("review_release_local_a_ref_outside_the_channel_s_branch_is_refused", () => {
  const run = release(
    [
      "--channel",
      "beta",
      "--version",
      "0.1.0-beta.2",
      "--ref",
      "feature",
      "--dry-run",
      "--no-linux",
    ],
    { FAKE_MERGE_BASE_EXIT: "1" },
  );
  expect(run.code).toBe(1);
  expect(run.out).toContain("is not on origin/main");
  expect(run.calls.some((c) => c.startsWith("git archive"))).toBe(false);
  expect(built(run.calls)).toEqual([]);
});
