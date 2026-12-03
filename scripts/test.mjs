// Runs `bun test` as several processes at once. One process runs the files one after another, and the
// suite is mostly waiting for child processes, so each worker runs one file at a time from a shared queue.
// Every process gets its own state directory from scripts/test-setup.ts, so the workers share nothing.
//
//   node scripts/test.mjs                    every test file
//   node scripts/test.mjs packages/local     the test files under these folders
//   node scripts/test.mjs --shard 2/4        the second of four parts of every test file (CI)
//   node scripts/test.mjs --docs             the test files that read the documentation
//   node scripts/test.mjs --list [...]       print the files it would run, run nothing
//   node scripts/test.mjs --check-shards 4   check that four shards cover every test file exactly once
//
// Any other flag goes to `bun test`. With a file or a name filter (`bun run test packages/cli/test/x.test.ts`,
// `-t name`) it is a plain `bun test`.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(import.meta.url), "..", "..");
const ROOTS = ["packages", "apps", "tests"];

/**
 * Tests that fail now and then for a reason not found yet. A file that fails only in these is run again once,
 * with only them; anything else that fails fails the run. Each entry says why it is here: remove it once fixed.
 */
const QUARANTINE = [
  {
    file: "packages/testkit/test/engine-steps-host.test.ts",
    name: "t42_test_hook_inert_by_default",
    reason:
      "TASK-KJ8W: on Linux the session of `node -e 0` sometimes ends lost instead of exited (a race in the holder's wait).",
  },
  {
    file: "packages/local/test/storage-paths.test.ts",
    name: "task_7bh9_place_link_check_unchanged",
    reason:
      "macOS: a link to nowhere was once let through (CI runs 46662026232 on main, 47060942325), passed again with no change.",
  },
  {
    file: "packages/cli/test/serve.test.ts",
    name: "t44_serve_stops_cleanly",
    reason:
      "macOS: the restart after a config change exited 0 instead of 75 within 15 s (CI run 46504029977 on main).",
  },
  {
    file: "packages/cli/test/mcp-no-decisions.test.ts",
    name: "t47_worker_server_serves_no_decision_tool",
    reason:
      "macOS: pipeline_next_step answered without `waiting` once (CI run 46733239646 on main), passed on the next push.",
  },
];

const args = process.argv.slice(2);
const own = { shard: undefined, docs: false, list: false, checkShards: undefined };
const passed = [];
const dirs = [];
let plain = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const value = () => {
    const eq = a.indexOf("=");
    if (eq >= 0) return a.slice(eq + 1);
    i += 1;
    if (args[i] === undefined) fail(`${a} needs a value`);
    return args[i];
  };
  if (a === "--shard" || a.startsWith("--shard=")) own.shard = parseShard(value());
  else if (a === "--check-shards" || a.startsWith("--check-shards=")) {
    own.checkShards = Number(value());
    if (!Number.isInteger(own.checkShards) || own.checkShards < 1)
      fail("--check-shards needs a count");
  } else if (a === "--docs") own.docs = true;
  else if (a === "--list") own.list = true;
  else if (a === "-t" || a === "--test-name-pattern") {
    plain = true;
    passed.push(a, args[++i] ?? "");
  } else if (a.startsWith("-")) passed.push(a);
  else if (isDir(a)) dirs.push(a);
  else {
    plain = true;
    passed.push(a);
  }
}

function fail(message) {
  console.error(`test.mjs: ${message}`);
  process.exit(2);
}

function parseShard(text) {
  const m = /^(\d+)\/(\d+)$/.exec(text);
  const index = Number(m?.[1]);
  const count = Number(m?.[2]);
  if (!m || index < 1 || index > count) fail(`--shard takes <index>/<count>, 1-based: ${text}`);
  return { index, count };
}

function isDir(path) {
  try {
    return statSync(join(root, path)).isDirectory();
  } catch {
    return false;
  }
}

if (plain) {
  const code = await run([...passed, ...dirs], false, undefined);
  process.exit(code.code);
}

function testFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(path));
    else if (/\.test\.ts$/.test(entry.name)) found.push(path);
  }
  return found;
}

/** Every test file, as a path relative to the root with forward slashes, sorted. */
function allFiles(from = ROOTS) {
  return from
    .flatMap((d) => testFiles(join(root, d)))
    .map((f) => relative(root, f).split(sep).join("/"))
    .sort();
}

