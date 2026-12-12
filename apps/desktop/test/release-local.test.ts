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
