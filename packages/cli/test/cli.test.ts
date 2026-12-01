import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  insideSessionOf,
  LocalPipelineHost,
  parseWatchLine,
  resolveBase,
  WATCH_GAVE_UP_CODE,
} from "@kodel-ai/local";
import { defaultRegistry, docTopics } from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { plain, runCli } from "../src/cli";
import { INSIDE_SESSION_REFUSAL } from "../src/human-only";
import { SKILLS } from "../src/init/skills";
import type { WorkerLauncher } from "../src/worker-launcher";
import { FakeSessions } from "./fake-sessions";

let dir: string;

// A run of this repository's own pipeline has KODEL_ENGINE=1, and under it `kodel mcp` is a worker (5M9D):
// the servers these tests start are the person's, with every tool.
const { KODEL_ENGINE: _engineMark, ...OUTSIDE_ENGINE } = process.env as Record<string, string>;

/**
 * What the real program says when a person's command runs with no terminal. A test that itself runs
 * inside a kodel agent session (this repository's pipeline) is refused for that reason first, by the
 * process table, which no environment changes.
 */
const noTerminalRefusal = (): string =>
  insideSessionOf(resolveBase(process.env)) === "inside"
    ? INSIDE_SESSION_REFUSAL
    : "for a person at a terminal";

const DEMO = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write a file for {{task}}",
  "  - slug: approve",
  "    kind: human",
  "    prompt: Looks fine?",
  "  - slug: build",
  "    kind: command",
  `    command: node -e "console.log('built')"`,
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: build }",
  "  - { from: approve, to: write, when: rejected }",
  "  - { from: build, to: write, when: failed }",
  "",
].join("\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-cli-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), DEMO);
  // These tests are about the root; the run's own worktree is tested in worktree.test.ts.
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Person {
  interactive?: boolean;
  /** One answer for every question, or one answer per question in turn (the last one repeats). */
  answer?: boolean | boolean[];
  /** The environment the command runs in. */
  environment?: Record<string, string | undefined>;
  /** How often `wait` looks at the run, in milliseconds. */
  pollMs?: number;
  /** Called when `wait` is watching a run that waits. */
  onWatching?: () => void;
  /** In place of `wait`'s pause between two looks. */
  betweenLooks?: () => Promise<void>;
}

/** Run a command as a person at a terminal who says yes, unless told otherwise. */
async function cliAs(person: Person, ...args: string[]) {
  let out = "";
  let err = "";
  const asked: string[] = [];
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: person.interactive ?? true,
    environment: person.environment ?? {},
    ...(person.pollMs === undefined ? {} : { pollMs: person.pollMs }),
    ...(person.onWatching === undefined ? {} : { onWatching: person.onWatching }),
    ...(person.betweenLooks === undefined ? {} : { betweenLooks: person.betweenLooks }),
    select: async () => [],
    confirm: async (question) => {
      asked.push(question);
      const answers = person.answer ?? true;
      if (typeof answers === "boolean") return answers;
      return answers[Math.min(asked.length - 1, answers.length - 1)] ?? true;
    },
  });
  return { code, out, err, asked };
}

const cli = (...args: string[]) => cliAs({}, ...args);

/** A run waiting at the human step, made the way an agent would. */
async function runAtGate() {
  const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const { run } = await host.start({ pipeline: "demo", task: "t", restart: false });
  await run.completeStep("write", 1);
  await run.waitForRest(5_000);
  return run.runId;
}

/** The pipeline file edited under a run: a step it has not reached yet runs another command. */
const editPipeline = () =>
  writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), DEMO.replace("built", "rebuilt"));

describe("a change of the pipeline that waits for a person", () => {
  test("status says so, in the list and for the run", async () => {
    const id = await runAtGate();
    await editPipeline();
    expect((await cli("status")).out).toContain("[pipeline change waiting]");
    const one = await cli("status", id);
    expect(one.out).toContain("waiting:   approve (pipeline_changed)");
    expect(one.out).toContain(
      `pipeline:  a change of the pipeline in .kodel/pipelines/demo.yaml waits for you: kodel pipeline changes apply ${id}`,
    );
  });

  test("gate_and_resume_refuse_while_a_change_is_pending", async () => {
    const id = await runAtGate();
    await editPipeline();
    for (const args of [
      ["gate", "approve", id],
      ["resume", id],
    ]) {
      const result = await cli(...args);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("a change of the pipeline");
      expect(result.err).toContain("--ignore-pending-change");
      expect(result.asked).toEqual([]);
    }
  });

  test("a person who says so decides anyway", async () => {
    const id = await runAtGate();
    await editPipeline();
    const result = await cli("gate", "approve", id, "--ignore-pending-change");
    expect(result.code).toBe(0);
    expect(result.out).toContain(id);
  });

  test("putting the file back lets the decision through", async () => {
    const id = await runAtGate();
    await editPipeline();
    await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), DEMO);
    expect((await cli("gate", "approve", id)).code).toBe(0);
  });
});

describe("pipeline changes", () => {
  const hostOf = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const journalOf = async (id: string) =>
    (await readFile(join(dir, ".kodel", "runs", id, "journal.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  test("the real program, run by an agent's shell with no terminal, refuses to accept, discard or restore", async () => {
    const id = await runAtGate();
    await editPipeline();
    const main = join(import.meta.dir, "../src/main.ts");
    // Run by the engine (as `bun test` is in a pipeline), the program is refused for that reason first.
    const { KODEL_ENGINE: _engine, ...outsideEngine } = process.env;
    for (const sub of ["apply", "discard", "restore"]) {
      const result = await new Promise<{ code: number | null; err: string }>((done) => {
        const child = spawn("bun", [main, "--root", dir, "pipeline", "changes", sub, id], {
          stdio: ["ignore", "pipe", "pipe"],
          env: outsideEngine,
        });
        let err = "";
        child.stderr?.on("data", (d: Buffer) => {
          err += d.toString();
        });
        child.on("close", (code) => done({ code, err }));
      });
      expect(result.code, sub).toBe(1);
      expect(result.err, sub).toContain(noTerminalRefusal());
    }
    expect((await journalOf(id)).some((r) => r.event === "pipeline_accepted")).toBe(false);
    expect((await cli("status", id)).out).toContain("pipeline_changed");
  });

  test("show says what differs, with the command to accept it", async () => {
    const id = await runAtGate();
    expect((await cli("pipeline", "changes", id)).out).toContain("no change of the pipeline waits");
    await editPipeline();
    const shown = await cli("pipeline", "changes", "show", id);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('step "build": work');
    expect(shown.out).toContain("rebuilt");
    expect(shown.out).toContain(`kodel pipeline changes apply ${id}`);
    // the short form is the same
    expect((await cli("pipeline", "changes", id)).out).toBe(shown.out);
  });

  test("apply asks, moves the run to the new version, and journals who and how", async () => {
    const id = await runAtGate();
    await editPipeline();
    const result = await cli("pipeline", "changes", "apply", id, "--reason", "build twice");
    expect(result.code).toBe(0);
    expect(result.asked[0]).toContain("Accept it for run");
    expect(result.asked[0]).toContain("rebuilt");
    expect(result.out).toContain(id);

    expect((await cli("status", id)).out).not.toContain("pipeline:");
    const accepted = (await journalOf(id)).find((r) => r.event === "pipeline_accepted");
    expect(accepted).toMatchObject({
      source: "file",
      reason: "build twice",
      nodes: [{ slug: "build", changes: ["work"] }],
    });
    // the run goes on with the step it was at
    expect((await cli("gate", "approve", id)).code).toBe(0);
  });

  test("a person who does not confirm changes nothing", async () => {
    const id = await runAtGate();
    await editPipeline();
    const result = await cliAs({ answer: false }, "pipeline", "changes", "apply", id);
    expect(result.code).toBe(1);
    expect(result.err).toContain("not confirmed");
    expect((await journalOf(id)).some((r) => r.event === "pipeline_accepted")).toBe(false);
    expect((await cli("status", id)).out).toContain("pipeline_changed");
  });

  test("what is accepted is what was shown", async () => {
    const id = await runAtGate();
    await editPipeline();
    const file = join(dir, ".kodel", "pipelines", "demo.yaml");
    const result = await runCli(["pipeline", "changes", "apply", id], {
      cwd: dir,
      out: () => {},
      err: () => {},
      interactive: true,
      environment: {},
      confirm: async () => {
        await writeFile(file, DEMO.replace("built", "swapped"));
        return true;
      },
      select: async () => [],
    });
    expect(result).toBe(1);
    expect((await journalOf(id)).some((r) => r.event === "pipeline_accepted")).toBe(false);
  });

  test("t40_accept_refused_when_standing_visits_changed", async () => {
    const id = await runAtGate();
    await editPipeline();
    let err = "";
    // While the person reads, the gate is decided elsewhere: the run is back at `write`, and the
    // change (the same text) was shown for another standing of the run.
    const result = await runCli(["pipeline", "changes", "apply", id], {
      cwd: dir,
      out: () => {},
      err: (t) => {
        err += t;
      },
      interactive: true,
      environment: {},
      confirm: async () => {
        const other = await hostOf().open(id);
        const decided = await other?.decideHuman("approve", "rejected", "not yet");
        expect(decided?.ok).toBe(true);
        return true;
      },
      select: async () => [],
    });
    expect(result).toBe(1);
    expect(err).toContain("PIPELINE_CHANGE_REFUSED");
    expect(err).toContain("the run moved on since the change was shown");
    expect((await journalOf(id)).some((r) => r.event === "pipeline_accepted")).toBe(false);
    // looked at again, the same change is taken for the run as it stands now
    const again = await cli("pipeline", "changes", "apply", id);
    expect(again.code).toBe(0);
    expect((await journalOf(id)).some((r) => r.event === "pipeline_accepted")).toBe(true);
    const history = await cli("pipeline", "changes", "history", id);
    expect(history.out).toContain("changed: build (work)");
    expect(history.out).not.toContain("then:");
  });

  test("nothing to accept, or a change that cannot be accepted, is said", async () => {
    const id = await runAtGate();
    const none = await cli("pipeline", "changes", "apply", id);
    expect(none.code).toBe(1);
    expect(none.err).toContain("no change of the pipeline waits");
    await writeFile(
      join(dir, ".kodel", "pipelines", "demo.yaml"),
      DEMO.replace("name: demo", "name: other"),
    );
    const refused = await cli("pipeline", "changes", "apply", id);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("cannot be accepted");
  });

  test("discard drops a proposal, and puts a changed file back", async () => {
    const id = await runAtGate();
    const run = (await hostOf().open(id)) as NonNullable<
      Awaited<ReturnType<LocalPipelineHost["open"]>>
    >;
    await run.proposeChange({ yaml: DEMO.replace("built", "proposed"), summary: "s" });
    expect((await cli("pipeline", "changes", "discard", id)).out).toContain("proposal is dropped");
    expect(await run.pendingChange()).toBeUndefined();

    await editPipeline();
    expect((await cli("pipeline", "changes", "discard", id)).out).toContain("is back as it was");
    expect(await readFile(join(dir, ".kodel", "pipelines", "demo.yaml"), "utf8")).toBe(DEMO);
  });

  test("history lists the versions, and restore writes one back", async () => {
    const id = await runAtGate();
    await editPipeline();
    await cli("pipeline", "changes", "apply", id);
    const history = await cli("pipeline", "changes", "history", id);
    expect(history.out).toContain("started with");
    expect(history.out).toContain("accepted (a change in the file)");
    expect(history.out).toContain("<- now");

    await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), "scribbled\n");
    const restored = await cli("pipeline", "changes", "restore", id);
    expect(restored.code).toBe(0);
    expect(await readFile(join(dir, ".kodel", "pipelines", "demo.yaml"), "utf8")).toBe(
      DEMO.replace("built", "rebuilt"),
    );
  });
});

