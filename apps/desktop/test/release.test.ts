import { expect, test } from "bun:test";
import {
  buildManifest,
  checkChannel,
  MANIFEST_BASE,
  manifestChannels,
  releaseConfig,
  updaterAssets,
} from "../scripts/release.ts";

test("a prerelease goes to beta only, a stable version to latest only", () => {
  expect(checkChannel("0.1.0-beta.2", "beta")).toBeUndefined();
  expect(checkChannel("0.1.0", "latest")).toBeUndefined();
  expect(checkChannel("0.1.0-beta.2", "latest")).toMatch(/prerelease/);
  expect(checkChannel("0.1.0", "beta")).toMatch(/stable/);
  for (const bad of ["0.1", "v0.1.0", "0.1.0-", "0.1.0-a..b", "0.1.0 ", "0.1.0;rm"]) {
    expect(checkChannel(bad, "beta")).toMatch(/not a semantic version/);
  }
});

test("a stable release also moves the beta channel on", () => {
  expect(manifestChannels("beta")).toEqual(["beta"]);
  expect(manifestChannels("latest")).toEqual(["latest", "beta"]);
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
