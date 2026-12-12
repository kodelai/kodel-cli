import { expect, test } from "bun:test";
import {
  alphaVersion,
  buildManifest,
  checkChannel,
  MANIFEST_BASE,
  manifestChannels,
  nextAlpha,
  npmTag,
  releaseConfig,
  updaterAssets,
} from "../scripts/release.ts";

test("an alpha build goes to alpha, another prerelease to beta, a stable version to stable", () => {
  expect(checkChannel("0.2.0-alpha.41", "alpha")).toBeUndefined();
  expect(checkChannel("0.1.0-beta.2", "beta")).toBeUndefined();
  expect(checkChannel("0.1.0", "stable")).toBeUndefined();
  expect(checkChannel("0.1.0-beta.2", "stable")).toMatch(/prerelease/);
  expect(checkChannel("0.1.0", "beta")).toMatch(/stable/);
  expect(checkChannel("0.2.0-alpha.41", "beta")).toMatch(/alpha channel/);
  expect(checkChannel("0.1.0-beta.2", "alpha")).toMatch(/alpha\.<n>/);
  expect(checkChannel("0.1.0", "alpha")).toMatch(/alpha\.<n>/);
  for (const bad of ["0.1", "v0.1.0", "0.1.0-", "0.1.0-a..b", "0.1.0 ", "0.1.0;rm"]) {
    expect(checkChannel(bad, "beta")).toMatch(/not a semantic version/);
  }
});

test("a stable release also moves the beta channel on; the alpha channel takes alpha builds only", () => {
  expect(manifestChannels("alpha")).toEqual(["alpha"]);
  expect(manifestChannels("beta")).toEqual(["beta"]);
  expect(manifestChannels("stable")).toEqual(["stable", "beta"]);
  expect(npmTag("stable")).toBe("latest");
  expect(npmTag("beta")).toBe("beta");
  expect(npmTag("alpha")).toBe("alpha");
});

test("an alpha build is the branch's version with the build's number", () => {
  expect(alphaVersion("0.2.0", 41)).toBe("0.2.0-alpha.41");
  expect(alphaVersion("0.1.0-beta.3", 7)).toBe("0.1.0-alpha.7");
  expect(() => alphaVersion("0.2", 1)).toThrow(/semantic/);
  expect(() => alphaVersion("0.2.0", 0)).toThrow(/build number/);
  expect(() => alphaVersion("0.2.0", Number.NaN)).toThrow(/build number/);
});

test("a release build adds the dmg, and the updater only with its key", () => {
  expect(releaseConfig("beta", undefined)).toEqual({
    bundle: { targets: ["app", "dmg", "deb", "appimage"] },
  });
  const config = releaseConfig("beta", "PUBKEY") as {
    bundle: { createUpdaterArtifacts: boolean };
    plugins: { updater: { pubkey: string; endpoints: string[] } };
  };
  expect(config.bundle.createUpdaterArtifacts).toBe(true);
  expect(config.plugins.updater).toEqual({
    pubkey: "PUBKEY",
    endpoints: [`${MANIFEST_BASE}/beta/latest.json`],
  });
  expect(MANIFEST_BASE.startsWith("https://")).toBe(true);
});

const v = "0.1.0-beta.2";
const all = Object.values(updaterAssets(v)).flatMap((name) => [name, `${name}.sig`]);
const read = (name: string) => `sig of ${name}\n`;
const now = new Date("2026-12-07T10:00:00.123Z");

test("latest.json names each platform's asset in the release, with its signature", () => {
  const manifest = buildManifest({
    version: v,
    repo: "kodelai/kodel",
    files: all,
    read,
    notes: "n",
    now,
  });
  expect(manifest.version).toBe(v);
  expect(manifest.pub_date).toBe("2026-12-07T10:00:00Z");
  expect(Object.keys(manifest.platforms).sort()).toEqual([
    "darwin-aarch64-app",
    "darwin-x86_64-app",
    "linux-x86_64-appimage",
    "linux-x86_64-deb",
  ]);
  expect(manifest.platforms["darwin-aarch64-app"]).toEqual({
    url: `https://github.com/kodelai/kodel/releases/download/v${v}/Kodel_${v}_aarch64.app.tar.gz`,
    signature: `sig of Kodel_${v}_aarch64.app.tar.gz.sig`,
  });
});

test("an installable asset without its signature fails the release; a deb's is not needed", () => {
  const noSig = all.filter((f) => f !== `Kodel_${v}_amd64.AppImage.sig`);
  expect(() =>
    buildManifest({ version: v, repo: "r/r", files: noSig, read, notes: "", now }),
  ).toThrow(`the release lacks Kodel_${v}_amd64.AppImage.sig`);
  const noApp = all.filter((f) => f !== `Kodel_${v}_x64.app.tar.gz`);
  expect(() =>
    buildManifest({ version: v, repo: "r/r", files: noApp, read, notes: "", now }),
  ).toThrow(`Kodel_${v}_x64.app.tar.gz`);
  const noDebSig = all.filter((f) => f !== `Kodel_${v}_amd64.deb.sig`);
  const manifest = buildManifest({
    version: v,
    repo: "r/r",
    files: noDebSig,
    read,
    notes: "",
    now,
  });
  expect(manifest.platforms["linux-x86_64-deb"]?.signature).toBe("unsigned");
});

test("a build of some platforms lists only those, and still needs each of them whole", () => {
  const platforms = ["darwin-aarch64-app", "linux-x86_64-appimage", "linux-x86_64-deb"];
  const some = all.filter((f) => !f.includes("_x64.app"));
  const manifest = buildManifest({
    version: v,
    repo: "r/r",
    files: some,
    read,
    notes: "",
    now,
    platforms,
  });
  expect(Object.keys(manifest.platforms).sort()).toEqual(platforms);
  const noSig = some.filter((f) => f !== `Kodel_${v}_aarch64.app.tar.gz.sig`);
  expect(() =>
    buildManifest({ version: v, repo: "r/r", files: noSig, read, notes: "", now, platforms }),
  ).toThrow(`Kodel_${v}_aarch64.app.tar.gz.sig`);
  expect(() =>
    buildManifest({
      version: v,
      repo: "r/r",
      files: some,
      read,
      notes: "",
      now,
      platforms: ["windows-x86_64"],
    }),
  ).toThrow(/no platform windows-x86_64/);
});

test("the next alpha is one past every taken tag or version of its base, whoever built it", () => {
  expect(nextAlpha("0.1.0", [])).toBe("0.1.0-alpha.1");
  expect(
    nextAlpha("0.1.0", [
      "refs/tags/v0.1.0-alpha.11",
      "v0.1.0-alpha.14",
      "0.1.0-alpha.12",
      "0.2.0-alpha.40",
      "0.1.0-beta.2",
      "refs/tags/updates-alpha",
      "0.1.0-alpha.9x",
      "",
    ]),
  ).toBe("0.1.0-alpha.15");
  expect(nextAlpha("0.1.0-beta.3", ["0.1.0-alpha.2"])).toBe("0.1.0-alpha.3");
});