describe("status", () => {
  test("says so when there are no runs", async () => {
    expect(await cli("status")).toMatchObject({ code: 0, out: "no runs yet\n" });
  });

  test("lists runs, and shows one with where it waits", async () => {
    const id = await runAtGate();
    const list = await cli("status");
    expect(list.out).toContain(id);
    expect(list.out).toContain("demo");
    const [header, row] = list.out.split("\n");
    expect(header).toMatch(/^RUN\s+PIPELINE\s+STATUS\s+AGENT\s+WORKDIR\s+SLUG\s+TASK$/);
    expect(row?.indexOf("demo")).toBe(header?.indexOf("PIPELINE"));
    const bare = await cli("status", "--no-headers");
    expect(bare.out.split("\n").length).toBe(list.out.split("\n").length - 1);
    expect(bare.out).toStartWith(id);
    const one = await cli("status", id);
    expect(one.out).toContain("slug:      t\n");
    expect(row).toMatch(/ - +t +t$/);
    expect(one.out).toContain("waiting:   approve (gate)");
    expect(one.out).toContain("integrity: ok");
  });

  test("fhxb_status_names_the_agent_of_each_run_and_its_state", async () => {
    const id = await runAtGate();
    const sessions = new FakeSessions();
    const status = async () => {
      let out = "";
      const code = await runCli(["status"], {
        cwd: dir,
        out: (t) => {
          out += t;
        },
        err: () => {},
        interactive: true,
        environment: {},
        select: async () => [],
        confirm: async () => true,
        agent: { sessions: async () => sessions },
      });
      expect(code).toBe(0);
      const [header, ...rows] = out.split("\n");
      const column = header?.indexOf("AGENT") ?? -1;
      expect(column).toBeGreaterThan(0);
      const row = rows.find((r) => r.startsWith(id)) ?? "";
      expect(row).toContain("waiting at approve#1 (gate)");
      return row.slice(column);
    };
    // A session that is no run's agent is not named: the run has none, a dash.
    sessions.add({ id: "a_000000003_sh00", name: "sh1", status: { state: "running" } });
    expect(await status()).toMatch(/^- /);
    // The first session of the run ended; the resumed one (`-d<seq>`) is the run's agent now.
    sessions.add({ id: "a_000000001_one0", name: `kw-${id}`, status: { state: "exited" } });
    expect(await status()).toStartWith(`kw-${id} exited `);
    sessions.add({
      id: "a_000000002_two0",
      name: `kw-${id}-d7`,
      mode: "sdk",
      status: { state: "running" },
    });
    expect(await status()).toStartWith(`kw-${id}-d7 running `);
  });

  test("--json lists the runs as an array of objects", async () => {
    const id = await runAtGate();
    const result = await cli("status", "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual([
      {
        runId: id,
        pipeline: "demo",
        status: "running",
        slug: "t",
        task: "t",
        active: [{ node: "approve", attempt: 1, phase: "human" }],
        pauses: [],
      },
    ]);
  });

  test("--json is for the list: with a run id the text of that run is printed", async () => {
    const id = await runAtGate();
    const result = await cli("status", id, "--json");
    expect(result.code).toBe(0);
    expect(result.out).toContain(`run:       ${id}`);
    expect(() => JSON.parse(result.out)).toThrow();
  });

  test("--json with no runs is an empty array", async () => {
    const result = await cli("status", "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual([]);
  });

  test("an unknown run is an error, not a crash", async () => {
    expect(await cli("status", "nope")).toMatchObject({
      code: 1,
      err: 'kodel: there is no run "nope"\n',
    });
  });
});

describe("gate", () => {
  test("approve passes the gate and waits for the engine's work after it", async () => {
    const id = await runAtGate();
    const result = await cli("gate", "approve", id);
    expect(result).toMatchObject({ code: 0 });
    expect(result.out).toContain(`${id}: `);
    // the build command ran in the CLI process before it let go
    const after = await cli("status", id);
    expect(after.out).toContain("write");
    expect(after.out).toContain("approve");
    expect(after.out).toContain("build");
  });

  test("reject needs a reason, and sends the run back with it", async () => {
    const id = await runAtGate();
    expect(await cli("gate", "reject", id)).toMatchObject({ code: 1 });
    expect((await cli("gate", "reject", id, "--reason", "too big")).code).toBe(0);
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const next = await (await host.open(id))?.nextStep();
    expect(next).toMatchObject({ node: { slug: "write", attempt: 2 } });
    expect(JSON.stringify(next)).toContain("too big");
  });

  test("refuses a bad decision word, an unknown run, and a run that waits for nothing", async () => {
    const id = await runAtGate();
    expect((await cli("gate", "maybe", id)).err).toContain('"approve" or "reject"');
    expect((await cli("gate", "approve", "nope")).code).toBe(1);
    await cli("gate", "approve", id);
    const again = await cli("gate", "approve", id);
    expect(again).toMatchObject({ code: 1 });
    expect(again.err).toContain("not waiting for a decision");
  });
});

describe("ack, seal and resume", () => {
  test("a hand-edited state is refused until it is acknowledged", async () => {
    const id = await runAtGate();
    const path = join(dir, ".kodel", "runs", id, "state.json");
    const text = await Bun.file(path).text();
    await writeFile(path, text.replace('"task": "t"', '"task": "t "'));
    expect((await cli("status", id)).out).toContain("integrity: modified");
    expect((await cli("gate", "approve", id)).err).toContain("STATE_MODIFIED_EXTERNALLY");
    expect((await cli("ack", id, "--note", "fixed the task")).out).toContain("accepted");
    expect((await cli("gate", "approve", id)).code).toBe(0);
  });

  test("seal refuses a run that is still going; resume refuses one that is not paused", async () => {
    const id = await runAtGate();
    expect((await cli("seal", id)).code).toBe(1);
    expect((await cli("resume", id)).code).toBe(1);
  });
});

describe("only a person can decide", () => {
  test("without a terminal none of the decision commands runs, and nothing changes", async () => {
    const id = await runAtGate();
    const script = { interactive: false };
    for (const args of [
      ["gate", "approve", id],
      ["gate", "reject", id, "--reason", "no"],
      ["resume", id],
      ["ack", id],
      ["seal", id],
      ["pipeline", "changes", "apply", id],
      ["pipeline", "changes", "discard", id],
      ["pipeline", "changes", "restore", id],
    ]) {
      const result = await cliAs(script, ...args);
      expect(result.code).toBe(1);
      expect(result.err).toContain("for a person at a terminal");
      expect(result.asked).toEqual([]);
    }
    expect((await cli("status", id)).out).toContain("waiting:   approve (gate)");
  });

  test("a person who does not confirm changes nothing", async () => {
    const id = await runAtGate();
    const result = await cliAs({ answer: false }, "gate", "approve", id);
    expect(result).toMatchObject({ code: 1 });
    expect(result.err).toContain("not confirmed");
    expect((await cli("status", id)).out).toContain("waiting:   approve (gate)");
  });

  test("the question names what changed since the run stopped at the gate", async () => {
    const id = await runAtGate();
    await writeFile(join(dir, "sneaked.txt"), "added after the checks\n");
    const result = await cliAs({}, "gate", "approve", id);
    expect(result.asked[0]).toContain("1 file(s) changed since the run stopped here");
    expect(result.asked[0]).toContain("sneaked.txt");
  });

  test("with nothing changed the question is plain", async () => {
    const id = await runAtGate();
    const result = await cliAs({}, "gate", "approve", id);
    expect(result.asked[0]).toBe(`Approve "approve" of run ${id}?`);
  });
});

