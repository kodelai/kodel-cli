// Fails when an installed dependency has a license that is not on the allowlist (all compatible with
// Apache-2.0), or no license at all. Run it after `bun install`; it reads the package store of Bun.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const store = join(root, "node_modules/.bun");
// `--dir <path>`: check a project installed apart from the workspace (its own lockfile, a hoisted
// node_modules), such as the end-to-end tests of the desktop app, instead of the workspace.
const dirAt = process.argv.indexOf("--dir");
const apart = dirAt > 0 ? join(process.cwd(), process.argv[dirAt + 1] ?? "") : undefined;

const ALLOWED = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
]);

// A package that must be let through without an allowed license, with the reason. Empty on purpose.
const EXCEPTIONS = new Map([]);

// Test tooling installed apart (`--dir`) is never shipped or distributed, so these permissive licenses,
// compatible with Apache-2.0 but not on the list above, are let through there and only there.
const TOOLING_ALLOWED = new Set(["Zlib", "Python-2.0", "CC-BY-3.0", "CC-BY-4.0"]);
const TOOLING_EXCEPTIONS = new Map([
  ["css-value", "no license field in 0.0.1; its Readme carries the MIT License"],
]);

const fail = (msg) => {
  console.error(`license check failed: ${msg}`);
  process.exit(1);
};

const packageDirs = [];
if (apart !== undefined) {
  if (!existsSync(join(apart, "node_modules")))
    fail(`${apart}/node_modules not found: run \`bun install\` there first`);
  const walk = (modules) => {
    for (const name of readdirSync(modules)) {
      if (name.startsWith(".")) continue;
      const scoped = name.startsWith("@")
        ? readdirSync(join(modules, name)).map((child) => join(modules, name, child))
        : [join(modules, name)];
      for (const dir of scoped) {
        packageDirs.push(dir);
        if (existsSync(join(dir, "node_modules"))) walk(join(dir, "node_modules"));
      }
    }
  };
  walk(join(apart, "node_modules"));
} else if (!existsSync(store)) fail("node_modules/.bun not found: run `bun install` first");

for (const entry of apart === undefined ? readdirSync(store) : []) {
  if (entry === "node_modules") continue;
  const modules = join(store, entry, "node_modules");
  if (!existsSync(modules)) continue;
  for (const name of readdirSync(modules)) {
    if (name.startsWith("@")) {
      for (const child of readdirSync(join(modules, name)))
        packageDirs.push(join(modules, name, child));
    } else {
      packageDirs.push(join(modules, name));
    }
  }
}

// `(MIT OR Apache-2.0)` needs one allowed id; `MIT AND ISC` needs all. Anything unclear is refused.
const accepted = (expression) =>
  expression.split(/\s+AND\s+/).every((part) =>
    part
      .replace(/[()]/g, "")
      .split(/\s+OR\s+/)
      .some(
        (id) => ALLOWED.has(id.trim()) || (apart !== undefined && TOOLING_ALLOWED.has(id.trim())),
      ),
  );

const declared = (pkg) => {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license && typeof pkg.license.type === "string") return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? "").join(" AND ");
  return "";
};

const seen = new Set();
const counts = new Map();
const problems = [];
for (const dir of packageDirs) {
  const file = join(dir, "package.json");
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  const id = `${pkg.name}@${pkg.version}`;
  if (seen.has(id)) continue;
  seen.add(id);
  const license = declared(pkg);
  counts.set(license || "(none)", (counts.get(license || "(none)") ?? 0) + 1);
  if (license && accepted(license)) continue;
  if (EXCEPTIONS.has(pkg.name)) continue;
  if (apart !== undefined && TOOLING_EXCEPTIONS.has(pkg.name)) continue;
  problems.push(`${id}: ${license || "no license field"}`);
}

if (seen.size === 0)
  fail("no installed packages found: the layout of node_modules may have changed");
if (problems.length > 0) fail(`not allowed:\n  ${problems.join("\n  ")}`);
if (apart !== undefined) {
  console.log(`licenses ok: ${seen.size} packages in ${apart}`);
  process.exit(0);
}

// The PTY module ships one binary package per platform and an install brings only the one of its machine, so
// the walk above never sees the others. Each entry of the lockfile must be in this table (name, version and
// the licence its registry record declares, read when the version was pinned); a new or changed entry fails
// until somebody has looked at its licence.
const PTY_VERSION = "1.1.0";
const PTY_PACKAGES = new Map(
  [
    "@lydell/node-pty",
    "@lydell/node-pty-darwin-arm64",
    "@lydell/node-pty-darwin-x64",
    "@lydell/node-pty-linux-arm64",
    "@lydell/node-pty-linux-x64",
    "@lydell/node-pty-win32-arm64",
    "@lydell/node-pty-win32-x64",
  ].map((name) => [name, { version: PTY_VERSION, license: "MIT" }]),
);

const lock = readFileSync(join(root, "bun.lock"), "utf8");
const locked = new Map(
  [...lock.matchAll(/^\s*"(@lydell\/node-pty[^"]*)": \["\1@([^"]+)"/gm)].map((m) => [m[1], m[2]]),
);
const ptyProblems = [];
for (const [name, version] of locked) {
  const pinned = PTY_PACKAGES.get(name);
  if (pinned === undefined)
    ptyProblems.push(`${name}@${version}: not in the table of checked packages`);
  else if (pinned.version !== version)
    ptyProblems.push(`${name}@${version}: the table has ${pinned.version}`);
}
for (const [name, pinned] of PTY_PACKAGES) {
  if (!locked.has(name)) ptyProblems.push(`${name}: in the table but not in bun.lock`);
  if (!accepted(pinned.license)) ptyProblems.push(`${name}: ${pinned.license} is not allowed`);
}
// Where a package of the table is installed, what it declares must be what the table says.
for (const dir of packageDirs) {
  const file = join(dir, "package.json");
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  const pinned = PTY_PACKAGES.get(pkg.name);
  if (pinned !== undefined && declared(pkg) !== pinned.license)
    ptyProblems.push(`${pkg.name}@${pkg.version}: declares ${declared(pkg) || "no license"}`);
}
if (ptyProblems.length > 0) fail(`the packages of the PTY module:\n  ${ptyProblems.join("\n  ")}`);

const summary = [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name}: ${n}`);
console.log(
  `license check passed for ${seen.size} packages (${summary.join(", ")}) and ${locked.size} PTY packages of the lockfile`,
);
