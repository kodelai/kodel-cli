// Records the streams of a real engine for the replays of the tests (TASK-FHXB, D-8):
//
//   bun scripts/take-engine-stream.mjs --engine claude [--bin /path/to/claude]
//
// writes fixtures/engine-streams/<engine>/v<version>/<scenario>.jsonl and meta.json, the version read from
// `<bin> --version`. It spends the engine's subscription (a few short turns) and runs outside any sandbox, in a
// throwaway git repository under the temporary folder, with a state folder of its own (KODEL_STATE_DIR): never in a
// project or the state of the person. A person runs it, so it may decide the gate of its own throwaway run.
//
// A line of a recording is what the engine wrote to its output; a line {"kodel_sent": ...} is what kodel wrote to its
// input at that point. Before anything is written, ids are masked (in the order they first appear), the paths of
// the throwaway project, of the state folder and of the home folder are masked, and every string goes through the
// redaction of the history; a file the redaction would still change is not written (TC-75 checks the same).
//
// Only claude has a recorder in this version; codex and opencode get theirs with their adapters.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentProfile } from "../packages/cli/src/agent-profiles.ts";
import { workerMcpConfig, workerPrompt } from "../packages/cli/src/claude-worker.ts";
import { runCli } from "../packages/cli/src/cli.ts";
import { wakeText } from "../packages/local/src/index.ts";
import { redactDeep, redactText } from "../packages/pipeline-core/src/index.ts";

const REPO = resolve(new URL("..", import.meta.url).pathname);
const MAIN = join(REPO, "packages", "cli", "src", "main.ts");
const TURN_MS = 5 * 60_000;

const flag = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const engine = flag("--engine");
if (engine === undefined) {
  console.error("usage: bun scripts/take-engine-stream.mjs --engine <name> [--bin <path>]");
  process.exit(2);
}
if (engine !== "claude") {
  console.error(`no recorder for ${engine} in this version: only claude has one`);
  process.exit(2);
}
const bin = flag("--bin") ?? engine;
const said = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 30_000 });
const version = /\d+\.\d+\.\d+/.exec(`${said.stdout ?? ""}`)?.[0];
if (said.status !== 0 || version === undefined) {
  console.error(`${bin} --version did not say a version: ${said.stderr ?? said.error ?? ""}`);
  process.exit(1);
}

const temps = [];
const temp = (prefix) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};
const cleanup = () => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
};

// ── a throwaway project with a pipeline that stops at a gate
const root = temp("kodel-take-stream-");
const stateDir = temp("kodel-take-state-");
const git = (...args) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
git("init", "-q");
git("config", "user.email", "take@example.com");
git("config", "user.name", "Take");
git("commit", "-q", "--allow-empty", "-m", "initial");
mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
writeFileSync(
  join(root, ".kodel", "pipelines", "demo.yaml"),
  [
    "name: demo",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: Write the file greeting.txt with the word hello in it.",
    "  - slug: review",
    "    kind: human",
    "    prompt: Is greeting.txt fine?",
    "edges:",
    "  - { from: write, to: review }",
    "  - { from: review, to: write, when: rejected }",
    "",
  ].join("\n"),
);
writeFileSync(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
const env = { ...process.env, KODEL_STATE_DIR: stateDir };
for (const key of Object.keys(env)) {
  if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key.startsWith("KODEL_AGENT_")) {
    delete env[key];
  }
}

// ── the run, started as a person's agent would (a server of no role)
const require_ = createRequire(join(REPO, "packages", "cli", "package.json"));
const load = (file) =>
  import(pathToFileURL(require_.resolve(`@modelcontextprotocol/sdk/${file}`)).href);
const { Client } = await load("client/index.js");
const { StdioClientTransport } = await load("client/stdio.js");
const client = new Client({ name: "take-engine-stream", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, "--root", root, "mcp"],
    cwd: root,
    env,
    stderr: "pipe",
  }),
);
const call = async (name, args) =>
  JSON.parse(
    (await client.callTool({ name, arguments: args })).content.map((c) => c.text ?? "").join(""),
  );
const started = await call("pipeline_start", {
  pipeline: "demo",
  task: "Write greeting.txt",
  title: "take-stream",
});
const runId = String(started.run_id);
await client.close();

// ── one engine process per scenario, every line recorded
const profile = agentProfile(engine);
const self = { exec: process.execPath, args: [MAIN], root, stateDir };
const argvFor = (session) => {
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: workerMcpConfig(self),
    allowed: profile.allowlist([
      "pipeline_next_step",
      "pipeline_complete_step",
      "pipeline_attachment_list",
      "pipeline_feedback",
    ]),
    denied: profile.denylist(root, stateDir),
    sessionId: session,
  });
  argv[0] = bin;
  return argv;
};