/** A test that reads a Markdown file or the docs folder: what a change of the documentation alone can break. */
function readsDocs(file) {
  const text = readFileSync(join(root, file), "utf8");
  return /\.md\b|["'`/]docs["'`/]/.test(text);
}

function weights() {
  try {
    return JSON.parse(readFileSync(join(root, "scripts", "test-times.json"), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Deals the files out to `count` shards by the seconds each took in CI (scripts/test-times.json), the longest
 * first, each to the shard with the least so far. A file not timed yet weighs by its size. Deterministic: the
 * same files give the same shards on every runner.
 */
function shards(files, count) {
  const times = weights();
  const weight = (f) => times[f] ?? statSync(join(root, f)).size / 10_000;
  const sorted = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1));
  const bins = Array.from({ length: count }, () => ({ total: 0, files: [] }));
  for (const f of sorted) {
    let best = bins[0];
    for (const bin of bins) if (bin.total < best.total) best = bin;
    best.total += weight(f);
    best.files.push(f);
  }
  return bins;
}

if (own.checkShards !== undefined) {
  const problems = [];
  const files = allFiles();
  // `bun test` with no arguments finds every file of its patterns anywhere; this script looks only under ROOTS.
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(
      (f) => /(\.|_)(test|spec)\.(c|m)?(j|t)sx?$/.test(f) && !f.split("/").includes("node_modules"),
    )
    .sort();
  for (const f of tracked)
    if (!files.includes(f)) problems.push(`${f} is a test file no shard runs`);
  const seen = new Map();
  shards(files, own.checkShards).forEach((bin, i) => {
    for (const f of bin.files) {
      if (seen.has(f)) problems.push(`${f} is in shard ${seen.get(f)} and shard ${i + 1}`);
      seen.set(f, i + 1);
    }
  });
  for (const f of files) if (!seen.has(f)) problems.push(`${f} is in no shard`);
  for (const q of QUARANTINE) {
    if (!files.includes(q.file)) problems.push(`quarantined ${q.file} does not exist`);
    else if (!readFileSync(join(root, q.file), "utf8").includes(q.name))
      problems.push(`quarantined ${q.name} is not in ${q.file}`);
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log(`${files.length} test files, each in exactly one of ${own.checkShards} shards`);
  process.exit(0);
}

let selected = allFiles(dirs.length > 0 ? dirs : ROOTS);
if (own.docs) selected = selected.filter(readsDocs);
if (own.shard !== undefined)
  selected = shards(selected, own.shard.count)[own.shard.index - 1]?.files.sort() ?? [];

if (own.list) {
  for (const f of selected) console.log(f);
  process.exit(0);
}

function run(extra, quiet, tmp) {
  return new Promise((resolve) => {
    const child = spawn("bun", ["test", ...extra], {
      cwd: root,
      // a test that lists the temporary directory must not see the files of a test in another process
      env: tmp === undefined ? process.env : { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
      stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let out = "";
    child.stdout?.on("data", (c) => {
      out += c;
    });
    child.stderr?.on("data", (c) => {
      out += c;
    });
    child.on("error", (e) => resolve({ code: 1, out: `${out}${e.message}\n` }));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

/** The names of the tests a `bun test` output says failed (the last part of `(fail) describe > name`). */
function failedNames(out) {
  const names = new Set();
  for (const line of out.split("\n")) {
    const m = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?\s*$/.exec(line);
    if (m?.[1]) names.add(m[1].split(" > ").at(-1));
  }
  return [...names];
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Runs a file; if only quarantined tests of it failed, runs those once more and goes by that. */
async function runFile(file, flags, tmp) {
  const first = await run([...flags, `./${file}`], true, tmp);
  if (first.code === 0) return { file, ...first };
  const names = failedNames(first.out);
  const known = QUARANTINE.filter((q) => q.file === file).map((q) => q.name);
  if (names.length === 0 || !names.every((n) => known.includes(n))) return { file, ...first };
  const pattern = names.map(escapeRegExp).join("|");
  const again = await run([...flags, `./${file}`, "-t", pattern], true, tmp);
  const note = `quarantined ${names.join(", ")} in ${file} failed, ${again.code === 0 ? "passed" : "failed"} on its one retry`;
  console.log(note);
  return again.code === 0
    ? { file, code: 0, out: "", retried: note }
    : { file, code: again.code, out: `${first.out}\n--- the retry ---\n${again.out}` };
}

const jobs = Math.max(
  1,
  Number(process.env.KODEL_TEST_JOBS) || Math.min(6, Math.floor(availableParallelism() / 2)),
);
const times = weights();
// A file takes as long as it takes, so the files are not dealt out to workers beforehand: each worker takes
// the next one when it is free, the longest first.
const queue = [...selected].sort(
  (a, b) =>
    (times[b] ?? 0) - (times[a] ?? 0) ||
    statSync(join(root, b)).size - statSync(join(root, a)).size,
);
const results = [];
// Some tests take 3 to 5 seconds alone, which is all the 5 that bun gives one, and take longer when other
// processes are busy; a test that sets its own timeout keeps it.
if (!passed.some((f) => f.startsWith("--timeout"))) passed.push("--timeout", "20000");
const progress = process.env.CI !== undefined;
const started = Date.now();
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "kodel-test-worker-"));
    try {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        const t = Date.now();
        const r = await runFile(file, passed, tmp);
        results.push(r);
        if (progress)
          console.log(
            `${r.code === 0 ? "ok  " : "FAIL"} ${file} (${((Date.now() - t) / 1000).toFixed(1)}s)`,
          );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }),
);

const seconds = Math.round((Date.now() - started) / 1000);
const failed = results.filter((r) => r.code !== 0);
for (const r of failed) process.stdout.write(`\n${r.out}`);
for (const r of results) if (r.retried) console.log(r.retried);
console.log(
  failed.length === 0
    ? `all ${results.length} files passed in ${seconds}s`
    : `${failed.length} of ${results.length} files failed: ${failed.map((r) => r.file).join(" ")} (${seconds}s)`,
);
process.exit(failed.length === 0 ? 0 : 1);
