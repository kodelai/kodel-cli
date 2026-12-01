/**
 * The scripted fake `claude` that speaks stream-json (TASK-FHXB): its probes, a turn read from its input, and a run
 * driven to its gate through the real kodel server of its `--mcp-config` (from source), as the e2e tests of the
 * launcher use it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type FakeClaudeStreamOptions, writeFakeClaudeStream } from "../src";

const REPO = resolve(import.meta.dir, "..", "..", "..");
const MAIN = join(REPO, "packages", "cli", "src", "main.ts");
const UUID = "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c";

const made: string[] = [];
const folder = (prefix = "kodel-fake-claude-"): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hasNode = spawnSync("node", ["--version"]).status === 0;
const nodeTest = test.skipIf(!hasNode);
if (!hasNode) console.log("skipped: the fake claude runs on node, and node is not on PATH");

/** Starts the fake as an sdk worker, writes `messages` to it one turn at a time, and gives back what it wrote. */
async function converse(
  options: Omit<FakeClaudeStreamOptions, "dir">,
  messages: string[],
  extra: { mcpConfig?: string; env?: Record<string, string>; cwd?: string } = {},
) {
  const fake = writeFakeClaudeStream({ dir: folder(), ...options });
  const child = spawn(
    fake.program,
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--session-id",
      UUID,
      "--mcp-config",
      extra.mcpConfig ?? "{}",
      "--permission-mode",
      "dontAsk",
    ],
    {
      cwd: extra.cwd ?? process.cwd(),
      env: { PATH: process.env.PATH ?? "", KODEL_ENGINE: "1", ...extra.env },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const lines: Record<string, unknown>[] = [];
  let rest = "";
  let results = 0;
  let onResult: (() => void) | undefined;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    rest += chunk;
    let at = rest.indexOf("\n");
    while (at >= 0) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        lines.push(event);
        if (event.type === "result") {
          results++;
          onResult?.();
        }
      } catch {
        lines.push({ broken: line });
      }
      at = rest.indexOf("\n");
    }
  });
  const closed = new Promise<number | null>((done) => child.on("close", done));
  for (const [i, text] of messages.entries()) {
    const ended = new Promise<void>((done) => {
      onResult = () => {
        if (results > i) done();
      };
    });
    child.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: UUID })}\n`,
    );
    await ended;
  }
  child.stdin.end();
  const code = await closed;
  return { fake, lines, code };
}

describe("fhxb the scripted fake claude of stream-json", () => {
  nodeTest("fhxb_fake_claude_stream_answers_the_probes_and_plays_a_turn", async () => {
    const fake = writeFakeClaudeStream({ dir: folder(), version: "99.0.0" });
    const version = spawnSync(fake.program, ["--version"], { encoding: "utf8" });
    expect(version.stdout).toBe("99.0.0 (Claude Code)\n");
    const auth = spawnSync(fake.program, ["auth", "status", "--json"], { encoding: "utf8" });
    expect(JSON.parse(auth.stdout)).toMatchObject({ loggedIn: true });
    // Started without the sdk flags it refuses.
    expect(spawnSync(fake.program, ["-p", "hello"], { encoding: "utf8" }).status).toBe(2);

    const {
      lines,
      code,
      fake: played,
    } = await converse(
      {
        turns: [
          {
            steps: [
              { say: "hello there" },
              { tool: "Bash", input: { command: "true" }, output: "ok" },
              { kodel: "pipeline_next_step", args: { run_id: "$RUN" }, parent: true },
              { limits: 0.5 },
            ],
          },
        ],
      },
      ["Kodel run r_0abc123def_x1y2 exists"],
    );
    expect(code).toBe(0);
    expect(
      lines.map((l) => (l.type === "system" ? `system/${String(l.subtype)}` : l.type)),
    ).toEqual([
      "system/init",
      "stream_event",
      "stream_event",
      "assistant",
      "assistant",
      "user",
      "assistant",
      "assistant",
      "user",
      "user",
      "rate_limit_event",
      "result",
    ]);
    // The subagent's call names its parent; the run id came from the message.
    const kodel = played.events().find((e) => e.event === "kodel");
    expect(kodel).toMatchObject({
      name: "pipeline_next_step",
      args: { run_id: "r_0abc123def_x1y2" },
    });
    expect(kodel?.parent).toMatch(/^toolu_/);
    expect(played.starts()).toEqual([
      expect.objectContaining({
        session: UUID,
        resumed: false,
        permissionMode: "dontAsk",
        engine: "1",
      }),
    ]);
  });

  test("fhxb_fake_claude_stream_drives_a_real_run_to_its_gate", async () => {
    if (!hasNode) return;
    const root = folder("kodel-fake-claude-project-");
    const state = folder("kodel-fake-claude-state-");
    const git = (...args: string[]) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    mkdirSync(join(root, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(
      join(root, ".kodel", "pipelines", "demo.yaml"),
      [
        "name: demo",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write greeting.txt",
        "  - slug: review",
        "    kind: human",
        "    prompt: fine?",
        "edges:",
        "  - { from: write, to: review }",
        "  - { from: review, to: write, when: rejected }",
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
    const mcpConfig = JSON.stringify({
      mcpServers: {
        kodel: {
          command: process.execPath,
          args: [MAIN, "--root", root, "mcp"],
          env: { KODEL_STATE_DIR: state },
        },
      },
    });
    const { fake, code } = await converse(
      {
        mcp: true,
        turns: [
          {
            steps: [
              {
                kodel: "pipeline_start",
                args: { pipeline: "demo", task: "greet", title: "greet" },
              },
            ],
          },
        ],
        rest: { steps: [{ drive: true, do: "printf hello > greeting.txt" }] },
      },
      ["start a run"],
      { mcpConfig, cwd: root },
    );
    expect(code).toBe(0);
    const started = fake.events().find((e) => e.event === "kodel") as
      | { answer: { run_id?: string } }
      | undefined;
    const runId = started?.answer.run_id;
    expect(runId).toMatch(/^r_/);

    // A second process (a resume would be one), told of the run as the holder tells it: it drives the run to
    // its gate, doing the step for real, and stops there.
    const driven = await converse(
      { mcp: true, rest: { steps: [{ drive: true, do: "printf hello > greeting.txt" }] } },
      [`Kodel run ${runId}: go on.`],
      { mcpConfig, cwd: root },
    );
    expect(driven.code).toBe(0);
    const calls = driven.fake
      .events()
      .filter((e) => e.event === "kodel")
      .map(
        (e) =>
          `${String(e.name)} ${Object.keys(e.answer as object).filter((k) => k !== "ok")[0] ?? ""}`,
      );
    expect(calls[0]).toBe("pipeline_next_step node");
    expect(calls[1]).toMatch(/^pipeline_complete_step /);
    expect(calls.at(-1)).toBe("pipeline_next_step waiting");
    expect(readFileSync(join(root, "greeting.txt"), "utf8")).toBe("hello");
    const said = driven.lines.find(
      (l) => l.type === "assistant" && JSON.stringify(l).includes("is at: waiting"),
    );
    expect(said).toBeDefined();
  }, 60_000);
});
