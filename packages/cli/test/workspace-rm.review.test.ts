/**
 * `kodel workspace rm` when who works in the workspace cannot be told (a run's state does not read): refused
 * without --force, taken away with it, the way the window's removal does (`webWorkspaces.remove`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceRecord, LocalPipelineHost, readWorkspaceRecord } from "@kodel-ai/local";
import { runCli } from "../src/cli";

const PIPELINE = [
  "name: one",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write it",
  "",
].join("\n");

let dir: string;
let state: string;
const made: string[] = [];
const temp = (prefix: string) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(path);
  return path;
};

beforeEach(() => {
  dir = temp("kodel-wsrm-");
  state = temp("kodel-wsrm-state-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel", "pipelines"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "pipelines", "one.yaml"), PIPELINE);
  writeFileSync(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  writeFileSync(join(dir, ".gitignore"), ".kodel/runs\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function cli(args: string[]) {
  let out = "";
  let err = "";
  const code = await runCli(["--root", dir, ...args], {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: true,
    environment: { KODEL_STATE_DIR: state },
    platform: "win32",
    confirm: async () => true,
    select: async () => [],
  });
  return { code, out, err };
}

describe("kodel workspace rm", () => {
  test("review_workspace_rm_force_takes_one_whose_users_cannot_be_told", async () => {
    const host = new LocalPipelineHost({
      root: dir,
      heartbeatMs: 0,
      environment: { KODEL_STATE_DIR: state },
    });
    const started = await host.start({ pipeline: "one", task: "a task", restart: false });
    writeFileSync(join(dir, ".kodel", "runs", started.run.runId, "state.json"), "{ not json");
    const folder = join(temp("kodel-wsrm-folder-"), "ws");
    mkdirSync(folder, { recursive: true });
    const record = createWorkspaceRecord(state, {
      project: dir,
      path: folder,
      owner: { kind: "run", runId: started.run.runId },
      isolation: "clone",
      repos: [],
    });

    const refused = await cli(["workspace", "rm", record.id]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("cannot be told");
    expect(refused.err).toContain("--force");
    expect(existsSync(folder)).toBe(true);

    const forced = await cli(["workspace", "rm", record.id, "--force"]);
    expect(forced.err).toBe("");
    expect(forced.code).toBe(0);
    expect(forced.out).toContain(`removed workspace ${record.id}`);
    expect(existsSync(folder)).toBe(false);
    expect(readWorkspaceRecord(state, record.id)?.status).toBe("deleted");
  }, 30_000);
});
