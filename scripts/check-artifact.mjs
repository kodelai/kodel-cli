// Verifies the built CLI artifact under plain Node (not Bun): it must start, report its version,
// print help, and stay within the size budget.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkForkRun } from "./check-artifact-fork.mjs";
import { checkLocalSignin } from "./check-artifact-local.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const artifact = join(root, "packages/cli/dist/kodel.js");
const pkg = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8"));
// Raised from 5 MiB with the working copy of a run (RWSP): its files, terminal and history bring their own UI; and
// from 6 MiB with the workspaces of the node (TASK-WS: records, templates, their screen), when the bundle had passed it;
// and from 6.5 MiB when Bun 1.4 (what CI installs) built the same code about 0.5 MiB larger than Bun 1.3.
const BUDGET_BYTES = 10 * 1024 * 1024;

// Everything the checks run writes its history under this base (`KODEL_STATE_DIR`), never under the
// real home of whoever runs the script. Children inherit it through the environment.
// `fail` exits at once, so the folders are removed on exit and not only in `finally`.
const temps = [];
process.on("exit", () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
const stateBase = tempDir("kodel-artifact-state-");
process.env.KODEL_STATE_DIR = stateBase;

const fail = (msg) => {
  console.error(`artifact check failed: ${msg}`);
  process.exit(1);
};

const run = (args) => execFileSync(process.execPath, [artifact, ...args], { encoding: "utf8" });

const size = statSync(artifact).size;
if (size > BUDGET_BYTES) fail(`size ${size} exceeds budget ${BUDGET_BYTES}`);

const version = run(["--version"]).trim();
// A build that was never given a version would write `0.0.0` into every run's `engine` record.
if (version === "0.0.0" || pkg.version === "0.0.0")
  fail(`the artifact reports version ${version}: set a real version in packages/cli/package.json`);
if (version !== pkg.version) fail(`--version printed "${version}", expected "${pkg.version}"`);

// The commit comes from scripts/build-cli.mjs; an artifact built another way would record `dev`.
const stamped = /BUILD_COMMIT\s*=\s*"([^"]+)"/.exec(readFileSync(artifact, "utf8"))?.[1];
if (stamped === undefined || stamped === "dev")
  fail("the artifact has no commit stamped in it: build it with `bun run build`");

if (!run(["--help"]).includes("kodel")) fail("--help output does not mention kodel");

// The documentation the agent reads (`pipeline_docs`) is embedded text: a build that dropped it would
// only show when an agent asks.
const built = readFileSync(artifact, "utf8");
for (const line of [
  "Build the pipeline from what the project already does",
  "A pipeline is one YAML file",
  "Which check for which job",
  "Complete pipelines. Replace the commands",
  "A checklist for a pipeline that exists",
]) {
  if (!built.includes(line)) fail(`the documentation line "${line}" is not in the artifact`);
}

// The PTY module is native and optional (TASK-HN8N): it must not be inside the bundle or a static import of
// it, or an install without optional dependencies could not start any command. So the bundle, copied alone
// into an empty folder, still starts, and says why a terminal session cannot run there.
const PTY_MODULE = "@lydell/node-pty";
if (!built.includes(PTY_MODULE))
  fail(`the artifact never names ${PTY_MODULE}: the loader is missing`);
const staticPty = new RegExp(
  `(from\\s*|require\\(\\s*|import\\s*\\(?\\s*)["']${PTY_MODULE}(-[a-z0-9-]+)?(/[^"']*)?["']`,
);
if (staticPty.test(built))
  fail(`the artifact imports ${PTY_MODULE} by name: only the loader may, with a computed name`);
