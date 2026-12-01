// Takes the golden record of `kodel daemon` from a real node (TASK-JEGN, AGENTS.md rules 1-5):
//
//   bun run build && node scripts/take-daemon-fixture.mjs
//
// writes fixtures/daemon-formats/v1/daemon.json. It starts the built CLI (`packages/cli/dist/kodel.js`) as
// `kodel daemon run --port 0` with a state folder of its own (KODEL_STATE_DIR) and a registry of throwaway
// projects under the temporary folder: one with serve on in the registry and `serve.enabled: true` (active),
// one with serve off (off), one whose config does not load (error) and one whose folder is removed after it
// was registered (missing). It waits until the node has written a cycle with every project in it, stops the
// node with SIGTERM, and masks what names the machine: the pid and its identity, the paths, the port. It needs
// a port it can open, so it runs outside a sandbox that forbids that. Never point it at a real state folder.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");
const CLI = join(REPO, "packages/cli/dist/kodel.js");
const OUT = join(REPO, "fixtures/daemon-formats/v1/daemon.json");

const work = realpathSync(mkdtempSync(join(tmpdir(), "kodel-daemon-fixture-")));
const state = join(work, "state");
const code = join(work, "code");
mkdirSync(state, { recursive: true });

/** A throwaway project: a git repository with a committed config. */
function project(name, config) {
  const root = join(code, name);
  mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(root, ".kodel", "config.yaml"), config);
  const git = (...args) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git(
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=fixture",
    "commit",
    "-qm",
    "init",
  );
  return root;
}

const etude = project("etude", "tasks:\n  enabled: true\nserve:\n  enabled: true\n  start: []\n");
const app = project("my-app", "tasks:\n  enabled: true\n");
const docs = project("docs", "version: 99\n");
const old = project("old", "tasks:\n  enabled: true\n");
writeFileSync(
  join(state, "projects.yaml"),
  [
    "version: 1",
    "projects:",
    `  - id: etude\n    path: ${etude}\n    serve: true`,
    `  - id: my-app\n    path: ${app}`,
    `  - id: docs\n    path: ${docs}`,
    `  - id: old\n    path: ${old}`,
    "",
  ].join("\n"),
);
rmSync(old, { recursive: true, force: true });

// The node refuses under KODEL_ENGINE: the script is a person's, so the mark is not passed on.
const env = { ...process.env, KODEL_STATE_DIR: state };
delete env.KODEL_ENGINE;
const node = spawn(process.execPath, [CLI, "daemon", "run", "--port", "0", "--mcp", "--ask"], {
  env,
  stdio: ["ignore", "inherit", "inherit"],
});

const recordFile = join(state, "daemon", `${process.getuid?.() ?? 0}.json`);
const deadline = Date.now() + 60_000;
let record;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 500));
  try {
    const read = JSON.parse(readFileSync(recordFile, "utf8"));
    const states = new Set(read.projects?.map((p) => p.state));
    if (
      read.cycle_at !== undefined &&
      ["active", "off", "error", "missing"].every((s) => states.has(s))
    ) {
      record = read;
      break;
    }
  } catch {
    // not written yet
  }
}
node.kill("SIGTERM");
if (record === undefined) {
  console.error("no cycle with every project in it within 60 s");
  process.exit(1);
}

const mask = (text) =>
  text.replaceAll(code, "/kodel-fixture/code").replaceAll(state, "/kodel-fixture/state");
const port = record.listen.port;
const masked = JSON.parse(
  mask(JSON.stringify(record))
    .replaceAll(`:${port}`, ":4317")
    .replaceAll(`"port":${port}`, '"port":4317'),
);
masked.pid = 4242;
if (masked.identity !== undefined)
  masked.identity = { method: "ps-lstart", value: "Tue Dec  1 10:10:00 2026" };
masked.listen.port = 4317;
masked.build = "0.1.0+fixture";
writeFileSync(OUT, `${JSON.stringify(masked, null, 2)}\n`);
rmSync(work, { recursive: true, force: true });
console.log(`wrote ${OUT}`);