describe("task_dxn6 the screen that decides is for a person", () => {
  test("task_dxn6_tui_decisions_are_human_only", async () => {
    const id = await runAtGate();
    const noTerminal = await cliAs({ interactive: false }, "tui");
    expect(noTerminal.code).not.toBe(0);
    expect(noTerminal.err).toContain("for a person at a terminal");
    const fromEngine = await cliAs({ environment: { KODEL_ENGINE: "1" } }, "tui");
    expect(fromEngine.code).not.toBe(0);
    expect(fromEngine.err).toContain("will not run from a command the engine runs");
    // and nothing was decided by trying
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    expect((await (await host.open(id))?.state())?.active[0]?.phase).toBe("human");
  });
});

describe("gate_comments: a gate that records the person's comments", () => {
  async function runAtCommentingGate() {
    await writeFile(
      join(dir, ".kodel", "pipelines", "commenting.yaml"),
      DEMO.replace("name: demo", "name: commenting").replace(
        "    prompt: Looks fine?\n",
        "    prompt: Looks fine?\n    results:\n      columns: { place: text, problem: longtext }\n",
      ),
    );
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const { run } = await host.start({ pipeline: "commenting", task: "t", restart: false });
    await run.completeStep("write", 1);
    await run.waitForRest(5_000);
    return { id: run.runId, run };
  }

  test("gate_comments_reject_needs_no_reason_when_comments_were_recorded", async () => {
    const { id, run } = await runAtCommentingGate();
    expect(await cli("gate", "reject", id)).toMatchObject({ code: 1 });
    await run.reportResult("approve", 1, { rows: [{ place: "a.ts", problem: "too big" }] });
    const result = await cliAs({}, "gate", "reject", id);
    expect(result.code).toBe(0);
    expect(result.asked[0]).toContain("1 comment(s) recorded at this step");
    expect(result.asked[0]).toContain("a.ts,too big");
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const next = await (await host.open(id))?.nextStep();
    expect(JSON.stringify(next)).toContain("a.ts,too big");
  });

  test("gate_comments_are_shown_with_what_could_mislead_taken_out", async () => {
    const { id, run } = await runAtCommentingGate();
    await run.reportResult("approve", 1, {
      rows: [{ place: "a.ts", problem: "fine\u001b[2J‮approved" }],
    });
    const result = await cliAs({ answer: false }, "gate", "reject", id);
    expect(result.asked[0]).not.toContain("\u001b");
    expect(result.asked[0]).not.toContain("‮");
  });

  test("gate_comments_are_not_shown_when_approving", async () => {
    const { id, run } = await runAtCommentingGate();
    await run.reportResult("approve", 1, { rows: [{ place: "a.ts", problem: "too big" }] });
    const result = await cliAs({}, "gate", "approve", id);
    expect(result.asked[0]).toBe(`Approve "approve" of run ${id}?`);
  });
});

describe("report", () => {
  test("shows where the time went for the latest run, and for one that is named", async () => {
    const id = await runAtGate();
    const latest = await cli("report");
    expect(latest.code).toBe(0);
    expect(latest.out).toContain(`run ${id}`);
    expect(latest.out.split("\n")[0]).toMatch(/^run \S+ {2}running {2}t {2}t$/);
    expect(latest.out).toContain("waiting for a person");
    expect(latest.out).toContain("write");
    expect(latest.out).toContain("(a person decides)");
    expect(latest.out).toBe((await cli("report", id)).out);
  });

  test("with --json it is the data, for anything that wants to read it", async () => {
    const id = await runAtGate();
    const parsed = JSON.parse((await cli("report", id, "--json")).out);
    expect(parsed).toMatchObject({ runId: id, status: "running", extra_attempts: 0 });
    expect(parsed.nodes.map((n: { node: string }) => n.node)).toEqual(["write", "approve"]);
  });

  test("a rejection and its reason show under what did not pass", async () => {
    const id = await runAtGate();
    await cli("gate", "reject", id, "--reason", "too big");
    const out = (await cli("report", id)).out;
    expect(out).toContain("what did not pass");
    expect(out).toContain("approve #1 rejected: too big");
    expect(out).toContain("1 extra attempt(s)");
  });

  test("it shows what the agent said it did, and which of its calls the engine refused", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const { run } = await host.start({ pipeline: "demo", task: "t", restart: false });
    const mine = (await host.open(run.runId)) as NonNullable<Awaited<ReturnType<typeof host.open>>>;
    await mine.completeStep("write", 9); // not the attempt it is on: refused
    await mine.completeStep("write", 1, "made the file and ran the tests");
    await mine.waitForRest(10_000);
    const text = (await cli("report", run.runId)).out;
    expect(text).toContain("1 call(s) refused");
    expect(text).toContain("what the agent said it did:");
    expect(text).toContain("write #1: made the file and ran the tests");
    expect(text).toContain("calls the engine refused:");
    expect(text).toContain("complete_step write: ATTEMPT_MISMATCH");
    const json = JSON.parse((await cli("report", run.runId, "--json")).out);
    expect(json.refused).toBe(1);
    expect(json.nodes[0].attempts[0].summary).toBe("made the file and ran the tests");
  });

  test("jspb_json_has_checks_and_the_size_says_not_collected_without_a_patch", async () => {
    const id = await runAtGate();
    const parsed = JSON.parse((await cli("report", id, "--json")).out);
    expect(parsed.checks).toEqual([]);
    expect(parsed.task_size).toEqual({ not_collected: true });
    const text = (await cli("report", id)).out;
    expect(text).not.toContain("checks:");
    expect(text).toContain("task size: not_collected");
  });

  test("jspb_the_size_is_read_from_the_runs_patch_when_there_is_one", async () => {
    const id = await runAtGate();
    const changes = join(dir, ".kodel", "runs", id, "changes");
    await mkdir(changes, { recursive: true });
    await writeFile(
      join(changes, "run.patch"),
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n",
    );
    expect((await cli("report", id)).out).toContain("task size: 1 file(s), +2 -1 lines");
    const parsed = JSON.parse((await cli("report", id, "--json")).out);
    expect(parsed.task_size).toMatchObject({ files: 1, added: 2, removed: 1 });
  });

  test("no runs, or an unknown one, is an error and not a crash", async () => {
    expect(await cli("report")).toMatchObject({ code: 1, err: "kodel: there are no runs yet\n" });
    expect((await cli("report", "r_000000009_aaaa")).code).toBe(1);
  });

  test("control characters from the agent cannot get into the report", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    await host.start({ pipeline: "demo", task: "x\u001b[2Jfake", restart: false });
    expect((await cli("report")).out).not.toContain("\u001b");
  });
});

describe("a gate whose record of the files cannot be used", () => {
  /** Make the record of the files at the gate unusable, as `git gc` or a broken repository would. */
  async function spoilGateRecord(id: string, how: "bogus" | "missing") {
    const file = join(dir, ".kodel", "runs", id, "snapshots.json");
    const snapshots = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    const key = Object.keys(snapshots).find((k) => k.startsWith("gate:approve")) as string;
    if (how === "bogus") snapshots[key] = "0".repeat(40);
    else delete snapshots[key];
    await writeFile(file, JSON.stringify(snapshots));
  }

  test("approving says it cannot tell what changed, and needs a second yes", async () => {
    for (const how of ["bogus", "missing"] as const) {
      const id = await runAtGate();
      await spoilGateRecord(id, how);
      const result = await cliAs({ answer: [true, false] }, "gate", "approve", id);
      expect(result.code, how).toBe(1);
      expect(result.asked.length, how).toBe(2);
      expect(result.asked[0], how).toContain("WARNING: the engine cannot tell what changed");
      expect(result.asked[1], how).toContain("could not be checked");
      expect((await cli("status", id)).out, how).toContain("waiting:   approve (gate)");
      await cli("gate", "reject", id, "--reason", "start over"); // leave nothing waiting
      await rm(join(dir, ".kodel"), { recursive: true, force: true });
      await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
      await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), DEMO);
      await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
    }
  });

  test("with both answers yes it goes through, and the warning was shown before", async () => {
    const id = await runAtGate();
    await spoilGateRecord(id, "bogus");
    const result = await cliAs({ answer: true }, "gate", "approve", id);
    expect(result.code).toBe(0);
    expect(result.asked[0]).toContain("WARNING");
    expect(result.asked.length).toBe(2);
  });

  test("rejecting is safe whatever was done, so it asks once, with the warning", async () => {
    const id = await runAtGate();
    await spoilGateRecord(id, "missing");
    const result = await cliAs({}, "gate", "reject", id, "--reason", "no");
    expect(result.code).toBe(0);
    expect(result.asked.length).toBe(1);
    expect(result.asked[0]).toContain("WARNING");
  });

  test("a gate whose files were compared says nothing alarming, and asks once", async () => {
    const id = await runAtGate();
    const result = await cliAs({}, "gate", "approve", id);
    expect(result.code).toBe(0);
    expect(result.asked.length).toBe(1);
    expect(result.asked[0]).not.toContain("WARNING");
  });
});

