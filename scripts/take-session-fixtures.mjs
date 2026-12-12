// Takes the golden fixtures of the session record format from a real holder (run: bun scripts/take-session-fixtures.mjs).
// Everything that identifies a machine, a person or a moment is masked: ids, pids, paths, times, identity values.
//
// The pipes part runs the holder from source. The terminal part (`*-pty.json`) needs a PTY, which Bun cannot host:
// its holder is the built artifact on Node (`bun run build` first), and it is skipped with a printed reason where
// no terminal can be opened (a failure with KODEL_REQUIRE_PTY=1). Only records are read, never the output.
//
// A golden whose content did not change is not rewritten, so taking the terminal part leaves the others as they are.
// `--check` writes nothing: it takes the records again and fails when one differs from its golden.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { frameInput, PipesSessionAdapter } from "../packages/local/src/index.ts";

const check = process.argv.includes("--check");
const required = process.env.KODEL_REQUIRE_PTY === "1";
const entry = new URL("../packages/local/src/session-holder-entry.ts", import.meta.url).pathname;
const artifact = new URL("../packages/cli/dist/kodel.js", import.meta.url).pathname;
const host = new URL("../tests/pty/host.mjs", import.meta.url).pathname;
const out = new URL("../fixtures/session-formats/v2/", import.meta.url).pathname;
const uid = typeof process.getuid === "function" ? process.getuid() : 0;

const temps = [];
const temp = (prefix, under = tmpdir()) => {
  const dir = realpathSync(mkdtempSync(join(under, prefix)));
  temps.push(dir);
  return dir;
};

const maskFor = (adapter, root) => (value) => {
  const text = JSON.stringify(value);
  const masked = text
    // The socket of a terminal session: its folder (the run folder, or `kodel-<uid>` under a temporary root),
    // the id and the hash of the checkout in its name, or the hashed name of a fallback.
    .replace(/"sock":"([^"]*)"/g, (_m, path) => {
      const folder = dirname(path) === adapter.place.runDir ? "/masked/run" : "/masked/tmp/kodel-0";
      const name = /^[0-9a-f]{16}\.sock$/.test(path.slice(dirname(path).length + 1))
        ? "0000000000000000.sock"
        : "a_000000000_0000-00000000.sock";
      return `"sock":"${folder}/${name}"`;
    })
    .replaceAll(adapter.place.dir, "/masked/run")
    .replaceAll(root, "/masked/project")
    .replace(/"a_[0-9a-z]{9}_[0-9a-z]{4}"/g, '"a_000000000_0000"')
    .replace(/"(started|since|at|lastOutputAt|ts)":\d+/g, (_m, k) => `"${k}":1700000000000`)
    .replace(/"pid":\d+/g, '"pid":4242')
    .replace(/"value":"[^"]*"/g, '"value":"MASKED"')
    .replace(/"boot":"[^"]*"/g, '"boot":"MASKED"')
    .replace(/"build":"[^"]*"/g, '"build":"MASKED"')
    .replace(/"machine":"[^"]*"/g, '"machine":"MASKED"')
    // The global ids a host makes (an event's id, the project's uuid) are new every time.
    .replace(
      /"id":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/g,
      '"id":"00000000-0000-7000-8000-000000000000"',
    )
    .replace(/"project":"[0-9a-f-]{36}"/g, '"project":"00000000-0000-7000-8000-000000000001"');
  return JSON.parse(masked);
};

// What differs from one system to the next and says nothing about the format: whether the machine has an id, how a
// process identity is taken there.
const comparable = (value) =>
  JSON.stringify(value, (key, inner) => {
    if (key === "machine" || key === "boot") return undefined;
    if (key === "method") return "MASKED";
    return inner;
  });

const stale = [];
const written = [];
const put = (name, masked) => {
  const file = join(out, name);
  const golden = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  if (golden !== undefined && comparable(golden) === comparable(masked)) return;
  if (check) stale.push(name);
  else {
    writeFileSync(file, `${JSON.stringify(masked, null, 2)}\n`);
    written.push(name);
  }
};
/** A file of JSON lines (the feed of an sdk session): every line masked, compared line by line. */
const putLines = (name, lines) => {
  const file = join(out, name);
  const golden = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l))
    : undefined;
  if (
    golden !== undefined &&
    golden.length === lines.length &&
    golden.every((g, i) => comparable(g) === comparable(lines[i]))
  )
    return;
  if (check) stale.push(name);
  else {
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    written.push(name);
  }
};

