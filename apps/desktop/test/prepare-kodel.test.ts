import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  lockIntegrity,
  PTY_MODULE,
  platformOf,
  readNodePin,
  sha256Hex,
  sriOf,
} from "../scripts/prepare-kodel.ts";

const here = join(import.meta.dir, "..");

test("every target the app is built for maps to a Node and npm platform", () => {
  expect(platformOf("aarch64-apple-darwin")).toEqual({ os: "darwin", arch: "arm64" });
  expect(platformOf("x86_64-unknown-linux-gnu")).toEqual({ os: "linux", arch: "x64" });
  expect(() => platformOf("x86_64-pc-windows-msvc")).toThrow(/carries no kodel/);
  expect(() => platformOf("x86_64-unknown-linux-musl")).toThrow(/carries no kodel/);
});

test("kodel-bundle.json pins Node 22.19 or later with a sha256 for each platform", () => {
  const pin = readNodePin(readFileSync(join(here, "kodel-bundle.json"), "utf8"));
  const [major = 0, minor = 0] = pin.version.split(".").map(Number);
  expect(major > 22 || (major === 22 && minor >= 19)).toBe(true);
  for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
    expect(pin.sha256[platform]).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(() => readNodePin("{}")).toThrow(/required/);
});

test("the node-pty packages are taken with the integrity bun.lock records", () => {
  const lock = readFileSync(join(here, "..", "..", "bun.lock"), "utf8");
  const cli = JSON.parse(readFileSync(join(here, "..", "..", "packages/cli/package.json"), "utf8"));
  const version = cli.optionalDependencies[PTY_MODULE];
  for (const name of [PTY_MODULE, `${PTY_MODULE}-darwin-arm64`, `${PTY_MODULE}-linux-x64`]) {
    expect(lockIntegrity(lock, name, version)).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
  }
  // A name that is a prefix of another is not mistaken for it.
  expect(lockIntegrity(lock, PTY_MODULE, version)).not.toBe(
    lockIntegrity(lock, `${PTY_MODULE}-darwin-arm64`, version),
  );
  expect(() => lockIntegrity(lock, PTY_MODULE, "0.0.0")).toThrow(/no integrity/);
});

test("the checks of a download", () => {
  const bytes = new TextEncoder().encode("abc");
  expect(sha256Hex(bytes)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(sriOf(bytes)).toBe(
    "sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==",
  );
});