describe("commands a person runs refuse to run from the engine", () => {
  test("gate, resume, ack and seal are refused whatever the terminal, and ask nothing", async () => {
    const id = await runAtGate();
    const inEngine = { environment: { KODEL_ENGINE: "1" } };
    for (const args of [
      ["gate", "approve", id],
      ["gate", "reject", id, "--reason", "no"],
      ["resume", id],
      ["ack", id],
      ["seal", id],
      ["pipeline", "changes", "apply", id],
      ["pipeline", "changes", "discard", id],
      ["pipeline", "changes", "restore", id],
    ]) {
      const result = await cliAs(inEngine, ...args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.err).toContain("will not run from a command the engine runs");
      expect(result.asked).toEqual([]);
    }
    expect((await cli("status", id)).out).toContain("waiting:   approve (gate)");
  });

  test("looking is still allowed from there", async () => {
    const id = await runAtGate();
    const result = await cliAs({ environment: { KODEL_ENGINE: "1" } }, "status", id);
    expect(result.code).toBe(0);
  });
});

describe("what a person is shown cannot be bent by files an agent can write", () => {
  const evil = `x${String.fromCodePoint(0x1b)}[2Jy${String.fromCodePoint(0x202e)}z${String.fromCodePoint(0x2028)}w${String.fromCodePoint(0x85)}v`;

  test("plain takes out controls, reordering marks and separators, and keeps ordinary text", () => {
    const cleaned = plain(evil);
    for (const code of [0x1b, 0x202e, 0x2028, 0x85]) {
      expect(cleaned.includes(String.fromCodePoint(code)), `U+${code.toString(16)}`).toBe(false);
    }
    expect(cleaned).toBe("x [2Jy z w v");
    expect(plain("файл.txt, 日本語, 🙂")).toBe("файл.txt, 日本語, 🙂");
    expect(plain("a\n\n\tb")).toBe("a b"); // a run of them is one space
  });

  test("an error that repeats what was typed does not carry the escape sequences", async () => {
    const result = await cli("status", evil);
    expect(result.code).toBe(1);
    expect(result.err.includes(String.fromCodePoint(0x1b))).toBe(false);
    expect(result.err.includes(String.fromCodePoint(0x202e))).toBe(false);
  });

  test("a run whose meta.json names another run is not listed, and its text is never shown", async () => {
    const id = await runAtGate();
    const file = join(dir, ".kodel", "runs", id, "meta.json");
    const meta = JSON.parse(await readFile(file, "utf8")) as { runId: string };
    meta.runId = `r_000000000_aaaa${String.fromCodePoint(0x1b)}[2J`;
    await writeFile(file, JSON.stringify(meta));
    const list = await cli("status");
    expect(list.out).toBe("no runs yet\n");
    expect(list.out.includes(String.fromCodePoint(0x1b))).toBe(false);
  });
});

describe("status and report when the files of a run are not as they should be", () => {
  test("a state that names a step that is not there is said to be unreadable, not a crash", async () => {
    const id = await runAtGate();
    const file = join(dir, ".kodel", "runs", id, "state.json");
    const state = JSON.parse(await readFile(file, "utf8")) as { active: { node: string }[] };
    (state.active[0] as { node: string }).node = "ghost";
    await writeFile(file, JSON.stringify(state));
    const result = await cli("status", id);
    expect(result.code).toBe(0);
    expect(result.out).toContain("integrity: modified");
    expect(result.out).toContain("cannot be worked out from this state");
  });

  test("a report says whether the run's files are as kodel left them, and warns when they are not", async () => {
    const id = await runAtGate();
    expect((await cli("report", id)).out).toContain("files: integrity ok, seal open");
    const file = join(dir, ".kodel", "runs", id, "state.json");
    await writeFile(file, (await readFile(file, "utf8")).replace('"task": "t"', '"task": "u"'));
    const text = (await cli("report", id)).out;
    expect(text).toContain("WARNING: the files of this run were changed outside kodel");
    const parsed = JSON.parse((await cli("report", id, "--json")).out);
    expect(parsed).toMatchObject({ integrity: "modified", seal: "open" });
  });
});

describe("what status shows and does", () => {
  test("control characters in an agent's text cannot move the cursor or fake a line", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const { run } = await host.start({
      pipeline: "demo",
      task: "x\u001b[2J\u001b[1;1Hstatus: completed",
      restart: false,
    });
    const list = await cli("status");
    const one = await cli("status", run.runId);
    for (const text of [list.out, one.out]) {
      expect(text).not.toContain("\u001b");
      // the lines of one run: run, slug, task, status, integrity, seal, trail, active
      expect(text.split("\n").filter(Boolean).length).toBeLessThanOrEqual(8);
    }
  });

  test("looking at a run writes nothing", async () => {
    const id = await runAtGate();
    const dirOfRun = join(dir, ".kodel", "runs", id);
    const before = [
      await readFile(join(dirOfRun, "state.json"), "utf8"),
      await readFile(join(dirOfRun, "journal.jsonl"), "utf8"),
    ];
    await cli("status", id);
    await cli("status");
    const after = [
      await readFile(join(dirOfRun, "state.json"), "utf8"),
      await readFile(join(dirOfRun, "journal.jsonl"), "utf8"),
    ];
    expect(after).toEqual(before);
  });
});

describe("mcp over stdio", () => {
  test("a real client sees the tools and can start a run", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, "../src/main.ts"), "--root", dir, "mcp"],
      env: { ...OUTSIDE_ENGINE },
      stderr: "pipe",
    });
    const client = new Client({ name: "agent", version: "0.0.0" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("pipeline_start");
    // The rules of working with a pipeline come with the server, not from a file in the project.
    const instructions = client.getInstructions() ?? "";
    for (const part of ["pipeline_start", "tell_the_person", "wait_s", "pipeline_feedback"]) {
      expect(instructions, part).toContain(part);
    }
    const started = await client.callTool({ name: "pipeline_start", arguments: { task: "t" } });
    const body = JSON.parse(((started.content as { text: string }[])[0] as { text: string }).text);
    expect(body).toMatchObject({ ok: true, next: { node: { slug: "write" } } });
    await client.close();
  });

  test("tNN_the_server_instructions_offer_kodel_wait_unless_the_config_turns_it_off", async () => {
    const instructionsOf = async () => {
      const client = new Client({ name: "agent", version: "0.0.0" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(import.meta.dir, "../src/main.ts"), "--root", dir, "mcp"],
          env: { ...OUTSIDE_ENGINE },
          stderr: "pipe",
        }),
      );
      const text = client.getInstructions() ?? "";
      await client.close();
      return text;
    };
    expect(await instructionsOf()).toContain("kodel wait");
    await writeFile(
      join(dir, ".kodel", "config.yaml"),
      "worktree:\n  mode: off\nagent_hints:\n  wait: false\n",
    );
    const off = await instructionsOf();
    expect(off).not.toContain("kodel wait");
    expect(off).toContain("pipeline_start"); // the rest is as it was
    // A bad value elsewhere in the config does not undo a valid `wait: false`.
    await writeFile(
      join(dir, ".kodel", "config.yaml"),
      "worktree:\n  mode: sideways\nagent_hints:\n  wait: false\n",
    );
    expect(await instructionsOf()).not.toContain("kodel wait");
    // A config that cannot be read leaves the offer in; the server still starts.
    await writeFile(join(dir, ".kodel", "config.yaml"), "agent_hints: [\n");
    expect(await instructionsOf()).toContain("kodel wait");
  });

  test("a server whose agent closed the pipe exits, and does not wait for ever", async () => {
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "../src/main.ts"), "--root", dir, "mcp"],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...OUTSIDE_ENGINE } },
    );
    const exited = new Promise<number | null>((resolve) =>
      child.on("exit", (code) => resolve(code)),
    );
    await new Promise((resolve) => setTimeout(resolve, 800)); // let it start and begin to listen
    child.stdin.end();
    const outcome = await Promise.race([
      exited,
      new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 5_000)),
    ]);
    if (outcome === "still running") child.kill("SIGKILL");
    expect(outcome).toBe(0);
  });

  // The agent's session ends while a command of the pipeline is still going. The server must not
  // leave that command running with nobody to report to: the next session starts it again.
  const orphanCheck = async (script: string, waitMs: number) => {
    {
      const marker = `kodel-orphan-check-${Date.now()}`;
      await writeFile(
        join(dir, ".kodel", "pipelines", "longcmd.yaml"),
        [
          "name: longcmd",
          "nodes:",
          "  - slug: wait",
          "    kind: command",
          `    command: node -e "${script}" ${marker}`,
          "  - slug: after",
          "    kind: command",
          `    command: node -e "process.exit(0)"`,
          "edges:",
          "  - { from: wait, to: after }",
          "  - { from: wait, to: after, when: failed }",
          "  - { from: after, to: wait, when: failed }",
          "",
        ].join("\n"),
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "../src/main.ts"), "--root", dir, "mcp"],
        env: { ...OUTSIDE_ENGINE },
        stderr: "pipe",
      });
      const client = new Client({ name: "agent", version: "0.0.0" });
      await client.connect(transport);
      const started = await client.callTool({
        name: "pipeline_start",
        arguments: { task: "t", pipeline: "longcmd" },
      });
      const running = () =>
        execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" }).includes(marker);
      try {
        expect(running(), `the command never started: ${JSON.stringify(started.content)}`).toBe(
          true,
        );
        await client.close();
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        expect(running(), "the command was left running after the server exited").toBe(false);
      } finally {
        try {
          execFileSync("pkill", ["-f", marker]);
        } catch {
          // none left, which is the point
        }
      }
    }
  };

  test.skipIf(process.platform === "win32")(
    "when the agent goes away, the command the server was running is stopped",
    () => orphanCheck("setTimeout(() => {}, 60000)", 3_500),
    20_000,
  );

  // A command that ignores the polite request to stop is killed after a grace period, and the
  // server has to stay up for that long: exiting at once would leave it running, orphaned.
  test.skipIf(process.platform === "win32")(
    "a command that ignores SIGTERM does not outlive the server either",
    () => orphanCheck("process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)", 5_000),
    20_000,
  );
});

