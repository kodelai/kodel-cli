import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_FILE,
  engineDiffs,
  engineFingerprint,
  enginesAgainstHead,
  enginesQuestion,
  type HeadConfigReader,
} from "../src";

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-engines-head-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

const SDK = "engines:\n  claude:\n    worker: sdk\n  codex:\n    worker: sdk\n";

async function project(committed?: string): Promise<{ root: string; store: string }> {
  git("init", "-q", "-b", "main");
  const store = join(dir, ".kodel");
  await mkdir(store, { recursive: true });
  await writeFile(join(dir, "README.md"), "x\n");
  if (committed !== undefined) await writeFile(join(store, CONFIG_FILE), committed);
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return { root: dir, store };
}

const against = (p: { root: string; store: string }, read?: HeadConfigReader) =>
  enginesAgainstHead({ root: p.root, storeRoot: p.store, ...(read === undefined ? {} : { read }) });

describe("the settings of an engine against the commit, as data", () => {
  test("wrk_diff_keys_match_agent_start_question", async () => {
    const p = await project(SDK);
    expect(engineDiffs(await against(p))).toEqual([]);
    await writeFile(
      join(p.store, CONFIG_FILE),
      "engines:\n  claude:\n    worker: sdk\n    permissions: auto\n  codex:\n    worker: sdk\n",
    );
    const found = await against(p);
    const diffs = engineDiffs(found);
    // only the engine whose own block differs
    expect(diffs.map((d) => [d.engine, d.state])).toEqual([["claude", "differs"]]);
    // the keys are the ones `kodel agent start` prints, in the same words
    const lines = enginesQuestion(found).slice(1);
    const rendered = diffs.flatMap((d) =>
      d.keys.map(
        (k) => `  engines.${d.engine}.${k.key}: committed ${k.committed}, now ${k.working}`,
      ),
    );
    expect(rendered).toEqual(lines);
    expect(rendered).toEqual(['  engines.claude.permissions: committed absent, now "auto"']);
  });

  test("wrk_confirmation_never_shows_env_values", async () => {
    const p = await project(SDK);
    await writeFile(
      join(p.store, CONFIG_FILE),
      `${SDK}  reviewer:\n    command: [r]\n    env: { TOKEN: sk-secret-value-0123456789 }\n`,
    );
    const diffs = engineDiffs(await against(p));
    const reviewer = diffs.find((d) => d.engine === "reviewer");
    expect(reviewer?.state).toBe("differs");
    expect(JSON.stringify(diffs)).not.toContain("sk-secret");
    expect(reviewer?.keys.find((k) => k.key === "env")).toEqual({
      key: "env",
      committed: "absent",
      working: "changed",
    });
  });

  test("wrk_diff_states_for_a_file_git_does_not_track_or_cannot_read", async () => {
    // not in git: every engine of the working copy asks, with no committed value to compare
    const p = await project();
    await writeFile(join(p.store, CONFIG_FILE), SDK);
    const untracked = engineDiffs(await against(p));
    expect(untracked.map((d) => [d.engine, d.state])).toEqual([
      ["claude", "untracked"],
      ["codex", "untracked"],
    ]);
    expect(untracked[0]?.keys).toEqual([{ key: "worker", working: '"sdk"' }]);

    // git failing: unreadable, with its words (the caller redacts them)
    const failing: HeadConfigReader = async () => ({ kind: "failed", reason: "git is not here" });
    const unreadable = engineDiffs(await against(p, failing));
    expect(unreadable.map((d) => d.state)).toEqual(["unreadable", "unreadable"]);
    expect(unreadable[0]?.reason).toContain("git is not here");

    // the committed block cannot be read as one: unreadable for every engine
    const broken: HeadConfigReader = async () => ({ kind: "held", text: "engines: [1, 2" });
    const unknown = engineDiffs(await against(p, broken));
    expect(unknown.map((d) => d.state)).toEqual(["unreadable", "unreadable"]);
  });

  test("wrk_fingerprint_follows_the_block_of_the_engine_only", async () => {
    const p = await project(SDK);
    const before = await against(p);
    const claude = engineFingerprint(before, "claude");
    const codex = engineFingerprint(before, "codex");
    await writeFile(
      join(p.store, CONFIG_FILE),
      "engines:\n  claude:\n    worker: sdk\n  codex:\n    worker: sdk\n    model: other\n",
    );
    const after = await against(p);
    expect(engineFingerprint(after, "claude")).not.toBe(claude); // the file now differs from the commit
    expect(engineFingerprint(after, "codex")).not.toBe(codex);
    // the same file read again is the same fingerprint
    expect(engineFingerprint(await against(p), "codex")).toBe(engineFingerprint(after, "codex"));
  });
});