// Names the module's own JavaScript has (its classes for each system), and nothing of kodel does.
for (const inside of [
  "UnixTerminal",
  "WindowsPtyAgent",
  "ConoutConnection",
  "conpty_console_list_agent",
]) {
  if (built.includes(inside))
    fail(`${PTY_MODULE} is bundled into the artifact (found "${inside}")`);
}
{
  const alone = tempDir("kodel-artifact-alone-");
  const copy = join(alone, "kodel.js");
  copyFileSync(artifact, copy);
  // Alone means alone: Node also looks for a package in `NODE_PATH` and in folders of the home directory
  // (`~/.node_modules`, `~/.node_libraries`), and a machine that has the module there would fail this check.
  const { NODE_PATH: _nodePath, ...rest } = process.env;
  const bare = (args) =>
    spawnSync(process.execPath, [copy, ...args], {
      cwd: alone,
      encoding: "utf8",
      env: { ...rest, HOME: alone, USERPROFILE: alone },
    });
  const aloneVersion = bare(["--version"]);
  if (aloneVersion.status !== 0 || aloneVersion.stdout.trim() !== version)
    fail(`the bundle alone in an empty folder does not start: ${aloneVersion.stderr}`);
  if (process.platform !== "win32") {
    const check = bare(["pty-check", "--spawn"]);
    let answer;
    try {
      answer = JSON.parse(check.stdout);
    } catch {
      fail(`pty-check of the bundle alone printed no answer: ${check.stdout}${check.stderr}`);
    }
    if (check.status !== 1 || answer.ok !== false || !/not installed/.test(answer.reason ?? ""))
      fail(`the bundle alone must refuse a terminal session with the reason: ${check.stdout}`);
  }
}

// The hook runs on every registered event of an agent, so it is a bundle of its own: small, quiet, always
// exit 0, and quick to start. Its start is compared with a bare `node -e 0` measured in the same run, so a
// slow machine does not fail it; what is limited is what the hook adds.
// The bundled plugins run from beside kodel.js, which npm puts under node_modules, where Node strips no types: an
// entry in TypeScript would fail to start on every install from npm.
{
  const plugins = join(root, "packages/cli/dist/plugins");
  for (const name of readdirSync(plugins)) {
    const { entry } = JSON.parse(readFileSync(join(plugins, name, "kodel-plugin.json"), "utf8"));
    if (
      typeof entry !== "string" ||
      !entry.endsWith(".js") ||
      !existsSync(join(plugins, name, entry))
    ) {
      fail(`the bundled plugin ${name} must ship a JavaScript entry, not ${JSON.stringify(entry)}`);
    }
  }
}

const hookArtifact = join(root, "packages/cli/dist/kodel-hook.js");
const HOOK_BUDGET_BYTES = 100 * 1024;
const HOOK_BUDGET_OVERHEAD_MS = 35;
const HOOK_RUNS = 15;

const hookSize = statSync(hookArtifact).size;
if (hookSize > HOOK_BUDGET_BYTES)
  fail(`hook bundle size ${hookSize} exceeds budget ${HOOK_BUDGET_BYTES}`);