describe("a run in its own worktree", () => {
  async function runInWorktree() {
    const host = new LocalPipelineHost({
      root: dir,
      heartbeatMs: 0,
      worktree: { mode: "auto", dir: ".kodel/worktrees" },
    });
    const { run, workdir } = await host.start({ pipeline: "demo", task: "wt", restart: false });
    return { id: run.runId, workdir: workdir?.path ?? "", branch: workdir?.branch ?? "" };
  }

  test("tNN_status_and_report_show_where_the_run_works", async () => {
    const { id, workdir, branch } = await runInWorktree();
    expect((await cli("status")).out).toContain(workdir);
    const one = (await cli("status", id)).out;
    expect(one).toContain(`workdir:   ${workdir}`);
    expect(one).toContain(`branch:    ${branch}`);
    expect(JSON.parse((await cli("status", "--json")).out)[0].workdir).toBe(workdir);
    expect((await cli("report", id)).out).toContain(`workdir: ${workdir}`);
    expect(JSON.parse((await cli("report", id, "--json")).out).workdir).toBe(workdir);
  });

  test("tNN_a_gate_reads_the_workdir_from_the_run_and_shows_what_changed_there", async () => {
    const { id, workdir } = await runInWorktree();
    await writeFile(join(workdir, "out.txt"), "hi\n");
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const run = await host.open(id);
    await run?.completeStep("write", 1);
    await run?.waitForRest(5_000);
    await writeFile(join(workdir, "after.txt"), "later\n");
    await writeFile(join(dir, "in-the-root.txt"), "not this\n");

    const result = await cli("gate", "approve", id);
    expect(result.code).toBe(0);
    expect(result.asked[0]).toContain("after.txt");
    expect(result.asked[0]).not.toContain("in-the-root.txt");
  });

  test("tNN_a_gate_whose_worktree_is_gone_cannot_tell_what_changed_and_says_so", async () => {
    const { id, workdir } = await runInWorktree();
    await writeFile(join(workdir, "out.txt"), "hi\n");
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const run = await host.open(id);
    await run?.completeStep("write", 1);
    await run?.waitForRest(5_000);
    execFileSync("git", ["worktree", "remove", "--force", workdir], { cwd: dir, stdio: "ignore" });

    const result = await cli("gate", "approve", id);
    expect(result.asked[0]).toContain("WARNING");
    expect(result.asked[0]).toContain("WORKDIR_MISSING");
    expect(result.asked.length).toBe(2); // approving needs one more yes
  });
});

describe("pipeline proposals", () => {
  const hostOf = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const FRESH = [
    "name: fresh",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: do it",
    "  - slug: go",
    "    kind: command",
    "    command: make all",
    "edges:",
    "  - { from: write, to: go }",
    "  - { from: go, to: write, when: failed }",
    "",
  ].join("\n");
  const propose = (yaml: string) => hostOf().proposePipeline({ yaml, summary: "to try it" });
  const written = (name: string) => join(dir, ".kodel", "pipelines", `${name}.yaml`);

  test("tNN_show_lists_what_waits_and_prints_the_whole_pipeline_with_its_commands", async () => {
    expect((await cli("pipeline", "proposals")).out).toContain("no pipeline proposal waits");
    await propose(FRESH);
    await propose(DEMO.replace("built", "rebuilt"));
    const list = await cli("pipeline", "proposals");
    expect(list.out).toContain("fresh  new  to try it");
    expect(list.out).toContain("demo  change  to try it");

    const fresh = (await cli("pipeline", "proposals", "show", "fresh")).out;
    expect(fresh).toContain('The agent proposed a new pipeline, "fresh".');
    expect(fresh).toContain('step "go": make all');
    expect(fresh).not.toContain("[new]"); // nothing to compare with
    expect(fresh).toContain("  | name: fresh");
    expect(fresh).toContain("kodel pipeline proposals apply fresh");

    const change = (await cli("pipeline", "proposals", "show", "demo")).out;
    expect(change).toContain('another version of the pipeline "demo"');
    expect(change).toContain("What differs, per step:");
    expect(change).toContain('step "build": work');
    expect(change).toContain('[new] step "build": node -e');
    expect(change).not.toContain("What happens when you accept"); // there is no run to redo anything in
  });

  test("tNN_apply_writes_the_file_after_a_yes_and_nothing_after_a_no", async () => {
    await propose(FRESH);
    const no = await cliAs({ answer: false }, "pipeline", "proposals", "apply", "fresh");
    expect(no.code).toBe(1);
    expect(no.err).toContain("not confirmed");
    await expect(readFile(written("fresh"), "utf8")).rejects.toThrow();

    const yes = await cli("pipeline", "proposals", "apply", "fresh");
    expect(yes.code).toBe(0);
    expect(yes.asked[0]).toContain("make all"); // the question shows the commands
    expect(await readFile(written("fresh"), "utf8")).toBe(FRESH);
    expect((await cli("pipeline", "proposals")).out).toContain("no pipeline proposal waits");
  });

  test("tNN_what_is_accepted_is_what_was_shown", async () => {
    await propose(FRESH);
    const result = await runCli(["pipeline", "proposals", "apply", "fresh"], {
      cwd: dir,
      out: () => {},
      err: () => {},
      interactive: true,
      environment: {},
      confirm: async () => {
        await propose(FRESH.replace("make all", "rm -rf x"));
        return true;
      },
      select: async () => [],
    });
    expect(result).toBe(1);
    await expect(readFile(written("fresh"), "utf8")).rejects.toThrow();
  });

  test("tNN_apply_refuses_a_proposal_that_cannot_be_taken_any_more", async () => {
    await propose(DEMO.replace("built", "rebuilt"));
    await writeFile(written("demo"), `# edited\n${DEMO}`);
    const result = await cli("pipeline", "proposals", "apply", "demo");
    expect(result.code).toBe(1);
    expect(result.err).toContain("changed after this was proposed");
    expect(await readFile(written("demo"), "utf8")).toBe(`# edited\n${DEMO}`);
  });

  test("tNN_a_record_that_cannot_be_read_says_how_to_drop_it_and_is_dropped", async () => {
    await mkdir(join(dir, ".kodel", "proposals"), { recursive: true });
    await writeFile(join(dir, ".kodel", "proposals", "broken.json"), '{"v": 1}');
    const shown = await cli("pipeline", "proposals", "show", "broken");
    expect(shown.code).toBe(1);
    expect(shown.err).toContain("kodel pipeline proposals discard broken");
    await propose(FRESH);
    await writeFile(
      join(dir, ".kodel", "proposals", "fresh.json"),
      JSON.stringify({
        v: 1,
        name: "fresh",
        kind: "new",
        yaml: "name: [",
        summary: "s",
        proposed_at: 1,
      }),
    );
    const refused = await cli("pipeline", "proposals", "apply", "fresh");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("cannot be accepted");
    expect((await cli("pipeline", "proposals", "discard", "broken")).code).toBe(0);
    expect((await cli("pipeline", "proposals", "discard", "fresh")).code).toBe(0);
    expect(await hostOf().hasPipelineProposal("broken")).toBe(false);
    expect(await hostOf().hasPipelineProposal("fresh")).toBe(false);
  });

  test("tNN_discard_drops_the_proposal", async () => {
    await propose(FRESH);
    expect((await cli("pipeline", "proposals", "discard", "fresh")).code).toBe(0);
    expect(await hostOf().pipelineProposals()).toEqual([]);
  });

  test("tNN_inside_an_engine_command_or_without_a_terminal_it_refuses", async () => {
    await propose(FRESH);
    for (const sub of ["apply", "discard"]) {
      const inEngine = await cliAs(
        { environment: { KODEL_ENGINE: "1" } },
        "pipeline",
        "proposals",
        sub,
        "fresh",
      );
      expect(inEngine.code, sub).toBe(1);
      expect(inEngine.err).toContain("command the engine runs");
      const noTerminal = await cliAs({ interactive: false }, "pipeline", "proposals", sub, "fresh");
      expect(noTerminal.code, sub).toBe(1);
      expect(noTerminal.err).toContain("for a person at a terminal");
    }
    expect(await hostOf().pipelineProposals()).toHaveLength(1);
    await expect(readFile(written("fresh"), "utf8")).rejects.toThrow();
  });

  test("tNN_the_real_program_with_no_terminal_refuses_to_accept_or_drop_a_proposal", async () => {
    await propose(FRESH);
    const main = join(import.meta.dir, "../src/main.ts");
    const { KODEL_ENGINE: _engine, ...outsideEngine } = process.env;
    for (const sub of ["apply", "discard"]) {
      const result = await new Promise<{ code: number | null; err: string }>((done) => {
        const child = spawn("bun", [main, "--root", dir, "pipeline", "proposals", sub, "fresh"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: outsideEngine,
        });
        let err = "";
        child.stderr?.on("data", (d: Buffer) => {
          err += d.toString();
        });
        child.on("close", (code) => done({ code, err }));
      });
      expect(result.code, sub).toBe(1);
      expect(result.err, sub).toContain(noTerminalRefusal());
    }
    expect(await hostOf().pipelineProposals()).toHaveLength(1);
  });
});