async function pipesPart() {
  const base = temp("kdjs-fx-base-");
  const root = temp("kdjs-fx-root-");
  const adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
    pollMs: 50,
  });
  const mask = maskFor(adapter, root);
  const read = (id, file) => JSON.parse(readFileSync(join(adapter.place.dir, id, file), "utf8"));

  const done = await adapter.start({
    argv: ["sh", "-c", "echo hi; exit 0"],
    cwd: root,
    name: "fixture-done",
  });
  await adapter.wait(done.id, { timeoutMs: 15000 });
  put("session.json", mask(read(done.id, "session.json")));
  put("status-exited.json", mask(read(done.id, "status.json")));
  const marker = readdirSync(adapter.place.namesDir)[0];
  put("name.json", mask(JSON.parse(readFileSync(join(adapter.place.namesDir, marker), "utf8"))));

  const live = await adapter.start({ argv: ["sleep", "60"], cwd: root, timeoutMs: 120000 });
  put("status-running.json", mask(read(live.id, "status.json")));
  await adapter.stop(live.id);
  put("status-killed.json", mask(read(live.id, "status.json")));
  put("stop.json", mask(read(live.id, "stop.json")));

  // Who started the session (`startedBy`, at the top level of `session.json`, beside the `spec` whose `origin` means
  // cli or host) and the note on a stop that a manager's server asked for (`via` of the stop record).
  const started = await adapter.start({
    argv: ["sleep", "60"],
    cwd: root,
    timeoutMs: 120000,
    startedBy: { by: "agent", via: "manager" },
  });
  put("session-started.json", mask(read(started.id, "session.json")));
  await adapter.stop(started.id, { via: "manager" });
  put("stop-manager.json", mask(read(started.id, "stop.json")));

  // The `agent` record: written by the starter before `session.json`, once. The conversation id is the starter's
  // choice (a fixed one here); a session that continues another's conversation names it in `resumes`.
  const conversation = "00000000-0000-4000-8000-000000000000";
  const chosen = await adapter.start({
    argv: ["sh", "-c", "exit 0"],
    cwd: root,
    agent: { engine: "claude", session: conversation },
  });
  await adapter.wait(chosen.id, { timeoutMs: 15000 });
  put("agent-chosen.json", mask(read(chosen.id, "agent.json")));
  const resumed = await adapter.start({
    argv: ["sh", "-c", "exit 0"],
    cwd: root,
    agent: { engine: "claude", session: conversation, resumes: chosen.id },
  });
  await adapter.wait(resumed.id, { timeoutMs: 15000 });
  put("agent-resumed.json", mask(read(resumed.id, "agent.json")));

  // The `worker` record of a session a person started by hand with no run: written with the folder, beside `agent.json`.
  const hand = await adapter.start({
    argv: ["sh", "-c", "exit 0"],
    cwd: root,
    name: "kx-w0fixture",
    agent: { engine: "claude", session: conversation },
    worker: {
      task: "TASK-1",
      title: "fix the login timeout",
      branch: "kodel/w0fixture",
      shared: false,
    },
  });
  await adapter.wait(hand.id, { timeoutMs: 15000 });
  put("worker.json", mask(read(hand.id, "worker.json")));

  const { statusRecordSchema } = await import("../packages/pipeline-core/src/index.ts");
  // The tombstone a reader writes when no holder ever answered: the same record, written by a reader.
  put(
    "status-lost.json",
    mask({ v: 2, state: "lost", by: "reader", reason: "no_status", since: 1 }),
  );
  statusRecordSchema.parse(read(done.id, "status.json"));
}