// storage_hook_bundle_clean_and_in_budget: the hook reads `storage` with a small line matcher. Parsing the
// config with yaml/zod or opening the store would blow the budget above, so the built text must not hold them.
const hookText = readFileSync(hookArtifact, "utf8");
// `config.yaml` is a file name the hook reads, so only an import of the module counts for yaml.
const banned = [
  ["the yaml module", /(require\(|from\s*)["']yaml["']/],
  ["zod", /zod/],
  ["minimatch", /minimatch/],
  // The store is what the hook must not pull in: its class, and the lock and the start lock it keeps.
  ["the store", /class FileStore\b|withStartLock|start\.lock/],
];
for (const [name, pattern] of banned) {
  if (pattern.test(hookText))
    fail(`storage_hook_bundle_clean_and_in_budget: the hook bundle contains ${name}`);
}

const project = tempDir("kodel-artifact-");
try {
  mkdirSync(join(project, ".kodel"));
  writeFileSync(join(project, ".kodel", "config.yaml"), "version: 1\n");
  const event = (name, over = {}) =>
    JSON.stringify({ hook_event_name: name, session_id: "check-1", cwd: project, ...over });
  const runHook = (input, args = ["claude-code"]) =>
    spawnSync(process.execPath, [hookArtifact, ...args], { input, encoding: "utf8" });

  for (const [label, input, args] of [
    ["empty stdin", "", undefined],
    ["garbage", "\u001b[2J not json", undefined],
    ["an unknown agent", event("SessionStart"), ["emacs"]],
    ["no agent", event("SessionStart"), []],
  ]) {
    const r = runHook(input, args);
    if (r.status !== 0 || r.stdout !== "" || r.stderr !== "") {
      fail(
        `the hook bundle must exit 0 and say nothing on ${label}: exit ${r.status}, ${r.stdout}${r.stderr}`,
      );
    }
  }
  const registered = runHook(event("SessionStart"));
  if (registered.status !== 0 || registered.stdout !== "" || registered.stderr !== "") {
    fail("the hook bundle must record a session start silently");
  }
  const index = join(project, ".kodel", "sessions.jsonl");
  if (
    !existsSync(index) ||
    JSON.parse(readFileSync(index, "utf8").trim()).session_id !== "check-1"
  ) {
    fail("the hook bundle did not record the session in .kodel/sessions.jsonl");
  }

  const timed = (command, args, input) => {
    const t = process.hrtime.bigint();
    spawnSync(command, args, { input, stdio: ["pipe", "ignore", "ignore"] });
    return Number(process.hrtime.bigint() - t) / 1e6;
  };
  const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const payload = event("PreToolUse");
  const measure = () => {
    const bare = [];
    const hook = [];
    for (let i = 0; i < HOOK_RUNS; i += 1) {
      bare.push(timed(process.execPath, ["-e", "0"], ""));
      hook.push(timed(process.execPath, [hookArtifact, "claude-code"], payload));
    }
    return { overhead: median(hook) - median(bare), hook: median(hook), bare: median(bare) };
  };
  // A shared machine adds a few milliseconds to any one measurement; a hook that is too slow is slow every time,
  // so a measurement inside the budget in any of three is a pass.
  let best;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const now = measure();
    console.log(
      `hook start: ${now.hook.toFixed(1)} ms, bare node ${now.bare.toFixed(1)} ms, adds ${now.overhead.toFixed(1)} ms (budget ${HOOK_BUDGET_OVERHEAD_MS} ms), ${hookSize} bytes`,
    );
    if (best === undefined || now.overhead < best.overhead) best = now;
    if (now.overhead <= HOOK_BUDGET_OVERHEAD_MS) break;
  }
  if (best.overhead > HOOK_BUDGET_OVERHEAD_MS) {
    fail(
      `the hook adds ${best.overhead.toFixed(1)} ms to the start of node, above the budget of ${HOOK_BUDGET_OVERHEAD_MS} ms (best of three)`,
    );
  }
} finally {
  rmSync(project, { recursive: true, force: true });
}

// A pipeline run by the built file on plain Node keeps what its commands printed (TASK-CNZ6): once with
// the default, once with `history.output.enabled: false`.
const sdk = createRequire(join(root, "packages/cli/package.json"));
const sdkPath = (file) =>
  pathToFileURL(
    sdk.resolve(`@modelcontextprotocol/sdk/${file}`, {
      paths: [join(root, "packages/cli"), join(root, "packages/pipeline-core"), root],
    }),
  ).href;
const { Client } = await import(sdkPath("client/index.js"));
const { StdioClientTransport } = await import(sdkPath("client/stdio.js"));

async function runOnce(outputEnabled) {
  const dir = tempDir("kodel-artifact-run-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [artifact, "--root", dir, "mcp"],
    cwd: dir,
    env: outsideEngine(),
    stderr: "ignore",
  });
  const client = new Client({ name: "check-artifact", version: "0" });
  try {
    mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(
      join(dir, ".kodel", "config.yaml"),
      [
        "version: 1",
        "worktree: { mode: off }",
        `history: { changes: { enabled: false }, output: { enabled: ${outputEnabled} } }`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, ".kodel", "pipelines", "p.yaml"),
      [
        "name: p",
        "nodes:",
        "  - slug: first",
        "    kind: command",
        `    command: node -e "console.log('printed by first')"`,
        "  - slug: second",
        "    kind: command",
        `    command: node -e "console.log('printed by second')"`,
        "edges:",
        "  - { from: first, to: second }",
        "  - { from: first, to: second, when: failed }",
        "  - { from: second, to: first, when: failed }",
        "",
      ].join("\n"),
    );
    await client.connect(transport);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse(result.content[0].text);
    };
    const started = await call("pipeline_start", {
      task: "keep the output",
      pipeline: "p",
      cwd: dir,
      title: "keep-output",
    });
    if (!started.run_id) fail(`the run did not start: ${JSON.stringify(started)}`);
    for (let i = 0; i < 40; i += 1) {
      const next = await call("pipeline_next_step", { run_id: started.run_id, wait_s: 1 });
      if (next.done) break;
      if (i === 39) fail(`the run did not finish: ${JSON.stringify(next)}`);
    }
    const artifacts = join(dir, ".kodel", "runs", started.run_id, "artifacts");
    return existsSync(artifacts) ? readdirSync(artifacts).sort() : [];
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

const kept = await runOnce(true);
if (kept.join() !== "first-1-command.txt,second-1-command.txt") {
  fail(`the output of the commands was not kept in artifacts/: ${kept.join() || "(nothing)"}`);
}
const none = await runOnce(false);
if (none.length > 0) fail(`history.output.enabled false still wrote: ${none.join()}`);

// A run of the built file on plain Node keeps the patch of each hand-in and of the run (TASK-36TW):
// with a rework (a check that fails once), the files survive `git gc --prune=now`, and with
// `history.changes.enabled: false` there is no `changes/` at all.
async function runChanges(enabled) {
  const dir = mkdtempSync(join(tmpdir(), "kodel-artifact-changes-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [artifact, "--root", dir, "mcp"],
    cwd: dir,
    env: outsideEngine(),
    stderr: "ignore",
  });
  const client = new Client({ name: "check-artifact", version: "0" });
  try {
    git("init", "-q");
    git("config", "user.email", "check@example.com");
    git("config", "user.name", "Check");
    writeFileSync(join(dir, "base.txt"), "base\n");
    mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(
      join(dir, ".kodel", "config.yaml"),
      `version: 1\nworktree: { mode: off }\nhistory: { changes: { enabled: ${enabled} } }\n`,
    );
    writeFileSync(
      join(dir, ".kodel", "pipelines", "p.yaml"),
      [
        "name: p",
        "nodes:",
        "  - slug: first",
        "    kind: agent",
        "    prompt: first",
        "    checks:",
        // fails the first time and leaves a marker, passes the second time
        "      - { kind: command, command: node check.js }",
        "  - slug: second",
        "    kind: agent",
        "    prompt: second",
        "edges:",
        "  - { from: first, to: second }",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "check.js"),
      "const fs = require('node:fs');\nif (!fs.existsSync('marker')) { fs.writeFileSync('marker', ''); process.exit(1); }\n",
    );
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    await client.connect(transport);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse(result.content[0].text);
    };
    const started = await call("pipeline_start", {
      task: "keep the changes",
      pipeline: "p",
      cwd: dir,
      title: "keep-changes",
    });
    if (!started.run_id) fail(`the run did not start: ${JSON.stringify(started)}`);
    const handIn = async (slug, attempt, file) => {
      writeFileSync(join(dir, file), `${file}\n`);
      const done = await call("pipeline_complete_step", {
        run_id: started.run_id,
        node_slug: slug,
        attempt,
      });
      if (done.ok === false) fail(`${slug} was refused: ${JSON.stringify(done)}`);
    };
    await handIn("first", 1, "one.txt");
    await handIn("first", 2, "two.txt");
    await handIn("second", 1, "three.txt");
    for (let i = 0; i < 40; i += 1) {
      const next = await call("pipeline_next_step", { run_id: started.run_id, wait_s: 1 });
      if (next.done) break;
      if (i === 39) fail(`the run did not finish: ${JSON.stringify(next)}`);
    }
    const changes = join(dir, ".kodel", "runs", started.run_id, "changes");
    // The end patch is written in the background after the run ended.
    for (let i = 0; i < 40 && enabled && !existsSync(join(changes, "run.patch")); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const list = () => (existsSync(changes) ? readdirSync(changes).sort() : []);
    const before = list();
    git("gc", "-q", "--prune=now");
    const text = (file) => readFileSync(join(changes, file), "utf8");
    return {
      before,
      after: list(),
      first2: enabled ? text("first-2.patch") : "",
      run: enabled ? text("run.patch") : "",
    };
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

const withChanges = await runChanges(true);
const expectedChanges = ["first-1.patch", "first-2.patch", "run.patch", "second-1.patch"];
if (withChanges.before.join() !== expectedChanges.join()) {
  fail(`the patches of the run are not as expected: ${withChanges.before.join() || "(nothing)"}`);
}
if (withChanges.after.join() !== expectedChanges.join()) fail("the patches did not survive git gc");
if (!withChanges.first2.includes("two.txt") || withChanges.first2.includes("one.txt"))
  fail("the patch of the second attempt is not the work of that attempt");
for (const file of ["one.txt", "two.txt", "three.txt"]) {
  if (!withChanges.run.includes(file)) fail(`run.patch does not mention ${file}`);
}
const withoutChanges = await runChanges(false);
if (withoutChanges.after.length > 0) {
  fail(`history.changes.enabled false still wrote: ${withoutChanges.after.join()}`);
}

// A run with a fork on plain Node (T-40): two command branches at the same time, both failing once, a
// join told of both that restarts them; `status` and `report` open the run and show the fork.
const fork = await checkForkRun(artifact, { Client, StdioClientTransport, fail });
console.log(
  `fork run ${fork.runId}: ${fork.events.length} journal records, critical path ${fork.report.critical_path[0].branch} ${fork.report.critical_path[0].seconds} s`,
);

// `storage: home`: the runs, the start lock and the session index live under the state base and nothing of
// them in the repository. `kodel gate` refuses to run without a terminal, so the scenario stops at the
// waiting gate (as the scenario above stops where a person is needed) and checks what `status` says.
// A failure inside the scenario throws, so that its `finally` closes the server it started and removes
// its folders; `process.exit` would leave the child of `kodel mcp` running.
const bail = (msg) => {
  throw new Error(msg);
};

async function runHome() {
  const dir = tempDir("kodel-artifact-home-");
  const base = tempDir("kodel-artifact-home-state-");
  const id = "check-aaaa1111";
  const place = join(base, "projects", id);
  const env = { ...outsideEngine(), KODEL_STATE_DIR: base };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [artifact, "--root", dir, "mcp"],
    cwd: dir,
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "check-artifact", version: "0" });
  try {
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=check", "-c", "user.email=check@example.com", ...args],
        { cwd: dir, stdio: "ignore" },
      );
    git("init", "-q");
    mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(
      join(dir, ".kodel", "config.yaml"),
      ["version: 1", "worktree: { mode: off }", "storage: home", `project_id: ${id}`, ""].join(
        "\n",
      ),
    );
    writeFileSync(
      join(dir, ".kodel", "pipelines", "p.yaml"),
      [
        "version: 1",
        "name: p",
        "nodes:",
        "  - slug: work",
        "    kind: agent",
        "    prompt: do the work",
        "  - slug: approve",
        "    kind: human",
        "    prompt: look at it",
        "edges:",
        "  - { from: work, to: approve }",
        "  - { from: approve, to: work, when: rejected }",
        "",
      ].join("\n"),
    );
    writeFileSync(join(dir, "README.md"), "check\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");

    await client.connect(transport);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse(result.content[0].text);
    };
    const started = await call("pipeline_start", {
      task: "keep it at home",
      pipeline: "p",
      cwd: dir,
      title: "keep-at-home",
    });
    if (!started.run_id) bail(`storage home: the run did not start: ${JSON.stringify(started)}`);
    const step = await call("pipeline_next_step", { run_id: started.run_id, wait_s: 1 });
    const done = await call("pipeline_complete_step", {
      run_id: started.run_id,
      node_slug: "work",
      attempt: step.attempt ?? 1,
      summary: "done",
    });
    if (done.ok === false) bail(`storage home: the step did not complete: ${JSON.stringify(done)}`);
    const waiting = await call("pipeline_next_step", { run_id: started.run_id, wait_s: 1 });
    if (waiting.waiting?.reason !== "gate" || waiting.waiting?.node_slug !== "approve")
      bail(`storage home: the run does not wait at the gate: ${JSON.stringify(waiting)}`);

    const status = spawnSync(process.execPath, [artifact, "--root", dir, "status"], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    const shown = `${status.stdout}${status.stderr}`;
    if (status.status !== 0) bail(`storage home: kodel status failed: ${shown}`);
    if (shown.includes(base)) bail(`storage home: kodel status prints the state base: ${shown}`);
    if (!status.stdout.includes(started.run_id) || !status.stdout.includes("approve"))
      bail(`storage home: kodel status does not show the run at the gate: ${shown}`);

    if (!existsSync(join(place, "runs", started.run_id)))
      bail(`storage home: no run folder in ${join(place, "runs")}`);
    if (existsSync(join(dir, ".kodel", "runs")))
      bail("storage home: the project has a .kodel/runs folder");

    const hook = spawnSync(process.execPath, [hookArtifact, "claude-code"], {
      cwd: dir,
      env,
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "home-1", cwd: dir }),
      encoding: "utf8",
    });
    if (hook.status !== 0 || hook.stdout !== "" || hook.stderr !== "")
      bail(
        `storage home: the hook must exit 0 and say nothing: ${hook.status} ${hook.stdout}${hook.stderr}`,
      );
    const index = join(place, "sessions.jsonl");
    if (!existsSync(index) || !readFileSync(index, "utf8").includes('"home-1"'))
      bail(`storage home: the hook did not record the session in ${index}`);
    if (existsSync(join(dir, ".kodel", "sessions.jsonl")))
      bail("storage home: the hook wrote .kodel/sessions.jsonl into the project");
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
}