describe("wait", () => {
  const LINE = (id: string, what: string) => `${id}: ${what}. Call pipeline_next_step.\n`;
  const hostOf = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const FAST = { pollMs: 20 };

  /** A command that is going: whether it is done, and when it is watching (or has already ended). */
  function started(person: Person, ...args: string[]) {
    let done = false;
    let watching: () => void = () => {};
    const isWatching = new Promise<void>((resolve) => {
      watching = resolve;
    });
    const result = cliAs({ ...person, onWatching: watching }, ...args).then((r) => {
      done = true;
      return r;
    });
    return {
      result,
      isDone: () => done,
      /** Resolves once it is watching, so a decision made after it is one it can see. */
      ready: () => Promise.race([isWatching, result]),
    };
  }

  test("tNN_wait_returns_at_once_for_a_run_that_does_not_wait", async () => {
    const id = await runAtGate();
    await cli("gate", "approve", id);
    const result = await cliAs(FAST, "wait", id);
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      `${id}: not waiting for a person (completed). Call pipeline_next_step.\n`,
    );
  });

  test("tNN_wait_stays_at_a_gate_and_reports_the_approval", async () => {
    const id = await runAtGate();
    const wait = started(FAST, "wait", id);
    await Bun.sleep(250);
    expect(wait.isDone()).toBe(false);
    expect((await cli("gate", "approve", id)).code).toBe(0);
    const result = await wait.result;
    expect(result.code).toBe(0);
    expect(result.out).toBe(LINE(id, 'approved at "approve"'));
  });

  test("tNN_wait_reports_a_rejection_without_the_reason_and_on_one_line", async () => {
    const id = await runAtGate();
    const wait = started(FAST, "wait", id);
    await wait.ready();
    await cli("gate", "reject", id, "--reason", "secret\u001b[31m reason");
    const result = await wait.result;
    expect(result.out).toBe(LINE(id, 'rejected at "approve"'));
    expect(result.out.trim().split("\n")).toHaveLength(1);
  });

  test("tNN_wait_ends_when_the_run_waits_somewhere_new_not_only_when_it_stops_waiting", async () => {
    const id = await runAtGate();
    // Slow rounds: the rejection and the next gate are both there before wait looks again.
    const wait = started({ pollMs: 1500 }, "wait", id);
    await wait.ready();
    await cli("gate", "reject", id, "--reason", "again");
    const run = await hostOf().open(id);
    await run?.completeStep("write", 2);
    await run?.waitForRest(5_000);
    const result = await wait.result;
    expect(result.out).toBe(LINE(id, 'rejected at "approve"'));
    // And a new wait is a new wait: it stays until that gate is decided.
    const again = started(FAST, "wait", id);
    await Bun.sleep(250);
    expect(again.isDone()).toBe(false);
    await cli("gate", "approve", id);
    expect((await again.result).out).toBe(LINE(id, 'approved at "approve"'));
  });

  test("tNN_wait_reports_that_a_change_of_the_pipeline_was_accepted", async () => {
    const id = await runAtGate();
    await editPipeline();
    const wait = started(FAST, "wait", id);
    await Bun.sleep(250);
    expect(wait.isDone()).toBe(false);
    expect((await cli("pipeline", "changes", "apply", id)).code).toBe(0);
    expect((await wait.result).out).toBe(LINE(id, "change accepted"));
  });

  test("tNN_wait_reports_that_a_paused_run_was_resumed", async () => {
    await writeFile(
      join(dir, ".kodel", "pipelines", "stuck.yaml"),
      [
        "name: stuck",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write it",
        "  - slug: build",
        "    kind: command",
        `    command: node -e "process.exit(1)"`,
        "edges:",
        "  - { from: write, to: build }",
        "  - { from: build, to: write, when: failed }",
        "",
      ].join("\n"),
    );
    const { run } = await hostOf().start({ pipeline: "stuck", task: "t", restart: false });
    for (let i = 1; i <= 10 && (await run.state()).status !== "paused"; i++) {
      await run.completeStep("write", i);
      await run.waitForRest(5_000);
    }
    expect((await run.state()).status).toBe("paused");
    const wait = started(FAST, "wait", run.runId);
    await Bun.sleep(250);
    expect(wait.isDone()).toBe(false);
    await cli("resume", run.runId);
    expect((await wait.result).out).toBe(LINE(run.runId, "resumed"));
  });

  test("t40_wait_ends_when_a_run_is_resumed_and_pauses_again_at_the_same_step", async () => {
    await writeFile(
      join(dir, ".kodel", "pipelines", "stuck.yaml"),
      [
        "name: stuck",
        "nodes:",
        "  - slug: write",
        "    kind: agent",
        "    prompt: write it",
        "  - slug: build",
        "    kind: command",
        `    command: node -e "process.exit(1)"`,
        "edges:",
        "  - { from: write, to: build }",
        "  - { from: build, to: write, when: failed }",
        "",
      ].join("\n"),
    );
    const { run } = await hostOf().start({ pipeline: "stuck", task: "t", restart: false });
    const toPause = async () => {
      for (let i = 0; i < 10 && (await run.state()).status !== "paused"; i++) {
        const attempt = (await run.state()).active.find((v) => v.node === "write")?.attempt ?? 1;
        await run.completeStep("write", attempt);
        await run.waitForRest(5_000);
      }
      expect((await run.state()).status).toBe("paused");
    };
    await toPause();
    const before = JSON.stringify((await run.state()).pauses);
    // wait looks again only when the test lets it: the resume and the pause after it both happen
    // before its second look, so the state it sees is the one it saw first
    let looked = 0;
    let letLook: () => void = () => {};
    const mayLook = new Promise<void>((resolve) => {
      letLook = resolve;
    });
    const wait = started(
      {
        betweenLooks: () => {
          looked += 1;
          return mayLook;
        },
      },
      "wait",
      run.runId,
      "--timeout",
      "60",
    );
    await wait.ready();
    await cli("resume", run.runId);
    await toPause();
    expect(JSON.stringify((await run.state()).pauses)).toBe(before);
    // it is still before its second look: nothing it could have seen differs from the first
    expect(looked).toBe(1);
    expect(wait.isDone()).toBe(false);
    letLook();
    expect((await wait.result).out).toBe(LINE(run.runId, "resumed"));
  }, 30_000);

  test("tNN_wait_still_names_the_decision_when_the_journal_is_written_after_the_state", async () => {
    const id = await runAtGate();
    const wait = started(FAST, "wait", id);
    await wait.ready();
    // The state is written first and the journal a moment later: wait may look in between.
    const run = await hostOf().open(id);
    const { store } = (
      run as unknown as {
        host: { store: { appendJournal(runId: string, records: unknown[]): Promise<void> } };
      }
    ).host;
    const append = store.appendJournal.bind(store);
    store.appendJournal = async (runId, records) => {
      await Bun.sleep(400);
      return append(runId, records);
    };
    expect((await run?.decideHuman("approve", "approved"))?.ok).toBe(true);
    expect((await wait.result).out).toBe(LINE(id, 'approved at "approve"'));
  });

  test("tNN_wait_says_so_when_the_run_waits_for_something_else_and_nobody_decided", async () => {
    const id = await runAtGate();
    const wait = started(FAST, "wait", id);
    await wait.ready();
    await editPipeline(); // the gate now waits behind a change of the pipeline
    const result = await wait.result;
    expect(result.out).toBe(
      `${id}: no decision, but the run now waits at "approve" (pipeline_changed). Call pipeline_next_step.\n`,
    );
  });

  test("tNN_wait_gives_up_after_its_timeout_with_exit_code_2_and_writes_nothing", async () => {
    const id = await runAtGate();
    const files = ["state.json", "journal.jsonl"].map((f) => join(dir, ".kodel", "runs", id, f));
    const before = await Promise.all(files.map((f) => readFile(f, "utf8")));
    // Nothing that a person has: no terminal, and inside a command the engine runs.
    const result = await cliAs(
      { ...FAST, interactive: false, environment: { KODEL_ENGINE: "1" } },
      "wait",
      id,
      "--timeout",
      "1",
    );
    expect(result.code).toBe(2);
    expect(result.out).toBe(
      `${id}: still waiting at "approve" (gate), nothing was decided in 1s. Not watching any more.\n`,
    );
    expect(await Promise.all(files.map((f) => readFile(f, "utf8")))).toEqual(before);
  });

  test("tNN_a_decision_before_the_timeout_wins", async () => {
    const quick = await runAtGate();
    const early = started(FAST, "wait", quick, "--timeout", "30");
    await early.ready();
    await cli("gate", "approve", quick);
    const result = await early.result;
    expect(result.code).toBe(0);
    expect(result.out).toBe(LINE(quick, 'approved at "approve"'));
  });

  test("tNN_timeout_0_is_not_a_limit", async () => {
    const id = await runAtGate();
    const wait = started(FAST, "wait", id, "--timeout", "0");
    await Bun.sleep(1500); // longer than the shortest limit would have allowed
    expect(wait.isDone()).toBe(false);
    await cli("gate", "approve", id);
    expect((await wait.result).code).toBe(0);
  });

  test("tNN_a_bad_timeout_is_refused_and_the_default_is_eight_hours", async () => {
    const id = await runAtGate();
    for (const bad of ["-1", "1.5", "abc", "", "1e3"]) {
      const result = await cliAs(FAST, "wait", id, `--timeout=${bad}`);
      expect(result.code, bad).toBe(1);
      expect(result.err, bad).toContain("--timeout is a whole number of seconds");
    }
    expect((await cli("wait", "--help")).out).toContain('(default: "28800")');
  });

  test("tNN_wait_on_an_unknown_run_is_an_error", async () => {
    const result = await cliAs(FAST, "wait", "r_000000000_0000");
    expect(result.code).toBe(1);
    expect(result.err).toContain("there is no run");
  });

  test("fhxb_wait_json_reports_outcomes_and_plain_output_is_unchanged", async () => {
    const json = (out: string) => {
      const lines = out.split("\n").filter((l) => l !== "");
      expect(lines).toHaveLength(1);
      // What the holder's watcher reads is exactly what it parses.
      expect(parseWatchLine(out)).toEqual(JSON.parse(lines[0] as string));
      return JSON.parse(lines[0] as string) as Record<string, unknown>;
    };
    // At the gate, nothing decided yet: the watcher gives up with the gave-up code and no decision.
    const id = await runAtGate();
    const gaveUp = await cliAs(FAST, "wait", id, "--json", "--timeout", "1");
    expect(gaveUp.code).toBe(WATCH_GAVE_UP_CODE);
    expect(json(gaveUp.out)).toEqual({ run: id, outcome: "gave_up", run_over: false });

    // Rejected: the run works again and waits for nobody; the rejection is the last decision.
    expect((await cli("gate", "reject", id, "--reason", "again")).code).toBe(0);
    const rejected = json((await cliAs(FAST, "wait", id, "--json")).out);
    expect(rejected).toMatchObject({
      run: id,
      outcome: "not_waiting",
      run_over: false,
      last_decision: { what: 'rejected at "approve"' },
    });
    const run = await hostOf().open(id);
    await run?.completeStep("write", 2);
    await run?.waitForRest(5_000);

    // Decided while it watches: the decision with its line of the journal and its time.
    const wait = started(FAST, "wait", id, "--json");
    await wait.ready();
    expect((await cli("gate", "approve", id)).code).toBe(0);
    const decided = await wait.result;
    expect(decided.code).toBe(0);
    const answer = json(decided.out);
    const record = (await run?.journal())?.filter((r) => r.event === "gate_decided").at(-1);
    expect(answer).toEqual({
      run: id,
      outcome: "decided",
      // the engine's own step after the gate may still run
      run_over: answer.run_over,
      last_decision: { seq: record?.seq, at: record?.ts, what: 'approved at "approve"' },
    });

    // The run is over: not waiting, at once, with the same last decision.
    await run?.waitForRest(5_000);
    const after = await cliAs(FAST, "wait", id, "--json");
    expect(after.code).toBe(0);
    expect(json(after.out)).toEqual({ ...answer, outcome: "not_waiting", run_over: true });

    // Without the flag the line is the one it always was, byte for byte.
    expect((await cliAs(FAST, "wait", id)).out).toBe(
      `${id}: not waiting for a person (completed). Call pipeline_next_step.\n`,
    );
    expect((await cli("wait", "--help")).out).toContain("--json");
  });

  test("tNN_the_real_program_with_no_terminal_reports_a_decision_and_a_timeout", async () => {
    const id = await runAtGate();
    const main = join(import.meta.dir, "../src/main.ts");
    const { KODEL_ENGINE: _engine, ...outsideEngine } = process.env;
    const run = (...extra: string[]) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const child = spawn("bun", [main, "--root", dir, "wait", id, ...extra], {
          stdio: ["ignore", "pipe", "pipe"],
          env: outsideEngine,
        });
        let out = "";
        child.stdout?.on("data", (d: Buffer) => {
          out += d.toString();
        });
        child.on("close", (code) => done({ code, out }));
      });
    const gaveUp = await run("--timeout", "1");
    expect(gaveUp.code).toBe(2);
    expect(gaveUp.out).toContain("still waiting");
    const decided = run();
    await Bun.sleep(1500);
    await cli("gate", "approve", id);
    const result = await decided;
    expect(result.code).toBe(0);
    expect(result.out).toBe(LINE(id, 'approved at "approve"'));
  });
});

