// Builds the CLI bundles and stamps the commit into them, so a run can say which build served it.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "cli");

const git = (args) =>
  execFileSync("git", args, { cwd: cli, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// A build from files that are not committed says so, so two different builds do not share a commit.
const commit = (() => {
  try {
    const head = git(["rev-parse", "--short=12", "HEAD"]).trim();
    return git(["status", "--porcelain", "--untracked-files=no"]).trim() === ""
      ? head
      : `${head}-dirty`;
  } catch {
    return "unknown";
  }
})();

// The web UI's page script and styles (`packages/ui`) go inside the CLI, so the package stays one file to run.
const web = (() => {
  const app = join(cli, "..", "ui", "src");
  const out = mkdtempSync(join(tmpdir(), "kodel-web-"));
  try {
    const built = spawnSync(
      "bun",
      [
        "build",
        join(app, "web.tsx"),
        "--target",
        "browser",
        "--minify",
        "--outfile",
        join(out, "app.js"),
      ],
      { cwd: cli, stdio: "inherit" },
    );
    if (built.status !== 0) process.exit(built.status ?? 1);
    return JSON.stringify({
      js: readFileSync(join(out, "app.js"), "utf8"),
      css: readFileSync(join(app, "app.css"), "utf8"),
    });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
})();

// The main bundle carries the page: through a file, since as an argument it would pass Linux's 128 KiB limit.
{
  const dir = mkdtempSync(join(tmpdir(), "kodel-web-define-"));
  try {
    const webFile = join(dir, "web-app.json");
    writeFileSync(webFile, web);
    const built = spawnSync(
      "bun",
      [
        join(cli, "..", "..", "scripts", "bundle-cli.ts"),
        "src/main.ts",
        "dist/kodel.js",
        commit,
        webFile,
      ],
      { cwd: cli, stdio: "inherit" },
    );
    if (built.status !== 0) {
      if (built.error) console.error(`kodel: the bundle cannot be built: ${built.error.message}`);
      process.exit(built.status ?? 1);
    }
    chmodSync(join(cli, "dist/kodel.js"), 0o755);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [entry, out, extra] of [
  ["src/hook-bin.ts", "dist/kodel-hook.js", []],
  // The process a plugin runs in: Node only, no Kodel code in it (TASK-PC62).
  ["src/plugin-host.ts", "dist/kodel-plugin-host.js", []],
]) {
  const built = spawnSync(
    "bun",
    [
      "build",
      entry,
      "--target",
      "node",
      "--outfile",
      out,
      // The PTY module is native and optional: it stays out of the bundle and is imported when asked for.
      "--external",
      "@lydell/node-pty",
      "--banner",
      "#!/usr/bin/env node",
      "--define",
      `__KODEL_COMMIT__=${JSON.stringify(commit)}`,
      ...extra,
    ],
    { cwd: cli, stdio: "inherit" },
  );
  if (built.status !== 0) process.exit(built.status ?? 1);
  chmodSync(join(cli, out), 0o755);
}

// The plugins bundled with kodel (`from: builtin:<name>`) run from beside `kodel.js`, as they are in the repository:
// a plugin is its folder, and its tree is what the node reads and runs.
{
  const from = join(cli, "..", "..", "plugins");
  const to = join(cli, "dist", "plugins");
  rmSync(to, { recursive: true, force: true });
  for (const name of readdirSync(from)) {
    cpSync(join(from, name), join(to, name), { recursive: true });
    // Node strips no types under node_modules, where npm puts kodel: an entry in TypeScript would fail to load there,
    // so the shipped copy runs JavaScript (the plugin is erasable TypeScript with no imports at run time).
    const manifestFile = join(to, name, "kodel-plugin.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    if (typeof manifest.entry === "string" && manifest.entry.endsWith(".ts")) {
      const ts = join(to, name, manifest.entry);
      const js = `${manifest.entry.slice(0, -".ts".length)}.js`;
      const built = spawnSync(
        "bun",
        ["build", ts, "--no-bundle", "--target", "node", "--outfile", join(to, name, js)],
        { cwd: cli, stdio: "inherit" },
      );
      if (built.status !== 0) process.exit(built.status ?? 1);
      rmSync(ts);
      writeFileSync(manifestFile, `${JSON.stringify({ ...manifest, entry: js }, null, 2)}\n`);
    }
  }
}
