/**
 * The engine a `serve.start` rule names (TASK-FHXB, STEP-10): read and held to the engines that can be a worker, and
 * used by a start nobody watches only as `HEAD` of the checkout holds it (T-47, R-4: the rest of the block is read from
 * the working file). Over a real host, tracker and repository, with a launcher without processes.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@kodel-ai/pipeline-core";
import { ScriptedLauncher } from "../../testkit/src/scripted-launcher";
import {
  committedRuleEngines,
  createServeDaemon,
  DEFAULT_WORKER_ENGINE,
  LocalPipelineHost,
  loadConfig,
  openTaskService,
  ruleEngineOnlyAsCommitted,
  ruleEngineProblem,
  ruleEnginesOfText,
  type ServeLauncherPort,
  serveTasksOf,
} from "../src";

setDefaultTimeout(60_000);

const GATED = [
  "name: gated",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: do it",
  "  - slug: review",
  "    kind: human",
  "    prompt: look at it",
  "edges:",
  "  - { from: write, to: review }",
  "  - { from: review, to: write, when: rejected }",
  "",
].join("\n");
const T0 = Date.UTC(2026, 10, 21, 9);

let tmp: string;
let dir: string;
let t: number;
const storeRoot = () => join(dir, ".kodel");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const configText = (rule: string[]) =>
  `${["tasks:", "  enabled: true", "serve:", "  enabled: true", "  start:", ...rule].join("\n")}\n`;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "kodel-rule-engine-"));
  dir = join(tmp, "repo");
  await mkdir(dir);
  t = T0;
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A launcher that holds a rule's engine to the commit as the CLI's does, and keeps what it was asked. */
class RuleCheckingLauncher extends ScriptedLauncher {
  readonly asked: { engine?: string; rules?: readonly number[] }[] = [];
  readonly started: { engine?: string; rule?: number }[] = [];
  override async preflight(input?: Parameters<ServeLauncherPort["preflight"]>[0]) {
    this.asked.push({
      ...(input?.engine === undefined ? {} : { engine: input.engine }),
      ...(input?.rules === undefined ? {} : { rules: input.rules }),
    });
    const committed = await committedRuleEngines({ root: dir, storeRoot: storeRoot() });
    for (const n of input?.rules ?? []) {
      const problem = ruleEngineProblem(committed, n, input?.engine ?? DEFAULT_WORKER_ENGINE);
      if (problem !== undefined) return { ok: false as const, reason: problem };
    }
    return super.preflight();
  }
  override async start(input: Parameters<ServeLauncherPort["start"]>[0]) {
    this.started.push({
      ...(input.engine === undefined ? {} : { engine: input.engine }),
      ...(input.rule === undefined ? {} : { rule: input.rule }),
    });
    return super.start(input);
  }
}