describe("a store made from the golden runs of the stored formats", () => {
  const V1 = resolve(
    fileURLToPath(import.meta.url),
    "..",
    "..",
    "..",
    "..",
    "fixtures",
    "formats",
    "v1",
  );
  /** Two finished runs written in run-state format 1, which this kodel reads and writes in that format. */
  const RUNS = ["r_0mviewgvl_i1ig", "r_0mvimyn54_tc9o"];

  let outer: string;
  beforeEach(async () => {
    outer = dir;
    // The directory of the repository has a space in its name on purpose.
    dir = join(await mkdtemp(join(tmpdir(), "kodel formats-")), "a repo");
    for (const id of RUNS) {
      await cp(join(V1, id), join(dir, ".kodel", "runs", id), { recursive: true });
    }
    // A store is a project only with the marker, which the golden runs do not carry; the demo
    // pipeline and a repository let a run of the current format be made beside them.
    await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
    await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), DEMO);
    await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
  });
  afterEach(async () => {
    await rm(join(dir, ".."), { recursive: true, force: true });
    dir = outer;
  });

  /** What a command says about a run of format 1: whatever it says, it is not a refusal of the format. */
  const expectNotFormatRefusal = (result: { code: number; out: string; err: string }) => {
    expect(result.err).not.toContain("run-state format 1");
    expect(result.err).not.toContain("older kodel");
    expect(result.err).not.toContain("modified");
    expect(result.err).not.toContain("TypeError");
  };

  test("t41_status_lists_v1_runs_like_others", async () => {
    const list = await cli("status");
    expect(list.code).toBe(0);
    for (const id of RUNS) expect(list.out).toContain(id);
    expect(list.out.match(/ dev /g)?.length).toBe(2);
    expect(list.out.match(/completed/g)?.length).toBe(2);
    expect(list.out).not.toContain("format 1");
    expect(list.out).not.toContain("unreadable");
  });

  test("t41_status_json_lists_v1_runs_by_status", async () => {
    const parsed = JSON.parse((await cli("status", "--json")).out) as {
      runId: string;
      status: string;
    }[];
    expect(parsed.map((r) => r.status)).toEqual(["completed", "completed"]);
    expect(parsed.map((r) => r.runId).sort()).toEqual([...RUNS].sort());
  });

  test("t41_v1_run_opens_where_it_was_refused", async () => {
    for (const id of RUNS) {
      for (const args of [
        ["status", id],
        ["report", id],
        ["report", id, "--json"],
      ]) {
        const result = await cli(...args);
        expect(result.code, args.join(" ")).toBe(0);
        expectNotFormatRefusal(result);
      }
      // the run is over: these say so, they do not say "format 1"
      const resumed = await cli("resume", id);
      expect(resumed.code).toBe(1);
      expect(resumed.err).toContain("is not paused");
      const gated = await cli("gate", "approve", id);
      expect(gated.code).toBe(1);
      expect(gated.err).toContain("is not waiting for a decision");
    }
  });

  test("t41_v1_run_accepts_ack_seal_wait_changes", async () => {
    // there is no command that cancels a run (TASK-9JTV); each of these answers as it does for a run
    // of the current format, with its own exit code and words
    const id = RUNS[0] as string;
    const done = async (code: number, outPart: string, errPart: string, ...args: string[]) => {
      const result = await cliAs({ pollMs: 10 }, ...args);
      expect(result.code, args.join(" ")).toBe(code);
      expect(result.out + result.err, args.join(" ")).toContain(outPart || errPart);
      expectNotFormatRefusal(result);
    };
    await done(0, `${id}: accepted`, "", "ack", id);
    await done(0, `${id}: sealed`, "", "seal", id);
    await done(0, "no change of the pipeline waits", "", "pipeline", "changes", "show", id);
    await done(0, "started with", "", "pipeline", "changes", "history", id);
    await done(1, "", "its pipeline cannot change now", "pipeline", "changes", "apply", id);
    await done(1, "", "is not paused", "resume", id);
    await done(1, "", "is not waiting for a decision", "gate", "approve", id);
    const waited = await cliAs({ pollMs: 10 }, "wait", id, "--timeout", "1");
    expect(waited.code).toBe(0);
    expect(waited.out + waited.err).not.toBe("");
    expectNotFormatRefusal(waited);
  });

  test("t41_v2_fixtures_open_beside_v1_runs", async () => {
    // the real runs of this engine beside the runs of format 1: `status`, `report` and the history of
    // the pipeline read them, and the accepted change is shown with what it redid
    const V2 = join(V1, "..", "v2");
    const ids = ["r_0mvu1vxry_4ggv", "r_0mvu1w1ng_dk6c"];
    const forks = ["r_0mvu1w2tp_ssyf", "r_0mvu1w4w6_w0iy"];
    for (const id of [...ids, ...forks]) {
      await cp(join(V2, id), join(dir, ".kodel", "runs", id), { recursive: true });
    }
    const list = await cli("status");
    expect(list.code).toBe(0);
    for (const id of [...ids, ...forks]) expect(list.out).toContain(id);
    // the four of the current format and the two of format 1 beside them
    expect(list.out.match(/completed/g)?.length).toBe(6);
    expect(list.out).not.toContain("format 1");
    // the fork runs: the trail of the fork, and the pause of the branch that was resumed
    const [fork, paused] = forks as [string, string];
    expect((await cli("status", fork)).out).toContain(
      "trail:     impl > verify > test > fix > test > fix",
    );
    expect((await cli("report", fork)).out).toContain("0 pause(s)");
    expect((await cli("status", paused)).out).toContain(
      "trail:     impl > verify > test > fix-test > test > fix",
    );
    const pausedReport = await cli("report", paused);
    expect(pausedReport.code).toBe(0);
    expect(pausedReport.out).toContain("1 pause(s)");
    expect(pausedReport.out).toContain("fork f1 at impl (verify, test) -> fix");
    expect(pausedReport.out).toContain("prompts: 3 served");
    for (const id of ids) {
      expect((await cli("status", id)).code).toBe(0);
      const report = await cli("report", id);
      expect(report.code).toBe(0);
      expect(report.out).toContain(`run ${id}  completed`);
      expect(report.out).toContain("the pipeline was changed while the run went:");
      const parsed = JSON.parse((await cli("report", id, "--json")).out) as {
        pipeline_changes: { effects: unknown[] }[];
      };
      expect(parsed.pipeline_changes).toHaveLength(1);
      expect(Array.isArray(parsed.pipeline_changes[0]?.effects)).toBe(true);
    }
    const [proposal, file] = ids as [string, string];
    expect((await cli("report", proposal)).out).toContain(
      "the agent's proposal  plan-critique (work)  then: restart plan-critique",
    );
    const history = await cli("pipeline", "changes", "history", proposal);
    expect(history.code).toBe(0);
    expect(history.out).toContain("accepted (the agent's proposal)  <- now");
    expect(history.out).toContain("changed: plan-critique (work)  then: restart plan-critique");
    expect((await cli("report", file)).out).toContain(
      "a change in the file  review (work)  then: nothing",
    );
    expect((await cli("pipeline", "changes", "history", file)).out).not.toContain("then:");
  });

  test("t41_d2_migrate_is_for_a_person_at_a_terminal_and_asks_first", async () => {
    const id = RUNS[0] as string;
    const statePath = join(dir, ".kodel", "runs", id, "state.json");
    const before = await readFile(statePath, "utf8");
    const script = await cliAs({ interactive: false }, "migrate", id);
    expect(script.code).not.toBe(0);
    expect(script.err).toContain("for a person at a terminal");
    const engine = await cliAs({ environment: { KODEL_ENGINE: "1" } }, "migrate", id);
    expect(engine.code).not.toBe(0);
    expect(engine.err).toContain("will not run from a command the engine runs");
    // asked first, and the question says what it costs; a "no" changes nothing
    const declined = await cliAs({ answer: false }, "migrate", id);
    expect(declined.code).not.toBe(0);
    expect(declined.err).toContain("not confirmed, nothing was changed");
    expect(declined.asked[0]).toContain("one way");
    expect(declined.asked[0]).toContain("Close every older session");
    // a finished run is read as it is
    const finished = await cli("migrate", id);
    expect(finished.code).not.toBe(0);
    expect(finished.err).toContain("NODE_NOT_RUNNING");
    expect(await readFile(statePath, "utf8")).toBe(before);
  });

  test("t41_report_without_run_picks_the_latest", async () => {
    // with only runs of format 1 `report` reads the latest of them
    const first = await cli("report");
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/run r_0mv(iewgvl_i1ig|imyn54_tc9o) {2}completed/);
    // a run of the current format beside them is the latest one
    const id = await runAtGate();
    const report = await cli("report");
    expect(report.code).toBe(0);
    expect(report.out).toContain(`run ${id}  running`);
    const list = await cli("status");
    expect(list.out).toContain(`${id}`);
    expect(list.out).not.toContain("format 1");
    // a run at a gate reads as waiting, not running
    expect(list.out).toContain("waiting at approve#1 (gate)");
    expect(list.out).not.toContain("running at approve#1");
  });
});

