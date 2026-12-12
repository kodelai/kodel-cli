/**
 * A check of kind agent on the built binary (TASK-F8Y4): engine steps are off in this build, and the reviewer
 * of a check still runs. A fake `claude` on the PATH plays the reviewer and finds a blocker. The step goes back
 * to its author with the finding and its round, the author asks the person a question, the step waits for the
 * answer, and the person's command refuses to answer without a terminal.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = resolve(import.meta.dir, "..", "..");
const ARTIFACT = join(REPO, "packages", "cli", "dist", "kodel.js");
const NODE =
  spawnSync("node", ["--version"], { encoding: "utf8" }).status === 0 ? "node" : process.execPath;

async function sdk() {
  const require_ = createRequire(join(REPO, "packages", "cli", "package.json"));
  const load = (file: string) =>
    import(pathToFileURL(require_.resolve(`@modelcontextprotocol/sdk/${file}`)).href) as Promise<
      Record<string, unknown>
    >;
  const client = await load("client/index.js");
  const stdio = await load("client/stdio.js");
  return {
    Client: client.Client as new (info: {
      name: string;
      version: string;
    }) => {
      connect(t: unknown): Promise<void>;
      close(): Promise<void>;
      callTool(input: {
        name: string;
        arguments: unknown;
      }): Promise<{ content: { text: string }[] }>;
    },
    StdioClientTransport: stdio.StdioClientTransport as new (options: unknown) => unknown,
  };
}

const PIPELINE = `name: reviewed
nodes:
  - slug: impl
    kind: agent
    prompt: make add add
    checks:
      - kind: agent
        prompt: Review app.js
        columns:
          severity: { enum: [blocker, minor] }
          description: text
        fail_when: { severity: [blocker] }
  - { slug: gate, kind: human, prompt: fine? }
edges:
  - { from: impl, to: gate }
  - { from: gate, to: impl, when: rejected }
`;

/** A `claude` that answers like `claude -p --output-format json`: a blocker the first time, nothing after. */
const FAKE_CLAUDE = `#!/bin/sh
cat > /dev/null
count_file="$KODEL_TEST_DIR/reviews"
n=$(cat "$count_file" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$count_file"
if [ "$n" = "1" ]; then
  printf '%s' '{"type":"result","result":"{\\"completeness\\":\\"complete\\",\\"rows\\":[{\\"severity\\":\\"blocker\\",\\"description\\":\\"add subtracts\\"}]}"}'
else
  printf '%s' '{"type":"result","result":"{\\"completeness\\":\\"complete\\",\\"rows\\":[]}"}'
fi
`;

describe("TASK-F8Y4 a check of kind agent on the built binary", () => {
  beforeAll(() => {
    const built = spawnSync("bun", ["run", "build"], {
      cwd: REPO,
      stdio: "pipe",
      encoding: "utf8",
    });
    if (built.status !== 0) throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
    if (!existsSync(ARTIFACT)) throw new Error(`the build left no ${ARTIFACT}`);
  }, 180_000);

  test("key_reviewer_runs_from_the_built_artifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kodel-agent-check-e2e-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), FAKE_CLAUDE);
    chmodSync(join(bin, "claude"), 0o755);
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".kodel", "pipelines"), { recursive: true });
    writeFileSync(join(repo, ".kodel", "config.yaml"), "version: 1\nworktree: { mode: off }\n");
    writeFileSync(join(repo, ".kodel", "pipelines", "reviewed.yaml"), PIPELINE);
    writeFileSync(join(repo, "app.js"), "const add = (a, b) => a - b;\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("add", "-A");
    git("commit", "-q", "-m", "initial");

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("KODEL_")) env[key] = value;
    }
    env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    env.KODEL_STATE_DIR = join(dir, "state");
    env.KODEL_TEST_DIR = dir;
    env.KODEL_SANDBOX = "none";
    const { Client, StdioClientTransport } = await sdk();
    const transport = new StdioClientTransport({
      command: NODE,
      args: [ARTIFACT, "--root", repo, "mcp"],
      cwd: repo,
      env,
      stderr: "ignore",
    });
    // The client names itself as Claude Code would: the run's reviewer is then claude.
    const client = new Client({ name: "claude-code", version: "0" });
    await client.connect(transport);
    const call = async (name: string, args: unknown) =>
      JSON.parse((await client.callTool({ name, arguments: args })).content[0]?.text ?? "{}");
    try {
      const started = await call("pipeline_start", {
        task: "make add add",
        pipeline: "reviewed",
        title: "add",
      });
      const runId = started.run_id as string;
      expect(runId).toMatch(/^r_/);
      writeFileSync(join(repo, "app.js"), "const add = (a, b) => a - b; // looked\n");
      const first = await call("pipeline_complete_step", {
        run_id: runId,
        node_slug: "impl",
        attempt: 1,
      });
      expect(first.failed_check?.kind).toBe("agent");
      // the author is handed the step again, with the finding and its round
      const again = await call("pipeline_next_step", { run_id: runId, wait_s: 5 });
      expect(again.node?.attempt).toBe(2);
      expect(String(again.node?.reentry_feedback)).toContain("add subtracts");
      expect(String(again.node?.reentry_feedback)).toContain("F1.1");
      expect(again.node?.rounds).toMatchObject({
        check_id: "impl/agent#1",
        round: 1,
        can_stop: true,
      });
      // the author asks; the step waits for the person
      const asked = await call("pipeline_ask", {
        run_id: runId,
        message: "Fix with + or rewrite?",
        questions: [
          {
            id: "Q-1",
            question: "How?",
            options: [
              { id: "A", label: "Use +" },
              { id: "B", label: "Rewrite" },
            ],
            recommendation: "A",
          },
        ],
      });
      expect(asked.next?.waiting?.reason).toBe("question");
      expect(asked.next?.waiting?.how_to_decide?.cli).toBe(`kodel answer ${runId}`);
      const answered = spawnSync(
        NODE,
        [ARTIFACT, "--root", repo, "answer", runId, "--choice", "Q-1=A"],
        {
          cwd: repo,
          env,
          encoding: "utf8",
        },
      );
      // without a terminal the person's command refuses: nothing is answered
      expect(answered.status).not.toBe(0);
      const still = await call("pipeline_next_step", { run_id: runId, node_slug: "impl" });
      expect(still.waiting?.reason).toBe("question");
    } finally {
      await client.close();
    }
  }, 180_000);
});