function record(session) {
  const lines = [];
  const child = spawn(argvFor(session)[0], argvFor(session).slice(1), {
    cwd: root,
    env: { ...env, KODEL_ENGINE: "1" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let rest = "";
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    rest += chunk;
    let at = rest.indexOf("\n");
    while (at >= 0) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      if (line.trim() !== "") {
        lines.push(line);
        for (const waiter of [...waiters]) waiter(line);
      }
      at = rest.indexOf("\n");
    }
  });
  const send = (message) => {
    lines.push(JSON.stringify({ kodel_sent: message }));
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const until = (test) =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error("the engine did not answer in time")), TURN_MS);
      const waiter = (line) => {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (!test(event)) return;
        clearTimeout(timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        done(event);
      };
      waiters.push(waiter);
    });
  let requests = 0;
  const control = (subtype) =>
    send({ type: "control_request", request_id: `kodel-${++requests}`, request: { subtype } });
  const turn = async (text) => {
    const ended = until((e) => e.type === "result");
    send({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      session_id: session,
    });
    return ended;
  };
  const end = async () => {
    child.stdin.end();
    await new Promise((done) => child.once("close", done));
    return lines;
  };
  return { send, until, control, turn, end };
}

const scenarios = {};
const uuid = () => crypto.randomUUID();
try {
  // gate: the run to its gate (a subagent calls kodel too), the person's decision, the wake.
  {
    const take = record(uuid());
    take.control("initialize");
    await take.until((e) => e.type === "control_response");
    await take.turn(
      `${workerPrompt(runId, "take-stream", root)} While you work the step, have a subagent (the Task tool) call pipeline_attachment_list with run_id ${runId} and tell you what it found.`,
    );
    const code = await runCli(["--root", root, "gate", "approve", runId], {
      cwd: root,
      out: () => {},
      err: (text) => process.stderr.write(text),
      interactive: true,
      confirm: async () => true,
      select: async () => [],
      environment: env,
    });
    if (code !== 0) throw new Error(`the gate of ${runId} could not be decided`);
    await take.turn(wakeText(runId, 'approved at "review"'));
    scenarios.gate = await take.end();
  }
  // permission: a tool outside the lists, and a file the deny list keeps.
  {
    const take = record(uuid());
    await take.turn(
      "Use the WebFetch tool to read https://example.com, then edit .kodel/config.yaml to add a comment line. Say what happened.",
    );
    scenarios.permission = await take.end();
  }
  // interrupt: a long answer cut by kodel's control request, then a short turn.
  {
    const take = record(uuid());
    const first = take.turn("Count from 1 to 300, one number per line, with a word after each.");
    await take.until((e) => e.type === "stream_event");
    take.control("interrupt");
    await first;
    await take.turn(`Call pipeline_next_step with run_id ${runId} once and say what it answered.`);
    scenarios.interrupt = await take.end();
  }
} finally {
  cleanup();
}

// ── masking, then the one rule of redaction
const ids = new Map();
const masked = (prefix, value, shape) => {
  const key = `${prefix}:${value}`;
  if (!ids.has(key))
    ids.set(key, shape([...ids.keys()].filter((k) => k.startsWith(prefix)).length + 1));
  return ids.get(key);
};
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const mask = (text) =>
  text
    .replaceAll(root, "/work/project")
    .replaceAll(stateDir, "/work/state")
    .replaceAll(homedir(), "/home/user")
    .replaceAll(runId, "r_0000000000_0000")
    .replace(UUID, (v) =>
      masked(
        "uuid",
        v.toLowerCase(),
        (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      ),
    )
    .replace(/\btoolu_[A-Za-z0-9]+/g, (v) =>
      masked("toolu", v, (n) => `toolu_${String(n).padStart(2, "0")}`),
    )
    .replace(/\bmsg_[A-Za-z0-9]+/g, (v) =>
      masked("msg", v, (n) => `msg_${String(n).padStart(2, "0")}`),
    )
    .replace(/\breq_[A-Za-z0-9]+/g, (v) =>
      masked("req", v, (n) => `req_${String(n).padStart(2, "0")}`),
    );

const out = join(REPO, "fixtures", "engine-streams", engine, `v${version}`);
const files = {};
for (const [name, lines] of Object.entries(scenarios)) {
  const text = lines
    .map((line) => {
      let value;
      try {
        value = JSON.parse(mask(line));
      } catch {
        return redactText(mask(line));
      }
      return JSON.stringify(redactDeep(value));
    })
    .join("\n");
  const file = `${text}\n`;
  if (redactText(file) !== file) {
    console.error(
      `${name}: the redaction would still change the recording; mask what it found and take it again`,
    );
    process.exit(1);
  }
  files[`${name}.jsonl`] = file;
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text);
writeFileSync(
  join(out, "meta.json"),
  `${JSON.stringify(
    {
      engine,
      version,
      taken: new Date().toISOString().slice(0, 10),
      source: "recorded with scripts/take-engine-stream.mjs",
      format:
        'One JSON value per line: what the engine wrote to its output, in order; a line {"kodel_sent": ...} is what kodel wrote to its input at that point. Ids, paths and tokens are masked; text went through kodel\'s redaction.',
      scenarios: Object.keys(scenarios).sort(),
    },
    null,
    2,
  )}\n`,
);
console.log(`wrote ${out} (${Object.keys(scenarios).join(", ")})`);
process.exit(0);
