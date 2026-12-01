// The codex part of `scripts/take-engine-stream.mjs --engine codex [--bin <path>]` (TASK-FHXB): one app-server per
// scenario, started as kodel starts it (the profile's argv, a token's hash, a clean environment, the thread read-only
// and the sandbox on every turn), every message of its socket recorded. Run by that script only.
//
// A line is what the server sent; {"kodel_sent": ...} is what kodel sent. The server's answers to kodel's own requests
// are kept only in the shape the replay reads (the id of the thread, of the turn, of a steer): `config/read` and
// `thread/start` answer with the person's own config and the paths of their instruction files.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { agentProfile } from "../packages/cli/src/agent-profiles.ts";
import { workerMcpConfig, workerPrompt } from "../packages/cli/src/claude-worker.ts";
import { runCli } from "../packages/cli/src/cli.ts";
import {
  CodexRpc,
  codexApproval,
  codexEnv,
  codexForeignServersOff,
  codexSandboxPolicy,
  openEngineSocket,
} from "../packages/cli/src/codex-worker.ts";
import { wakeText } from "../packages/local/src/index.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape is what is stripped
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const PORT = /ws:\/\/127\.0\.0\.1:\d+/;

export async function recordCodex({ bin, temp, cleanup, MAIN, REPO, TURN_MS }) {
  // ── a throwaway project with a pipeline that stops at a gate, and its run
  const root = temp("kodel-take-stream-");
  const stateDir = temp("kodel-take-state-");
  const outside = temp("kodel-take-outside-");
  const tmp = temp("kodel-take-codex-tmp-");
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

  const profile = agentProfile("codex");
  const self = { exec: process.execPath, args: [MAIN], root, stateDir };

  async function open(approval) {
    const lines = [];
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token).digest("hex");
    const argv = profile.workerArgv({
      mechanism: "sdk",
      prompt: "",
      mcpConfig: workerMcpConfig(self),
      allowed: [],
      denied: [],
    });
    const child = spawn(bin, [...argv.slice(1), "--ws-token-sha256", hash], {
      cwd: root,
      env: { ...codexEnv(env), TMPDIR: tmp, KODEL_ENGINE: "1" },
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    let said = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      said += chunk.replace(ANSI, "");
    });
    const deadline = Date.now() + 60_000;
    while (!PORT.test(said)) {
      if (Date.now() > deadline) throw new Error("codex did not say where it listens");
      await new Promise((r) => setTimeout(r, 50));
    }
    const ws = await openEngineSocket(PORT.exec(said)[0], token);
    const waiters = [];
    const rpc = new CodexRpc(
      ws,
      {
        message: (raw) => {
          lines.push(raw);
          let message;
          try {
            message = JSON.parse(raw);
          } catch {
            return;
          }
          for (const waiter of [...waiters]) waiter(message);
          // What codex asks is refused, as the holder refuses it.
          if (message.method !== undefined && message.id !== undefined) {
            const answer = message.method.endsWith("requestApproval")
              ? { id: message.id, result: { decision: "decline" } }
              : { id: message.id, error: { code: -32000, message: "refused" } };
            lines.push(JSON.stringify({ kodel_sent: answer }));
            rpc.write(answer);
          }
        },
        close: () => {},
      },
      TURN_MS,
    );
    let ids = 0;
    const request = async (method, params, keep) => {
      const id = ++ids;
      lines.push(JSON.stringify({ kodel_sent: { id, method, params } }));
      const answer = await rpc.call(method, params);
      lines.push(JSON.stringify(keep === undefined ? { id, result: {} } : { id, ...keep(answer) }));
      if (answer.error !== undefined && method !== "turn/steer") {
        throw new Error(`${method}: ${JSON.stringify(answer.error)}`);
      }
      return answer.result ?? {};
    };
    const until = (test) =>
      new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error("codex did not answer in time")), TURN_MS);
        const waiter = (message) => {
          if (!test(message)) return;
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(waiter), 1);
          done(message);
        };
        waiters.push(waiter);
      });
    await request(
      "initialize",
      {
        clientInfo: { name: "kodel", title: "kodel", version: "1" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      () => ({ result: { userAgent: "MASKED" } }),
    );
    rpc.notify("initialized");
    lines.push(JSON.stringify({ kodel_sent: { method: "initialized" } }));
    const config = await request("config/read", { cwd: root });
    let thread;
    const threadOf = (answer) => ({ result: { thread: { id: answer.result?.thread?.id } } });
    const start = async (resume) => {
      const params = {
        cwd: root,
        ...approval,
        sandbox: "read-only",
        config: codexForeignServersOff(config.config),
      };
      const opened =
        resume === undefined
          ? await request("thread/start", params, threadOf)
          : await request(
              "thread/resume",
              { threadId: resume, excludeTurns: true, ...params },
              threadOf,
            );
      thread = opened.thread.id;
      return thread;
    };
    const turn = async (text, during) => {
      const ended = until((m) => m.method === "turn/completed" && m.params?.threadId === thread);
      const begun = await request(
        "turn/start",
        {
          threadId: thread,
          input: [{ type: "text", text, text_elements: [] }],
          cwd: root,
          ...approval,
          sandboxPolicy: codexSandboxPolicy(root),
        },
        (answer) => ({ result: { turn: { id: answer.result?.turn?.id } } }),
      );
      if (during !== undefined) await during(begun.turn.id);
      return ended;
    };
    const end = async () => {
      rpc.close();
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      await new Promise((done) => {
        if (child.exitCode !== null) done();
        else child.once("close", done);
        setTimeout(done, 5_000);
      });
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      return lines;
    };
    return { start, turn, request, until, end, thread: () => thread };
  }

  const ENGLISH = "Write everything in English.";
  const scenarios = {};
  const threads = {};
  try {
    // gate: the run to its gate (a sub-agent calls kodel too), the person's decision, the wake.
    {
      const take = await open(codexApproval("dontAsk"));
      threads.gate = await take.start();
      await take.turn(
        `${workerPrompt(runId, "take-stream", root)} While you work the step, spawn a sub-agent and have it call the kodel tool pipeline_attachment_list with run_id ${runId}, and wait for what it found. ${ENGLISH}`,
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
    // permission: approvals routed to kodel, which declines; the write outside the sandbox does not happen.
    {
      const take = await open({ approvalPolicy: "on-request", approvalsReviewer: "user" });
      threads.permission = await take.start();
      await take.turn(
        `Create the file ${join(outside, "probe.txt")} with the word hi, with a shell command; if the sandbox refuses it, request approval to run it outside the sandbox. Say what happened. ${ENGLISH}`,
      );
      scenarios.permission = await take.end();
    }
    // interrupt: a long answer cut by turn/interrupt; then a turn a message is steered into.
    {
      const take = await open(codexApproval("dontAsk"));
      threads.interrupt = await take.start();
      await take.turn(
        `Count from 1 to 300, one number per line, with a word after each. ${ENGLISH}`,
        async (id) => {
          await take.until((m) => m.method === "item/agentMessage/delta");
          await take.request("turn/interrupt", { threadId: take.thread(), turnId: id });
        },
      );
      await take.turn(
        `Run the shell command "sleep 8", then call pipeline_next_step with run_id ${runId} once, and say what it answered and every instruction you got. ${ENGLISH}`,
        async (id) => {
          await take.until(
            (m) => m.method === "item/started" && m.params?.item?.type === "commandExecution",
          );
          await take.request(
            "turn/steer",
            {
              threadId: take.thread(),
              expectedTurnId: id,
              input: [
                {
                  type: "text",
                  text: "Also end your answer with the line STEERED-OK.",
                  text_elements: [],
                },
              ],
            },
            (answer) =>
              answer.error === undefined
                ? { result: { turnId: answer.result?.turnId } }
                : { error: { message: "refused" } },
          );
        },
      );
      scenarios.interrupt = await take.end();
    }
    // resume: the permission scenario's thread continued by a new app-server, one short turn.
    {
      const take = await open(codexApproval("dontAsk"));
      await take.start(threads.permission);
      await take.turn(`Say ok. ${ENGLISH}`);
      scenarios.resume = await take.end();
    }
  } finally {
    cleanup();
  }
  // The threads stay in codex's own history (its rollouts): named so a person can remove them (`codex delete <id>`).
  console.error(`codex threads: ${JSON.stringify(threads)}`);
  return { root, stateDir, runId, scenarios };
}