describe("fhxb the engine of a serve rule", () => {
  test("fhxb_t47_serve_rule_engine_is_used_only_as_committed", async () => {
    // The key is read and held to the engines that can be a worker: with no profile that can be one it is refused.
    await mkdir(storeRoot(), { recursive: true });
    await writeFile(
      join(storeRoot(), "config.yaml"),
      configText(["    - pipeline: gated", "      engine: codex"]),
    );
    await expect(loadConfig(storeRoot())).rejects.toThrow(
      'serve.start[0].engine: "codex" has no profile in engines that can be a worker',
    );
    await writeFile(
      join(storeRoot(), "config.yaml"),
      configText(["    - pipeline: gated", "      engine: claude", "    - pipeline: gated"]),
    );
    expect((await loadConfig(storeRoot())).serve.start.map((r) => r.engine)).toEqual([
      "claude",
      undefined,
    ]);
    // The committed text is read loosely: what another build wrote there is still the committed engine.
    expect(
      ruleEnginesOfText(
        "serve:\n  start:\n    - { pipeline: a, engine: codex }\n    - pipeline: b\n",
      ),
    ).toEqual(["codex", undefined]);
    expect(ruleEnginesOfText("version: 1\n")).toEqual([]);
    expect(ruleEnginesOfText("serve: [")).toBeUndefined();
    const held = (engines: (string | undefined)[]) => ({ ok: true as const, engines });
    const words = ruleEngineOnlyAsCommitted(0);
    expect(words).toBe(
      "serve.start[0].engine is used only as committed: commit .kodel/config.yaml or put the rule back as it was",
    );
    expect(ruleEngineProblem(held(["codex"]), 0, "codex")).toBeUndefined();
    expect(ruleEngineProblem(held([undefined]), 0, "claude")).toBeUndefined();
    expect(ruleEngineProblem(held([]), 0, "codex")).toBe(words);
    expect(ruleEngineProblem(held(["codex"]), 0, "claude")).toBe(words);
    expect(ruleEngineProblem({ ok: false, reason: "git failed" }, 0, "claude")).toBeUndefined();
    expect(ruleEngineProblem({ ok: false, reason: "git failed" }, 0, "codex")).toBe(
      "serve.start[0].engine is used only as committed, and git failed",
    );
    // No repository: no committed rule names an engine, so only the default is started by a rule.
    expect(await committedRuleEngines({ root: dir, storeRoot: storeRoot() })).toEqual({
      ok: true,
      engines: [],
    });

    // The commit names codex for the rule; the working file took the key out (claude): the daemon starts nothing.
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    await mkdir(join(storeRoot(), "pipelines"), { recursive: true });
    await writeFile(join(storeRoot(), "pipelines", "gated.yaml"), GATED);
    await writeFile(
      join(storeRoot(), "config.yaml"),
      configText(["    - pipeline: gated", "      engine: codex"]),
    );
    await writeFile(join(dir, ".gitignore"), ".kodel/worktrees/\n.kodel/runs/\n.kodel/tasks/\n");
    git("add", "-A");
    git("commit", "-q", "-m", "initial");
    await writeFile(join(storeRoot(), "config.yaml"), configText(["    - pipeline: gated"]));
    expect(await committedRuleEngines({ root: dir, storeRoot: storeRoot() })).toEqual({
      ok: true,
      engines: ["codex"],
    });

    const host = new LocalPipelineHost({
      root: dir,
      heartbeatMs: 0,
      clock: () => t,
      integrityDir: join(tmp, "integrity"),
    });
    const opened = await openTaskService({ storeRoot: storeRoot(), clock: () => t });
    if (!opened) throw new Error("tasks are off");
    const service = opened.service;
    const launcher = new RuleCheckingLauncher({ host, now: () => t });
    const lines: string[] = [];
    const daemon = createServeDaemon({
      root: dir,
      storeRoot: storeRoot(),
      host,
      launcher,
      tasks: serveTasksOf(service),
      log: (line) => lines.push(line),
      version: "0.0.0-test",
      now: () => t,
    });
    const made = await service.create({ title: "Task A" });
    if (!made.ok) throw new Error(JSON.stringify(made));
    const key = (made.task as Task).key;
    const runsOf = async () => {
      const got = await service.get({ key });
      if (!got.ok) throw new Error(JSON.stringify(got));
      return (got.task as Task).runs;
    };
    await daemon.cycle();
    expect(launcher.calls.filter((c) => c.kind === "start")).toHaveLength(0);
    expect(await runsOf()).toEqual([]);
    expect(launcher.asked).toEqual([{ rules: [0] }]);
    expect(lines.some((l) => l.includes(`${words}; nothing is started`))).toBe(true);

    // Committed as it is now: the rule's engine (the default) starts the task, and the start names its rule.
    git("add", "-A");
    git("commit", "-q", "-m", "the rule as it is");
    t += 61_000;
    await daemon.cycle();
    expect(launcher.started).toEqual([{ rule: 0 }]);
    expect(await runsOf()).toHaveLength(1);
  });
});