/** Why the terminal part cannot be taken here, or `undefined`. */
function ptyProblem() {
  if (process.platform === "win32") return "terminal sessions are not supported on Windows";
  if (!existsSync(artifact)) return "no built artifact: run `bun run build` first";
  const self = spawnSync("node", [host, artifact, "--selftest"], {
    encoding: "utf8",
    timeout: 20000,
  });
  if (self.status !== 0) {
    return `a terminal cannot be opened here (${(self.stderr || "no answer").trim().split("\n")[0]})`;
  }
  return undefined;
}

async function ptyPart() {
  // A short base: the socket then sits in the run folder, which is the path the golden shows.
  const top = temp("kd-fx-", existsSync("/tmp") ? "/tmp" : tmpdir());
  const base = join(top, "st");
  const root = join(top, "project");
  mkdirSync(root);
  const holder = { exec: "node", args: [artifact, "session-holder", "holder"] };
  let unstarted;
  const adapter = new PipesSessionAdapter({
    base,
    root,
    holder,
    intermediate: { exec: "node", args: [artifact, "session-holder"] },
    // The adapter runs here, under Bun; the holder it starts is Node, which `ptyProblem` has tried.
    ptyProbe: () => ({ ok: true }),
    pollMs: 50,
    testHooks: {
      afterPublish(id) {
        if (unstarted !== "next") return;
        unstarted = id;
        throw new Error("fixture: the holder is started by hand");
      },
    },
  });
  const mask = maskFor(adapter, root);
  const read = (id, file) => JSON.parse(readFileSync(join(adapter.place.dir, id, file), "utf8"));
  const term = { cwd: root, mode: "pty", size: { cols: 100, rows: 30 } };
  try {
    const live = await adapter.start({
      ...term,
      argv: ["sh", "-c", "read line; exit 0"],
      name: "fixture-pty",
      timeoutMs: 120000,
    });
    put("session-pty.json", mask(read(live.id, "session.json")));
    put("status-running-pty.json", mask(read(live.id, "status.json")));
    await adapter.send(live.id, "end");
    await adapter.wait(live.id, { timeoutMs: 15000 });
    put("status-exited-pty.json", mask(read(live.id, "status.json")));

    // A terminal session a person stopped: the final record keeps the child and says why, and names no socket.
    const stopped = await adapter.start({ ...term, argv: ["sh", "-c", "exec sleep 60"] });
    await adapter.stop(stopped.id);
    await adapter.wait(stopped.id, { timeoutMs: 15000 });
    put("status-stopped-pty.json", mask(read(stopped.id, "status.json")));

    // A holder that could not start the terminal's program. The starter removes such a session at once, so this
    // one holder is run by hand on a published folder: the record is the holder's own, only the removal is left out.
    unstarted = "next";
    await adapter.start({ ...term, argv: ["kodel-fixture-no-such-command"] }).catch(() => {});
    const id = unstarted;
    if (id === "next") {
      throw new Error(
        "status-killed-pty.json cannot be taken: the adapter never published the session whose holder is run by hand (its `afterPublish` hook did not run), so there is no folder to run that holder on",
      );
    }
    spawnSync(holder.exec, holder.args, {
      input: frameInput({
        v: 2,
        dir: join(adapter.place.dir, id),
        argv: ["kodel-fixture-no-such-command"],
        cwd: root,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        mode: "pty",
        socket: { runDir: adapter.place.runDir, uid, checkoutKey: adapter.place.key, id },
        graceMs: 5000,
        started: Date.now(),
      }),
      timeout: 20000,
    });
    put("status-killed-pty.json", mask(read(id, "status.json")));
  } finally {
    for (const row of await adapter.list().catch(() => [])) {
      if (row.status.state === "running" || row.status.state === "starting")
        await adapter.stop(row.id).catch(() => {});
    }
  }
}

/**
 * Events a scripted session cannot make: a card a manager of the node shows (`ui.show`, over the channel of its
 * children), the turn its card's note wakes (`origin: wake`, `message.kodel`), and claude's background work with the
 * turn it begins by itself. Recorded once from a real manager session and appended after the feed, numbered on, so
 * that the golden holds every type of the feed.
 */