try {
  await runHome();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

// Engine steps (T-42) are off in this build (`KODEL_ENGINE_STEPS`): a pipeline with an engine step is
// refused by the built file on plain Node, and no run is written. Once the flag is turned on, this leg
// runs one engine step with a Node-script engine instead.
async function checkEngineStepsOff() {
  const dir = tempDir("kodel-artifact-engine-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [artifact, "--root", dir, "mcp"],
    cwd: dir,
    env: outsideEngine(),
    stderr: "ignore",
  });
  const client = new Client({ name: "check-artifact", version: "0" });
  try {
    mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
    const engine = join(dir, "engine.mjs");
    writeFileSync(engine, "process.stdout.write(JSON.stringify({ summary: 'done' }));\n");
    writeFileSync(
      join(dir, ".kodel", "config.yaml"),
      [
        "version: 1",
        "worktree: { mode: off }",
        "history: { changes: { enabled: false } }",
        "engines:",
        "  node:",
        `    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(engine)}]`,
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, ".kodel", "pipelines", "e.yaml"),
      ["name: e", "nodes:", "  - { slug: review, kind: agent, engine: node, prompt: x }", ""].join(
        "\n",
      ),
    );
    await client.connect(transport);
    const result = await client.callTool({
      name: "pipeline_start",
      arguments: { task: "engine off", pipeline: "e", cwd: dir, title: "engine-off" },
    });
    const answer = JSON.parse(result.content[0].text);
    if (answer.run_id !== undefined || answer.code !== "PIPELINE_INVALID") {
      throw new Error(
        `an engine step was not refused while the flag is off: ${result.content[0].text}`,
      );
    }
    if (
      existsSync(join(dir, ".kodel", "runs")) &&
      readdirSync(join(dir, ".kodel", "runs")).length
    ) {
      throw new Error("a refused engine pipeline left a run behind");
    }
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  await checkEngineStepsOff();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

// fhxb_ws_client_runs_on_plain_node (TASK-FHXB, TC-50): the WebSocket client codex's adapter uses is the runtime's
// own; the built file, under plain Node (and under Bun where it is on PATH), reaches a server that wants a token
// (the fake codex app-server of the testkit) with the token, and is refused without it.
try {
  await checkWsClient();
} catch (error) {
  fail(
    `fhxb_ws_client_runs_on_plain_node: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function checkWsClient() {
  const { spawn } = await import("node:child_process");
  const { createHash, randomBytes } = await import("node:crypto");
  const dir = tempDir("kodel-artifact-ws-");
  const config = join(dir, "fake-codex.json");
  writeFileSync(config, JSON.stringify({ log: join(dir, "fake-codex.log"), version: "0.165.0" }));
  const token = randomBytes(32).toString("base64url");
  const server = spawn(
    process.execPath,
    [
      join(root, "packages/testkit/src/fake-codex-app-server.mjs"),
      "app-server",
      "--listen",
      "ws://127.0.0.1:0",
      "--ws-auth",
      "capability-token",
      "--ws-token-sha256",
      createHash("sha256").update(token).digest("hex"),
    ],
    { env: { ...process.env, FAKE_CODEX_CONFIG: config }, stdio: ["ignore", "ignore", "pipe"] },
  );
  try {
    let said = "";
    server.stderr.setEncoding("utf8");
    server.stderr.on("data", (chunk) => {
      said += chunk;
    });
    const end = Date.now() + 10_000;
    while (!/ws:\/\/127\.0\.0\.1:\d+/.test(said)) {
      if (server.exitCode !== null) throw new Error(`the fake server ended: ${said.trim()}`);
      if (Date.now() > end) throw new Error("the fake server did not listen");
      await new Promise((r) => setTimeout(r, 20));
    }
    const url = /ws:\/\/127\.0\.0\.1:\d+/.exec(said)[0];
    const check = (runtime, given) =>
      spawnSync(runtime, [artifact, "ws-check", url], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, KODEL_WS_CHECK_TOKEN: given },
      });
    const runtimes = [process.execPath];
    if (spawnSync("bun", ["--version"]).status === 0) runtimes.push("bun");
    for (const runtime of runtimes) {
      const ok = check(runtime, token);
      if (ok.status !== 0 || !ok.stdout.startsWith("ok kodel/0.165.0")) {
        throw new Error(`${runtime}: the token was not taken: ${ok.stdout}${ok.stderr}`);
      }
      const refused = check(runtime, "a-wrong-token");
      if (refused.status !== 1 || !refused.stdout.startsWith("refused:")) {
        throw new Error(
          `${runtime}: a wrong token was not refused: ${refused.stdout}${refused.stderr}`,
        );
      }
      if (`${ok.stdout}${refused.stdout}`.includes(token))
        throw new Error(`${runtime}: the token was printed`);
    }
    console.log(
      `ws client ok under ${runtimes.map((r) => (r === process.execPath ? "node" : r)).join(" and ")}`,
    );
  } finally {
    server.kill("SIGKILL");
  }
}

// fhxb_sse_client_runs_on_plain_node (TASK-FHXB, TC-54): the client of server-sent events opencode's adapter uses is
// the runtime's own `fetch`; the built file, under plain Node (and under Bun where it is on PATH), reads the event
// stream of a server that wants a password (the fake `opencode serve` of the testkit) with it, and is refused without.
try {
  await checkSseClient();
} catch (error) {
  fail(
    `fhxb_sse_client_runs_on_plain_node: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function checkSseClient() {
  const { spawn } = await import("node:child_process");
  const { randomBytes } = await import("node:crypto");
  const dir = tempDir("kodel-artifact-sse-");
  const config = join(dir, "fake-opencode.json");
  writeFileSync(config, JSON.stringify({ log: join(dir, "fake-opencode.log"), version: "2.0.32" }));
  const password = randomBytes(32).toString("base64url");
  const server = spawn(
    process.execPath,
    [
      join(root, "packages/testkit/src/fake-opencode-serve.mjs"),
      "serve",
      "--stdio",
      "--port",
      "0",
      "--hostname",
      "127.0.0.1",
    ],
    {
      env: { ...process.env, FAKE_OPENCODE_CONFIG: config, OPENCODE_SERVER_PASSWORD: password },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  try {
    let said = "";
    server.stdout.setEncoding("utf8");
    server.stdout.on("data", (chunk) => {
      said += chunk;
    });
    const end = Date.now() + 10_000;
    while (!said.includes("\n")) {
      if (server.exitCode !== null) throw new Error(`the fake server ended: ${said.trim()}`);
      if (Date.now() > end) throw new Error("the fake server did not listen");
      await new Promise((r) => setTimeout(r, 20));
    }
    const url = JSON.parse(said.split("\n")[0]).url;
    const check = (runtime, given) =>
      spawnSync(runtime, [artifact, "sse-check", url], {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, KODEL_SSE_CHECK_PASSWORD: given },
      });
    const runtimes = [process.execPath];
    if (spawnSync("bun", ["--version"]).status === 0) runtimes.push("bun");
    for (const runtime of runtimes) {
      const ok = check(runtime, password);
      if (ok.status !== 0 || !ok.stdout.startsWith("ok server.connected")) {
        throw new Error(`${runtime}: the stream was not read: ${ok.stdout}${ok.stderr}`);
      }
      const refused = check(runtime, "a-wrong-password");
      if (refused.status !== 1 || !refused.stdout.startsWith("refused:")) {
        throw new Error(
          `${runtime}: a wrong password was not refused: ${refused.stdout}${refused.stderr}`,
        );
      }
      if (`${ok.stdout}${refused.stdout}`.includes(password))
        throw new Error(`${runtime}: the password was printed`);
    }
    console.log(
      `sse client ok under ${runtimes.map((r) => (r === process.execPath ? "node" : r)).join(" and ")}`,
    );
  } finally {
    server.kill("SIGKILL");
  }
}

// The server of a manager session of the node (stage 4) runs on plain Node and, with no holder of a manager session
// above it, serves a list of tools that all refuse, saying why: the answer is closed, never an empty success.
{
  const base = tempDir("kodel-artifact-manager-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [artifact, "mcp", "--role", "manager", "--node", "--session-required"],
    cwd: base,
    env: { ...outsideEngine(), KODEL_STATE_DIR: base },
    stderr: "ignore",
  });
  const client = new Client({ name: "check-artifact", version: "0" });
  try {
    await client.connect(transport);
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["manager_projects", "manager_inbox", "manager_start_task"]) {
      if (!listed.includes(name)) fail(`the node's manager server does not serve ${name}`);
    }
    const answer = await client.callTool({ name: "manager_projects", arguments: {} });
    const body = JSON.parse(answer.content[0].text);
    if (body.ok !== false || !/manager session|holder/.test(String(body.message))) {
      fail(`the node's manager server answered without a holder: ${JSON.stringify(body)}`);
    }
  } finally {
    await client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
}
// The node's local sign-in (`<state base>/run/node.sock`) on the built file, under plain Node; skipped, with its
// reason, where a unix socket cannot be bound or `kodel daemon run` refuses (`KODEL_REQUIRE_SOCKET=1` fails then).
await checkLocalSignin(artifact, { fail });

console.log(`artifact ok under node ${process.version}: ${size} bytes, version ${version}`);

// A run of this repository's own pipeline has KODEL_ENGINE=1 in its environment, and under it `kodel mcp`
// is a worker (5M9D); the server checked here is the person's, with every tool.
function outsideEngine() {
  const { KODEL_ENGINE: _mark, ...rest } = process.env;
  return rest;
}
