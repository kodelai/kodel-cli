import { expect, test } from "bun:test";
import {
  macArches,
  parseArgs,
  platformsOf,
  releaseNotes,
  sha256sums,
  updaterKeyProblem,
} from "../scripts/release-local.ts";

test("a release from this machine is an alpha by default and takes its version only for beta and stable", () => {
  expect(parseArgs([])).toEqual({ channel: "alpha", dryRun: false, linux: true });
  expect(
    parseArgs(["--channel", "beta", "--version", "0.1.0-beta.3", "--dry-run", "--no-linux"]),
  ).toEqual({
    channel: "beta",
    version: "0.1.0-beta.3",
    dryRun: true,
    linux: false,
  });
  expect(() => parseArgs(["--channel", "alpha", "--version", "0.1.0-alpha.3"])).toThrow(
    /next free/,
  );
  expect(() => parseArgs(["--channel", "stable"])).toThrow(/needs --version/);
  expect(() => parseArgs(["--channel", "nightly"])).toThrow(/no channel/);
  expect(() => parseArgs(["--ref"])).toThrow(/needs a value/);
  expect(() => parseArgs(["--publish"])).toThrow(/unknown argument/);
});

test("an alpha is built for Apple silicon only, a release for both Macs, as release.yml builds them", () => {
  expect(macArches("alpha").map((m) => m.arch)).toEqual(["aarch64"]);
  expect(macArches("stable").map((m) => m.triple)).toEqual([
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
  ]);
  expect(platformsOf("alpha", true)).toEqual([
    "darwin-aarch64-app",
    "linux-x86_64-appimage",
    "linux-x86_64-deb",
  ]);
  expect(platformsOf("beta", false)).toEqual(["darwin-aarch64-app", "darwin-x86_64-app"]);
});

test("the notes say what is in the release and what it lacks", () => {
  const alpha = releaseNotes({
    version: "0.1.0-alpha.15",
    channel: "alpha",
    sha: "abc123",
    signed: false,
    updates: true,
    linux: true,
  });
  expect(alpha).toContain("An alpha build of abc123");
  expect(alpha).toContain("Kodel_0.1.0-alpha.15_aarch64.dmg");
  expect(alpha).toContain("Kodel_0.1.0-alpha.15_amd64.AppImage");
  expect(alpha).toContain("not signed yet");
  expect(alpha).not.toContain("does not update itself");
  const beta = releaseNotes({
    version: "0.1.0-beta.3",
    channel: "beta",
    sha: "abc123",
    signed: true,
    updates: false,
    linux: false,
  });
  expect(beta).toContain("Kodel_0.1.0-beta.3_x64.dmg");
  expect(beta).not.toContain("Linux");
  expect(beta).not.toContain("not signed");
  expect(beta).toContain("does not update itself");
});

test("SHA256SUMS is written as sha256sum writes it", () => {
  expect(sha256sums([{ name: "a.dmg", bytes: new TextEncoder().encode("") }])).toBe(
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  ./a.dmg\n",
  );
});

test("an updater key cut short or not a key is refused before the build, without showing it", () => {
  const line = Buffer.alloc(158, 7).toString("base64");
  const key = Buffer.from(`untrusted comment: rsign encrypted secret key\n${line}\n`).toString(
    "base64",
  );
  expect(updaterKeyProblem(key, false)).toBeUndefined();
  expect(updaterKeyProblem("/home/me/.tauri/kodel.key", true)).toBeUndefined();
  expect(updaterKeyProblem(key.slice(0, 128), false)).toMatch(/cut to 128 characters/);
  expect(updaterKeyProblem("hunter2", false)).toMatch(/7 characters/);
  expect(updaterKeyProblem("hunter2", false)).not.toContain("hunter2");
});

test("review_release_yml_binds_the_channel_to_its_branch_and_checks_the_microphone_as_release_local_does", async () => {
  const yml = await Bun.file(
    new URL("../../../.github/workflows/release.yml", import.meta.url),
  ).text();
  expect(yml).toContain('if [ "$INPUT_CHANNEL" = alpha ]; then branch=alpha; else branch=main; fi');
  expect(yml).toContain('if [ "$GITHUB_REF" != "refs/heads/$branch" ]; then');
  expect(yml).toContain('git merge-base --is-ancestor "$GITHUB_SHA" "origin/$branch"');
  // the branch is checked before the plan says what is released
  expect(yml.indexOf("The channel's branch")).toBeLessThan(
    yml.indexOf("The version, the channel and the platforms"),
  );
  expect(yml).toContain("grep -q com.apple.security.device.audio-input");
  // release-local.ts holds the same
  const local = await Bun.file(new URL("../scripts/release-local.ts", import.meta.url)).text();
  expect(local).toContain('const branch = options.channel === "alpha" ? "alpha" : "main";');
  expect(local).toContain("com.apple.security.device.audio-input");
});