const MANAGER_TAIL = [
  {
    type: "ui.show",
    turn: 2,
    tool: "show_run",
    uri: "ui://kodel/run",
    args: { run: "r_0mxaxhwbv_3och" },
    snapshot: {
      project: "demo-shop",
      run_id: "r_0mxaxhwbv_3och",
      pipeline: "dev",
      status: "failed",
      total_s: 12,
      work_s: 10,
      waiting_s: 0,
      steps: [{ node: "plan", gate: false, attempts: 1, seconds: 10 }],
      waiting: [],
    },
    at: 1700000000000,
  },
  { type: "turn.started", turn: 3, origin: "wake" },
  {
    type: "message.kodel",
    turn: 3,
    text: "Kodel: from your card, the person approved plan-approval of r_0mxaxhwbv_3och (demo-shop) at 22:13 UTC. Read manager_inbox before you act on anything else it showed.",
  },
  {
    type: "task.started",
    task: "a5c2e8f41b09d7a36",
    kind: "local_agent",
    description: "critic: tests",
  },
  { type: "task.completed", task: "a5c2e8f41b09d7a36", status: "completed" },
  { type: "turn.started", turn: 4, origin: "engine" },
];

/** Why the sdk part cannot be taken here (its holder binds a unix socket), or `undefined`. */
async function sdkProblem() {
  if (process.platform === "win32") return "sdk sessions are not supported on Windows";
  const { createServer } = await import("node:net");
  const dir = temp("kd-fx-probe-", existsSync("/tmp") ? "/tmp" : tmpdir());
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error) => resolve(`a unix socket cannot be bound here (${error.code})`));
    server.listen(join(dir, "p.sock"), () => server.close(() => resolve(undefined)));
  });
}

/**
 * The records and the feed of an sdk session (`mode: sdk`, TASK-FHXB). The holder runs from source with the
 * testkit's entry, which gives it the scripted engine adapter under every engine name: no real engine runs, and
 * the engine's process is `sleep`. Its script makes every event the feed keeps but `log.truncated`.
 */
