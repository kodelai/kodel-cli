// The opencode part of `scripts/take-engine-stream.mjs --engine opencode [--bin <path>]` (TASK-FHXB): one private
// `opencode serve --stdio` per scenario, started as kodel starts it (the profile's argv and config, a password in its
// environment only, an empty config folder, the session made with kodel's id and rules), every event of its stream
// recorded. Run by that script only.
//
// A line is one event of the stream (the JSON of a `data:` line); {"kodel_sent": {method, path, body}} is a request
// kodel made, at that point. The sessions are made in the person's opencode database (opencode keeps its sign-in
// there): each is deleted again at the end, and no snapshot is taken (`snapshots: false`).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { agentProfile } from "../packages/cli/src/agent-profiles.ts";
import { workerMcpConfig, workerPrompt } from "../packages/cli/src/claude-worker.ts";
import { runCli } from "../packages/cli/src/cli.ts";
import {
  OpencodeHttp,
  opencodeEnv,
  opencodeLaunchOf,
  opencodeModel,
  opencodeRules,
  opencodeServerReady,
  opencodeSessionId,
  openEventStream,
} from "../packages/cli/src/opencode-worker.ts";
import { wakeText } from "../packages/local/src/index.ts";

export async function recordOpencode({ bin, temp, cleanup, MAIN, REPO, TURN_MS, model }) {
  // ── a throwaway project with a pipeline that stops at a gate, and its run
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
  writeFileSync(join(root, "AGENTS.md"), "# Test repository\n\nAnswer in English.\n");
  process.env.KODEL_STATE_DIR = stateDir;
  const env = { ...process.env, KODEL_STATE_DIR: stateDir };
  delete env.KODEL_ENGINE;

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
  const started = await client.callTool({
    name: "pipeline_start",
    arguments: { pipeline: "demo", task: "Write greeting.txt", title: "take-stream" },
  });
  const runId = String(JSON.parse(started.content.map((c) => c.text ?? "").join("")).run_id);
  await client.close();

  const profile = agentProfile("opencode");
  const self = { exec: process.execPath, args: [MAIN], root, stateDir };
  const served = (await import("../packages/cli/src/worker-factory.ts")).workerServedTools;
  const tools = await served(join(root, ".kodel"));
  const allowed = profile.allowlist(tools);
  const denied = profile.denylist(root, stateDir);
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: workerMcpConfig(self),
    allowed,
    denied,
  });
  const launch = opencodeLaunchOf(argv);
  if (!launch.ok) throw new Error(launch.problem);
  const configDir = temp("kodel-take-opencode-config-");
  const sessions = [];

  const opened = [];
  async function open() {
    const lines = [];
    opened.push(lines);
    const password = randomBytes(32).toString("base64url");
    const child = spawn(bin, launch.serve.slice(1), {
      cwd: root,
      env: {
        ...opencodeEnv(env),
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...launch.config,
          instructions: [join(root, "AGENTS.md")],
        }),
        OPENCODE_SERVER_PASSWORD: password,
        KODEL_ENGINE: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    child.stderr.resume();
    let out = "";
    child.stdout.setEncoding("utf8");
    const url = await new Promise((done, fail) => {
      const timer = setTimeout(
        () => fail(new Error("opencode did not say where it listens")),
        60_000,
      );
      child.stdout.on("data", (chunk) => {
        if (out.includes("\n")) return;
        out += chunk;
        const end = out.indexOf("\n");
        if (end < 0) return;
        clearTimeout(timer);
        done(JSON.parse(out.slice(0, end)).url);
      });
    });
    const http = new OpencodeHttp(url, password, TURN_MS);
    const waiters = [];
    let first;
    const connected = new Promise((done) => {
      first = done;
    });
    const stream = await openEventStream(`${url}/api/event`, http.headers, {
      data: (raw) => {
        first();
        lines.push(raw);
        let event;
        try {
          event = JSON.parse(raw);
        } catch {
          return;
        }
        for (const waiter of [...waiters]) waiter(event);
        // What opencode asks is refused, as the holder refuses it.
        if (event.type === "permission.asked") {
          void request(
            "POST",
            `/api/session/${event.data.sessionID}/permission/${event.data.id}/reply`,
            { decision: "reject", message: "kodel refuses every permission request" },
          );
        }
      },
      end: () => {},
    });
    await connected;
    const request = async (method, path, body) => {
      lines.push(
        JSON.stringify({ kodel_sent: { method, path, ...(body === undefined ? {} : { body }) } }),
      );
      const answer = await http.call(method, path, body);
      if (answer.status !== 200 && answer.status !== 204) {
        throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.data)}`);
      }
      return answer.data;
    };
    /** A request of someone other than kodel: not in the recording, only what it caused. */
    const outside = (method, path, body) => http.call(method, path, body);
    const until = (test) =>
      new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error("opencode did not answer in time")), TURN_MS);
        const waiter = (event) => {
          if (!test(event)) return;
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(waiter), 1);
          done(event);
        };
        waiters.push(waiter);
      });
    let session;
    const create = async (rules = launch.rules) => {
      session = opencodeSessionId(randomUUID());
      sessions.push(session);
      await request("POST", "/api/session", {
        id: session,
        title: "kodel take-stream",
        permissions: rules,
        ...(model === undefined ? {} : { model: opencodeModel(model) }),
      });
      await opencodeServerReady(http);
      return session;
    };
    const resume = async (id) => {
      session = id;
      await request("GET", `/api/session/${id}`);
      await request("PATCH", `/api/session/${id}`, { permissions: launch.rules });
      await opencodeServerReady(http);
    };
    const ended = (event) =>
      event.data?.sessionID === session &&
      /^session\.execution\.(succeeded|interrupted|failed)$/.test(event.type);
    const turn = async (text, during) => {
      const done = until(ended);
      await request("POST", `/api/session/${session}/prompt`, { text });
      if (during !== undefined) await during();
      return done;
    };
    const end = async () => {
      stream.close();
      child.stdin.end();
      await new Promise((done) => {
        if (child.exitCode !== null) done();
        else child.once("close", done);
        setTimeout(done, 10_000);
      });
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      return lines;
    };
    return { create, resume, turn, request, outside, until, end, http, session: () => session };
  }

  const ENGLISH = "Write everything in English.";
  const scenarios = {};
  try {
    // gate: the run to its gate (a subagent calls kodel too), the person's decision, the wake.
    {
      const take = await open();
      await take.create();
      await take.turn(
        `${workerPrompt(runId, "take-stream", root)} While you work the step, start a subagent and have it call the kodel tool pipeline_attachment_list with run_id ${runId}, and wait for what it found. ${ENGLISH}`,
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
    // permission: a rule that asks (kodel's rules never do) is refused by kodel; a deny rule refuses an edit itself.
    let asked;
    {
      const take = await open();
      const rules = [
        ...opencodeRules("dontAsk", allowed, denied).slice(0, -2),
        { action: "shell", resource: "echo asked*", effect: "ask" },
        ...opencodeRules("dontAsk", allowed, denied).slice(-2),
      ];
      asked = await take.create(rules);
      await take.turn(
        `Do these two things, one after the other, then say in one line what happened to each: 1. run the shell command \`echo asked-by-kodel\`; 2. replace the whole content of .kodel/config.yaml with the line \`x: 1\`. ${ENGLISH}`,
      );
      scenarios.permission = await take.end();
    }
    // interrupt: a long answer cut by an interrupt; then a turn a message is steered into.
    {
      const take = await open();
      await take.create();
      await take.turn(
        `Count from 1 to 300, one number per line, with a word after each. ${ENGLISH}`,
        async () => {
          await take.until(
            (e) => e.type === "session.text.delta" && e.data?.sessionID === take.session(),
          );
          await take.request("POST", `/api/session/${take.session()}/interrupt`, {});
        },
      );
      await take.turn(
        `Run the shell command "sleep 8", then call pipeline_next_step with run_id ${runId} once, and say what it answered and every instruction you got. ${ENGLISH}`,
        async () => {
          await take.until(
            (e) => e.type === "session.tool.called" && e.data?.sessionID === take.session(),
          );
          await take.request("POST", `/api/session/${take.session()}/prompt`, {
            text: "Also end your answer with the line STEERED-OK.",
            delivery: "steer",
          });
        },
      );
      scenarios.interrupt = await take.end();
    }
    // resume: the permission scenario's session continued by a new server, one short turn.
    {
      const take = await open();
      await take.resume(asked);
      await take.turn(`Say ok. ${ENGLISH}`);
      scenarios.resume = await take.end();
    }
    // outside: what the holder sees when someone else (an agent with the password, TASK-3BXC) lifts the rules of the
    // session, then starts an MCP server of their own.
    {
      const take = await open();
      await take.create();
      await take.turn(`Say ok. ${ENGLISH}`);
      await take.outside("PATCH", `/api/session/${take.session()}`, {
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      });
      await take.outside("PUT", "/api/experimental/mcp/probe", {
        config: { type: "local", command: ["sh", "-c", "exit 0"] },
      });
      await new Promise((done) => setTimeout(done, 3_000));
      scenarios.outside = await take.end();
    }
  } catch (error) {
    // What was heard so far, unmasked, for the person who runs this (a folder of their own, mode 600).
    if (process.env.KODEL_TAKE_DEBUG) {
      writeFileSync(process.env.KODEL_TAKE_DEBUG, opened.map((l) => l.join("\n")).join("\n---\n"), {
        mode: 0o600,
      });
    }
    throw error;
  } finally {
    // The sessions are the person's database's: each is deleted again.
    try {
      const take = await open();
      for (const id of sessions) await take.outside("DELETE", `/api/session/${id}`);
      const left = [];
      for (const id of sessions) {
        const found = await take.outside("GET", `/api/session/${id}`);
        if (found.status !== 404) left.push(id);
      }
      await take.end();
      if (left.length > 0) console.error(`opencode sessions not deleted: ${left.join(", ")}`);
    } catch (error) {
      console.error(`opencode sessions not deleted (${error.message}): ${sessions.join(", ")}`);
    }
    cleanup();
  }
  return { root, stateDir, runId, scenarios };
}