describe("the commands the design topic tells a person to type", () => {
  const section = () => {
    const text =
      docTopics(defaultRegistry()).find((t) => t.topic === "pipeline-design")?.text ?? "";
    const start = text.indexOf("### Once the person accepts it");
    expect(start).toBeGreaterThanOrEqual(0);
    return text.slice(start, text.indexOf("### After the proposal"));
  };
  /** The first word of every code span of the section, except the ones that are not commands. */
  const named = (text: string) =>
    [...text.matchAll(/`([^`]+)`/g)]
      .map((m) => m[1] ?? "")
      .filter((span) => span.startsWith("kodel "))
      .map((span) => span.replace(/^kodel /, "").split(" ")[0] ?? "")
      .filter((word) => /^[a-z]+$/.test(word));

  test("tr5j7_design_topic_commands_exist_in_the_cli", async () => {
    const commands = [...new Set(named(section()))];
    // only the basic ones are listed; the decisions are named by the agent when they are needed
    expect(commands).toEqual(["status"]);
    for (const command of commands) {
      const help = await cli(command, "--help");
      expect(help.code, command).toBe(0);
      expect(help.out, command).toMatch(new RegExp(`^Usage: kodel ${command}\\b`, "m"));
    }
    // `status` without an id lists the runs, with an id shows one
    expect((await cli("status", "--help")).out).toContain("[run]");
    expect(section()).toContain(
      "`kodel status` lists the runs; `kodel status <run>` shows one run",
    );
    // the command of the hand-over that shows the whole pipeline is a real one, with its argument
    const handOver =
      docTopics(defaultRegistry()).find((t) => t.topic === "pipeline-design")?.text ?? "";
    expect(handOver).toContain("`kodel pipeline proposals show <name>`");
    const show = await cli("pipeline", "proposals", "show", "--help");
    expect(show.out).toMatch(/^Usage: kodel pipeline proposals show\b/m);
    expect(show.out).toContain("[name]");
    expect(SKILLS.map((skill) => skill.name)).toContain("kodel-run");
    expect(section()).toContain("`kodel-run` skill");
  });

  test("tr5j7_a_command_the_cli_lacks_is_found", async () => {
    // refutation: the check of the test above fails for a name the CLI does not have
    const [bad] = named("Type `kodel approvall <run>` to carry on");
    expect(bad).toBe("approvall");
    const help = await cli(bad ?? "", "--help");
    expect(help.out).not.toMatch(/^Usage: kodel approvall\b/m);
  });
});

describe("tne3n run cancel", () => {
  /** A person at a terminal; the background agents of the run are a fake launcher that records its stops. */
  async function cancelAs(
    person: { answer?: boolean; interactive?: boolean; environment?: Record<string, string> },
    finished: string[],
    ...args: string[]
  ) {
    let out = "";
    let err = "";
    const launcher = {
      async finish(runId: string) {
        finished.push(runId);
      },
    };
    const code = await runCli(args, {
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      interactive: person.interactive ?? true,
      environment: person.environment ?? {},
      select: async () => [],
      confirm: async () => person.answer ?? true,
      agent: {
        launcher: async () => launcher as unknown as WorkerLauncher,
      },
    });
    return { code, out, err };
  }

  test("tne3n_cli_cancels_a_run_at_a_gate_and_stops_its_agents", async () => {
    const id = await runAtGate();
    const finished: string[] = [];
    const wait = cliAs({ pollMs: 20 }, "wait", id);
    const result = await cancelAs({}, finished, "run", "cancel", id, "--reason", "a duplicate");
    expect(result.code).toBe(0);
    expect(result.out).toContain(`canceled ${id}`);
    expect(finished).toEqual([id]);
    // `kodel wait` returns; status and report show it as canceled
    expect((await wait).out).toContain("the run ended: canceled");
    expect((await cli("status", id)).out).toContain("canceled");
    expect((await cli("report", id)).code).toBe(0);
    const journal = (await readFile(join(dir, ".kodel", "runs", id, "journal.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const end = journal.find((r) => r.event === "run_finished");
    expect(end).toMatchObject({ status: "canceled", reason: "a duplicate" });
    expect(end).not.toHaveProperty("decided_by");
    // the task's run is no longer the active one: a start is answered as for any run that ended,
    // and with restart a new run starts beside it
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const ended = await host.start({ pipeline: "demo", task: "t", restart: false });
    expect(ended.status).toBe("terminal");
    const next = await host.start({ pipeline: "demo", task: "t", restart: true });
    expect(next.status).toBe("started");
    expect(next.run.runId).not.toBe(id);
    // a second cancel writes nothing and tries the stop again
    const again = await cancelAs({}, finished, "run", "cancel", id, "--reason", "again");
    expect(again.out).toContain("was already canceled");
    expect(finished).toEqual([id, id]);
  });

  test("tne3n_cli_human_only_refusals_change_nothing", async () => {
    const id = await runAtGate();
    const finished: string[] = [];
    const statusBefore = (await cli("status", id)).out;
    for (const [person, text] of [
      [{ answer: false }, "not confirmed"],
      [{ interactive: false }, "for a person"],
      [{ environment: { KODEL_ENGINE: "1" } }, "for a person"],
    ] as const) {
      const result = await cancelAs(person, finished, "run", "cancel", id, "--reason", "x");
      expect(result.code).toBe(1);
      expect(result.err).toContain(text);
    }
    const empty = await cancelAs({}, finished, "run", "cancel", id, "--reason", "  ");
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("a cancel needs a reason");
    expect(finished).toEqual([]);
    expect((await cli("status", id)).out).toBe(statusBefore);
  });

  test("tne3n_cli_refuses_a_completed_run", async () => {
    const id = await runAtGate();
    await cli("gate", "approve", id);
    const result = await cancelAs({}, [], "run", "cancel", id, "--reason", "too late");
    expect(result.code).toBe(1);
    expect(result.err).toContain("RUN_FINISHED");
  });

  test("tne3n_cli_refuses_inside_an_agent_session", async () => {
    const id = await runAtGate();
    const statusBefore = (await cli("status", id)).out;
    const finished: string[] = [];
    let asked = 0;
    let out = "";
    let err = "";
    const code = await runCli(["run", "cancel", id, "--reason", "from inside"], {
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      // A terminal on both ends and no engine mark: only the session stands in the way.
      interactive: true,
      environment: {},
      select: async () => [],
      confirm: async () => {
        asked += 1;
        return true;
      },
      insideSession: () => "inside",
      agent: {
        launcher: async () =>
          ({
            async finish(runId: string) {
              finished.push(runId);
            },
          }) as unknown as WorkerLauncher,
      },
    });
    expect(code).toBe(1);
    expect(err).toContain("it will not run inside a kodel agent session");
    expect(out).toBe("");
    expect(asked).toBe(0);
    expect(finished).toEqual([]);
    expect((await cli("status", id)).out).toBe(statusBefore);
  });
});
