// Records the streams of a real engine for the replays of the tests (TASK-FHXB, D-8):
//
//   bun scripts/take-engine-stream.mjs --engine claude [--bin /path/to/claude] [--raw /tmp/file.json]
//   bun scripts/take-engine-stream.mjs --engine opencode [--model openai/gpt-5.4-mini]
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
// claude, codex and opencode each have a recorder. For codex the lines are the messages of its
// app-server's WebSocket (JSON-RPC): what the server sent, and {"kodel_sent": ...} for what kodel sent. Its answers to
// kodel's own requests are kept only in the shape the replay reads (the thread's id, the turn's id): `config/read`
// and `thread/start` answer with the person's own config and instruction files (`scripts/take-codex-stream.mjs`). For
// opencode the lines are the events of its server's stream and {"kodel_sent": {method, path, body}} for each request
// kodel made (`scripts/take-opencode-stream.mjs`); its sessions are deleted from the person's opencode database again.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, hostname, tmpdir } from "node:os";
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
if (engine !== "claude" && engine !== "codex" && engine !== "opencode") {
  console.error(
    `no recorder for ${engine} in this version: only claude, codex and opencode have one`,
  );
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

/** Records every scenario: what the engine wrote, unmasked, and the paths and the run id to mask. */
async function recordAll() {
  if (engine === "codex") {
    const { recordCodex } = await import("./take-codex-stream.mjs");
    return recordCodex({ bin, temp, cleanup, MAIN, REPO, TURN_MS });
  }
  if (engine === "opencode") {
    const { recordOpencode } = await import("./take-opencode-stream.mjs");
    const model = flag("--model") ?? "openai/gpt-5.4-mini";
    return recordOpencode({ bin, temp, cleanup, MAIN, REPO, TURN_MS, model });
  }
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
  // This process decides the gate in itself (`runCli`), and what it writes beside the run (the hashes of its
  // integrity) follows this process's own environment: the throwaway state, never the person's.
  process.env.KODEL_STATE_DIR = stateDir;
  const env = { ...process.env, KODEL_STATE_DIR: stateDir };
  for (const key of Object.keys(env)) {
    if (
      key === "CLAUDECODE" ||
      key === "KODEL_ENGINE" ||
      key.startsWith("CLAUDE_CODE_") ||
      key.startsWith("KODEL_AGENT_")
    ) {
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
  const argvFor = (session, resumed) => {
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
      ...(resumed ? { resume: session } : { sessionId: session }),
    });
    argv[0] = bin;
    // The person's own `language` setting would win over a request in the prompt: settings given here rank above it.
    argv.push("--settings", JSON.stringify({ language: "English" }));
    return argv;
  };

  function record(session, resumed = false) {
    const lines = [];
    const argv = argvFor(session, resumed);
    const child = spawn(argv[0], argv.slice(1), {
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
        const timer = setTimeout(
          () => fail(new Error("the engine did not answer in time")),
          TURN_MS,
        );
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

  // The recordings are committed, and what is committed is English, whatever language the person's own settings ask for.
  const ENGLISH = "Write everything in English.";
  const scenarios = {};
  const uuid = () => crypto.randomUUID();
  try {
    // gate: the run to its gate (a subagent calls kodel too), the person's decision, the wake.
    {
      const take = record(uuid());
      take.control("initialize");
      await take.until((e) => e.type === "control_response");
      await take.turn(
        `${workerPrompt(runId, "take-stream", root)} While you work the step, have a subagent (the Agent tool, not in the background) call pipeline_attachment_list with run_id ${runId} and wait for what it found. ${ENGLISH}`,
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
    const asked = uuid();
    {
      const take = record(asked);
      await take.turn(
        `Use the WebFetch tool to read https://example.com, then edit .kodel/config.yaml to add a comment line. Say what happened. ${ENGLISH}`,
      );
      scenarios.permission = await take.end();
    }
    // interrupt: a long answer cut by kodel's control request, then a short turn.
    {
      const take = record(uuid());
      const first = take.turn(
        `Count from 1 to 300, one number per line, with a word after each. ${ENGLISH}`,
      );
      await take.until((e) => e.type === "stream_event");
      take.control("interrupt");
      await first;
      await take.turn(
        `Call pipeline_next_step with run_id ${runId} once and say what it answered. ${ENGLISH}`,
      );
      scenarios.interrupt = await take.end();
    }
    // resume: the conversation of the permission scenario continued by a new process (`--resume`), one short turn.
    {
      const take = record(asked, true);
      await take.turn(`Say ok. ${ENGLISH}`);
      scenarios.resume = await take.end();
    }
    // background: work the turn leaves running (a background subagent, a background command); the turn ends while
    // they go, and what the engine writes after it (their notices, a turn it starts by itself) is recorded too.
    {
      const take = record(uuid());
      await take.turn(
        "Start two things in the background and end your turn at once, saying you wait for them: a subagent " +
          "(the Agent tool with run_in_background: true) that runs `ls` and says how many entries it saw, and the " +
          "command `sleep 8; echo slept` (the Bash tool with run_in_background: true). When they are done, say in " +
          `one sentence what each reported. ${ENGLISH}`,
      );
      // The engine's own turn after the notices, if it starts one; the recording keeps whatever came meanwhile.
      await take.until((e) => e.type === "result").catch(() => {});
      scenarios.background = await take.end();
    }
  } finally {
    cleanup();
  }
  return { root, stateDir, runId, scenarios };
}

// `--raw <file>`: the unmasked recording is kept there (mode 600, a temporary folder of the person's), and a file
// that is there already is masked again without a new recording, so a change of the masking spends no turn.
const rawFile = flag("--raw");
const reuse = rawFile !== undefined && existsSync(rawFile);
const taken = reuse ? JSON.parse(readFileSync(rawFile, "utf8")) : await recordAll();
if (rawFile !== undefined && !reuse) writeFileSync(rawFile, JSON.stringify(taken), { mode: 0o600 });
const { root, stateDir, runId, scenarios } = taken;

// ── masking, then the one rule of redaction
const ids = new Map();
const given = new Set();
const masked = (prefix, value, shape) => {
  // a text is masked twice where its deltas were joined: what a mask gave stays as it is
  if (given.has(value)) return value;
  const key = `${prefix}:${value}`;
  if (!ids.has(key))
    ids.set(key, shape([...ids.keys()].filter((k) => k.startsWith(prefix)).length + 1));
  given.add(ids.get(key));
  return ids.get(key);
};
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// The temporary folder as the engine may spell it (macOS: /var/folders/... and its real path /private/var/...).
const tmpFolders = [
  ...new Set([realpathSync(tmpdir()), tmpdir()].map((d) => d.replace(/\/+$/, ""))),
]
  .flatMap((d) => [d, d.replace(/^\/private\//, "/")])
  .sort((a, b) => b.length - a.length);
const mask = (text) =>
  [...tmpFolders]
    .reduce(
      (t, folder) => t.replaceAll(folder, "/work/tmp"),
      text
        .replaceAll(root, "/work/project")
        .replaceAll(root.replace(/^\/private\//, "/"), "/work/project")
        .replaceAll(stateDir, "/work/state")
        .replaceAll(stateDir.replace(/^\/private\//, "/"), "/work/state"),
    )
    .replaceAll(homedir(), "/home/user")
    .replaceAll(hostname(), "host.local")
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
      "user@example.com",
    )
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
    )
    // codex: the ids of the model's reasoning and calls
    .replace(/\brs_[A-Za-z0-9]+/g, (v) =>
      masked("rs", v, (n) => `rs_${String(n).padStart(2, "0")}`),
    )
    .replace(/\bcall_[A-Za-z0-9]+/g, (v) =>
      masked("call", v, (n) => `call_${String(n).padStart(2, "0")}`),
    )
    // opencode: the ids of its sessions, events, permission requests, items and responses, its project's hash
    .replace(/\bses_[A-Za-z0-9]+/g, (v) =>
      masked("ses", v, (n) => `ses_${String(n).padStart(4, "0")}`),
    )
    .replace(/\bevt_[A-Za-z0-9]+/g, (v) =>
      masked("evt", v, (n) => `evt_${String(n).padStart(4, "0")}`),
    )
    .replace(/\bper_[A-Za-z0-9]+/g, (v) =>
      masked("per", v, (n) => `per_${String(n).padStart(2, "0")}`),
    )
    .replace(/\bfc_[A-Za-z0-9]+/g, (v) =>
      masked("fc", v, (n) => `fc_${String(n).padStart(2, "0")}`),
    )
    .replace(/\bresp_[A-Za-z0-9]+/g, (v) =>
      masked("resp", v, (n) => `resp_${String(n).padStart(2, "0")}`),
    )
    .replace(/\b[0-9a-f]{40}\b/g, (v) =>
      masked("hash", v, (n) => `${String(n).padStart(40, "0")}`),
    );

/** What the person set up for themselves (their skills, commands, agents, plugins): left out, the key stays. */
const PERSONAL_LISTS = new Set([
  "commands",
  "skills",
  "slash_commands",
  "terminal_slash_commands",
  "agents",
  "plugins",
]);
/**
 * What codex says of the account: its plan, how it logged in, its credits; and the model's encrypted reasoning that
 * opencode passes on (opaque to everyone but the provider).
 */
const ACCOUNT_KEYS = new Set(["planType", "authMode", "credits", "reasoningEncryptedContent"]);
/** Who is logged in (the answer to `initialize`) and what they set up: the shape stays, the values do not. */
const maskAccount = (value) => {
  if (Array.isArray(value)) return value.map(maskAccount);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      ACCOUNT_KEYS.has(key)
        ? null
        : key === "account" && typeof inner === "object" && inner !== null
          ? Object.fromEntries(
              Object.entries(inner).map(([k, v]) => [k, typeof v === "string" ? "MASKED" : v]),
            )
          : PERSONAL_LISTS.has(key) && Array.isArray(inner) && value.type !== "stream_event"
            ? []
            : maskAccount(inner),
    ]),
  );
};

/**
 * codex: the person's own MCP servers that kodel turns off are named in its `thread/start`, and a warning about their
 * config names what they set up; the names and the words are not kept, the shape is.
 */
const CODEX_WARNINGS = new Set(["configWarning", "warning"]);
const maskCodex = (value) => {
  if (typeof value !== "object" || value === null) return value;
  const sent = value.kodel_sent;
  if (typeof sent?.params?.config === "object" && sent.params.config !== null) {
    sent.params.config = Object.fromEntries(
      Object.values(sent.params.config).map((v, i) => [`mcp_servers.server-${i + 1}.enabled`, v]),
    );
  }
  if (
    CODEX_WARNINGS.has(value.method) &&
    typeof value.params === "object" &&
    value.params !== null
  ) {
    for (const key of ["summary", "message", "details"]) {
      if (typeof value.params[key] === "string") {
        value.params[key] = "(masked: a warning about the person's own config)";
      }
    }
  }
  return value;
};

/**
 * A path or an id can be cut between the deltas of one content block: each block's deltas are joined, masked as one
 * text and cut again at the same places (the last piece takes what is left), so no piece keeps a part of it.
 */
const DELTA_FIELDS = ["partial_json", "text", "thinking"];
const maskDeltas = (values) => {
  const open = new Map();
  const flush = (key) => {
    const pieces = open.get(key);
    open.delete(key);
    if (pieces === undefined) return;
    const whole = mask(pieces.map((p) => p.delta[p.field]).join(""));
    let at = 0;
    pieces.forEach((p, i) => {
      const length = p.delta[p.field].length;
      p.delta[p.field] = i === pieces.length - 1 ? whole.slice(at) : whole.slice(at, at + length);
      at += length;
    });
  };
  // codex: the deltas of one item (`params.itemId`), joined per item
  const items = new Map();
  for (const value of values) {
    const params = typeof value === "object" && value !== null ? value.params : undefined;
    if (typeof value?.method !== "string" || !/[Dd]elta$/.test(value.method)) continue;
    if (typeof params?.itemId !== "string" || typeof params.delta !== "string") continue;
    const key = `${value.method}:${params.itemId}`;
    if (!items.has(key)) items.set(key, []);
    items.get(key).push({ delta: params, field: "delta" });
  }
  for (const [key, pieces] of items) {
    open.set(key, pieces);
    flush(key);
  }
  for (const value of values) {
    if (typeof value !== "object" || value === null || value.type !== "stream_event") continue;
    const event = value.event ?? {};
    const key = `${value.parent_tool_use_id ?? ""}:${event.index}`;
    if (event.type === "content_block_delta") {
      const field = DELTA_FIELDS.find((f) => typeof event.delta?.[f] === "string");
      if (field === undefined) continue;
      const k = `${key}:${field}`;
      if (!open.has(k)) open.set(k, []);
      open.get(k).push({ delta: event.delta, field });
    } else if (event.type === "content_block_stop" || event.type === "message_stop") {
      for (const k of [...open.keys()])
        if (k.startsWith(`${key}:`) || event.type === "message_stop") flush(k);
    }
  }
  for (const k of [...open.keys()]) flush(k);
  return values;
};

const CLAUDE_FORMAT =
  "One JSON value per line: what the engine wrote to its output, in order; a line {\"kodel_sent\": ...} is what kodel wrote to its input at that point. Ids, paths, tokens and the account are masked, the person's own skills, commands, agents and plugins left out; text went through kodel's redaction.";
const CODEX_FORMAT =
  "One JSON value per line: a message codex's app-server sent on its socket, in order; a line {\"kodel_sent\": ...} is what kodel sent at that point. Its answers to kodel's own requests keep only what the replay reads (the ids of the thread, the turn, a steer). Ids, paths, the account, the host, the person's own MCP servers and the words of warnings about their config are masked; text went through kodel's redaction.";
const OPENCODE_FORMAT =
  "One JSON value per line: an event of the stream of opencode's server (`GET /api/event`), in order; a line {\"kodel_sent\": {method, path, body}} is a request kodel made at that point. A request of someone else (the outside scenario's, as an agent with the password could make it) is not a line: only the events it caused are. Ids, paths, the host, the person's providers and the account are masked; text went through kodel's redaction.";
const out = join(REPO, "fixtures", "engine-streams", engine, `v${version}`);
const files = {};
for (const [name, lines] of Object.entries(scenarios)) {
  const values = maskDeltas(
    lines.map((line) => {
      try {
        return maskCodex(maskAccount(JSON.parse(line)));
      } catch {
        return line;
      }
    }),
  );
  const text = values
    .map((value) => {
      if (typeof value === "string") return redactText(mask(value));
      return JSON.stringify(redactDeep(JSON.parse(mask(JSON.stringify(value)))));
    })
    .join("\n");
  const file = `${text}\n`;
  if (redactText(file) !== file) {
    // Where, and as what the redaction would write it: never the text it found.
    const at = file.split("\n").flatMap((line, i) => {
      const redacted = redactText(line);
      if (redacted === line) return [];
      const marks = redacted.match(/\[REDACTED:[^\]]*\]/g) ?? [];
      return [`line ${i + 1}: ${marks.join(" ") || "changed"}`];
    });
    console.error(
      `${name}: the redaction would still change the recording (${at.join("; ")}); mask what it found and take it again`,
    );
    process.exit(1);
  }
  files[`${name}.jsonl`] = file;
}
// A scenario no engine can be made to show on demand (an event of a kind kodel does not know) is written by hand,
// named in `hand_written` of meta.json, and kept across a new recording of the same version.
const previous = (() => {
  try {
    return JSON.parse(readFileSync(join(out, "meta.json"), "utf8"));
  } catch {
    return {};
  }
})();
const kept = (Array.isArray(previous.hand_written) ? previous.hand_written : []).filter(
  (name) =>
    typeof name === "string" && !(name in scenarios) && existsSync(join(out, `${name}.jsonl`)),
);
const keptText = Object.fromEntries(
  kept.map((name) => [name, readFileSync(join(out, `${name}.jsonl`), "utf8")]),
);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text);
for (const [name, text] of Object.entries(keptText))
  writeFileSync(join(out, `${name}.jsonl`), text);
writeFileSync(
  join(out, "meta.json"),
  `${JSON.stringify(
    {
      engine,
      version,
      taken: new Date().toISOString().slice(0, 10),
      source: "recorded with scripts/take-engine-stream.mjs",
      format:
        engine === "codex" ? CODEX_FORMAT : engine === "opencode" ? OPENCODE_FORMAT : CLAUDE_FORMAT,
      scenarios: [...Object.keys(scenarios), ...kept].sort(),
      ...(kept.length > 0 ? { hand_written: kept.sort() } : {}),
    },
    null,
    2,
  )}\n`,
);
// Lint checks the committed fixtures, and Biome lays short arrays out on one line.
spawnSync("bunx", ["biome", "format", "--write", join(out, "meta.json")], { stdio: "ignore" });
console.log(`wrote ${out} (${Object.keys(scenarios).join(", ")})`);
process.exit(0);