async function sdkPart() {
  const fakeEntry = new URL("../packages/testkit/src/fake-engine-holder-entry.ts", import.meta.url)
    .pathname;
  const top = temp("kd-fx-", existsSync("/tmp") ? "/tmp" : tmpdir());
  const base = join(top, "st");
  const root = join(top, "project");
  mkdirSync(root);
  const adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: [fakeEntry, "holder"] },
    intermediate: { exec: process.execPath, args: [fakeEntry] },
    pollMs: 50,
  });
  const mask = maskFor(adapter, root);
  const read = (id, file) => JSON.parse(readFileSync(join(adapter.place.dir, id, file), "utf8"));
  const conversation = "00000000-0000-4000-8000-000000000000";
  // A token of the shape the redaction knows, made here so that no secret is in this file.
  const token = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  const script = {
    engineVersion: "1.0.0",
    capabilities: { usageLimits: true, setModel: true, setEffort: true },
    turns: [
      {
        steps: [
          { kind: "kodel", name: "pipeline_next_step", summary: "run r_000000000_0000" },
          { kind: "permission", name: "Bash", detail: "kodel gate approve r_000000000_0000" },
          { kind: "message", text: `The plan is written: ${token} stays out.` },
          {
            kind: "usage",
            windows: [
              { name: "five_hour", used: 0.25, resets_at: 1700018000000 },
              { name: "seven_day", used: 0.1 },
            ],
          },
        ],
        cost: 0.42,
        tokens: { input: 1200, output: 310, cache_read: 800 },
      },
      {
        steps: [
          { kind: "tool", name: "Read", id: "tool_2_0", summary: "plan.md" },
          { kind: "error", message: "the engine went away" },
          { kind: "exit", code: 0 },
        ],
      },
    ],
  };
  const sdkSpec = (over = {}) => ({
    argv: ["sleep", "600"],
    cwd: root,
    mode: "sdk",
    timeoutMs: 120000,
    env: { FAKE_ENGINE_SCRIPT: JSON.stringify(script) },
    agent: { engine: "claude", session: conversation },
    sdk: {
      engine: "claude",
      permissions: "dontAsk",
      model: "opus",
      prompt: "Drive the run",
      session: conversation,
    },
    ...over,
  });
  // The feed appears with the holder's first event: until then there is none.
  const feedOf = (id) =>
    (existsSync(join(adapter.place.dir, id, "events.jsonl"))
      ? readFileSync(join(adapter.place.dir, id, "events.jsonl"), "utf8")
      : ""
    )
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l));
  const turns = async (id, n) => {
    for (let i = 0; i < 200; i++) {
      if (feedOf(id).filter((e) => e.type === "turn.completed").length >= n) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the sdk session ${id} did not finish turn ${n}`);
  };
  try {
    // A session that runs, then a person's message, and the engine ends by itself.
    const live = await adapter.start(sdkSpec({ name: "fixture-sdk" }));
    // read at once: the record names the socket, and no turn event has been written into it yet
    put("session-sdk.json", mask(read(live.id, "session.json")));
    put("status-running-sdk.json", mask(read(live.id, "status.json")));
    await turns(live.id, 1);
    // A person picks another model between the turns: the feed says so.
    await adapter.setModel(live.id, "sonnet");
    for (let i = 0; i < 200 && !feedOf(live.id).some((e) => e.type === "session.model"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    // And how hard it reasons.
    await adapter.setEffort(live.id, "high");
    for (let i = 0; i < 200 && !feedOf(live.id).some((e) => e.type === "session.effort"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await adapter.send(live.id, "go on");
    await adapter.wait(live.id, { timeoutMs: 15000 });
    put("status-exited-sdk.json", mask(read(live.id, "status.json")));
    const feed = feedOf(live.id).map(mask);
    const last = feed.at(-1);
    const tail = MANAGER_TAIL.map((event, i) => ({
      v: last.v,
      id: last.id,
      seq: last.seq + 1 + i,
      ts: last.ts,
      ...event,
    }));
    putLines("events-sdk.jsonl", [...feed, ...tail]);

    // A session a person stopped after its first turn.
    const stopped = await adapter.start(sdkSpec());
    await turns(stopped.id, 1);
    await adapter.stop(stopped.id);
    put("status-stopped-sdk.json", mask(read(stopped.id, "status.json")));

    // An engine that names its conversation itself (as codex does): the holder writes the id once.
    const observed = await adapter.start(
      sdkSpec({
        env: {
          FAKE_ENGINE_SCRIPT: JSON.stringify({
            observed: true,
            nativeId: "thread-00000000",
            readyMs: 200,
          }),
        },
        agent: { engine: "codex" },
        sdk: { engine: "codex", permissions: "dontAsk", prompt: "Drive the run" },
      }),
    );
    await turns(observed.id, 1);
    put("agent-observed.json", mask(read(observed.id, "agent.json")));
  } finally {
    for (const row of await adapter.list().catch(() => [])) {
      if (row.status.state === "running" || row.status.state === "starting")
        await adapter.stop(row.id).catch(() => {});
    }
  }
}

mkdirSync(out, { recursive: true });
let skipped;
let sdkSkipped;
try {
  await pipesPart();
  sdkSkipped = await sdkProblem();
  if (sdkSkipped === undefined) await sdkPart();
  skipped = ptyProblem();
  if (skipped === undefined) await ptyPart();
} finally {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
}

if (sdkSkipped !== undefined) {
  console.log(
    `the sdk part (*-sdk.json, events-sdk.jsonl, agent-observed.json) was skipped: ${sdkSkipped}`,
  );
  if (required) {
    console.error("KODEL_REQUIRE_PTY=1: a skip is a failure");
    process.exit(1);
  }
}
if (skipped !== undefined) {
  console.log(`the terminal part (*-pty.json) was skipped: ${skipped}`);
  if (required) {
    console.error("KODEL_REQUIRE_PTY=1: a skip is a failure");
    process.exit(1);
  }
}
if (check) {
  if (stale.length > 0) {
    console.error(
      `session fixtures differ from what a holder writes now: ${stale.join(", ")} (take them again: bun scripts/take-session-fixtures.mjs)`,
    );
    process.exit(1);
  }
  console.log(`session fixtures match a real holder (${out})`);
} else {
  console.log(
    written.length === 0
      ? `no fixture changed (${out})`
      : `fixtures written to ${out}: ${written.join(", ")}`,
  );
}
