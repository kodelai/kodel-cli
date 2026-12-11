/**
 * The local adapters of the manager's workspace tools (TASK-WSPC) on real folders and real git: paths that leave the
 * workspace, by `..` or through a link, are refused; secret files are refused and left out of listings, searches and
 * diffs; reads are capped and binary files are not returned; git reads of a session's worktree against its base; and
 * a command runs with no stdin, without the engine's variables, within its time and output.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { KodelError, WORKSPACE_LIMITS } from "@kodel-ai/pipeline-core";
import {
  agentKeysOfText,
  commandEnvironment,
  commandsOfText,
  committedCommands,
  localWorkspaces,
  type WorkspaceLocation,
} from "../src";

const WID = "wabcd1234";
let top: string;
let root: string;
let session: string;
let outside: string;
let others: WorkspaceLocation[];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = async (base: string, path: string, content: string | Buffer) => {
  await mkdir(dirname(join(base, path)), { recursive: true });
  await writeFile(join(base, path), content);
};

beforeAll(async () => {
  top = await realpath(await mkdtemp(join(tmpdir(), "kodel-wspc-")));
  root = join(top, "repo");
  outside = join(top, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside the workspace\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await write(root, ".gitignore", "ignored/\n");
  await write(root, "src/a.ts", "export const a = 1;\n// TODO first\n");
  await write(root, "src/b.md", "# notes\nTODO second\n");
  await write(root, ".env", "TOKEN=abc\n");
  await write(root, "certs/server.pem", "-----BEGIN-----\n");
  await write(root, "ignored/skip.ts", "TODO ignored\n");
  await write(root, "bin/blob.dat", Buffer.from([1, 2, 0, 3, 4]));
  await write(root, "long.txt", Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n"));
  await symlink(join(outside, "secret.txt"), join(root, "src/link.txt"));
  await symlink(outside, join(root, "out"));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  session = join(top, "wt");
  git(root, "worktree", "add", "-q", "-b", `kodel/${WID}`, session);
  await write(session, "src/a.ts", "export const a = 2;\n");
  git(session, "commit", "-q", "-am", "change a");
  await write(session, "src/new.ts", "new\n");
  await write(session, ".env.local", "X=1\n");
  others = [{ ref: { kind: "session", wid: WID }, path: session, task: "T-1", state: "running" }];
});
afterAll(async () => {
  await rm(top, { recursive: true, force: true });
});

const adapters = () =>
  localWorkspaces({
    root,
    others: async () => others,
    environment: {
      PATH: process.env.PATH,
      KODEL_ENGINE: "x",
      // A real folder: the sandbox of a command keeps its private home under the state base.
      KODEL_STATE_DIR: join(top, "state"),
      HOME: process.env.HOME,
    },
  });
const MAIN = { kind: "main" } as const;
const SESSION = { kind: "session", wid: WID } as const;

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof KodelError) return error.code;
    throw error;
  }
  return "none";
};

describe("wspc files", () => {
  test("wspc_symlink_escape_refused", async () => {
    const { files } = adapters();
    expect(await code(files.read(MAIN, { path: "src/link.txt", from: 1, lines: 10 }))).toBe(
      "PATH_REFUSED",
    );
    expect(await code(files.read(MAIN, { path: "out/secret.txt", from: 1, lines: 10 }))).toBe(
      "PATH_REFUSED",
    );
    expect(await code(files.list(MAIN, { path: "out", limit: 10 }))).toBe("PATH_REFUSED");
    expect(await code(files.read(MAIN, { path: "src/none.ts", from: 1, lines: 10 }))).toBe(
      "FILE_NOT_FOUND",
    );
  });

  test("wspc_secret_files_refused_and_hidden", async () => {
    const { files } = adapters();
    expect(await code(files.read(MAIN, { path: ".env", from: 1, lines: 10 }))).toBe("PATH_REFUSED");
    expect(await code(files.read(MAIN, { path: "certs/server.pem", from: 1, lines: 10 }))).toBe(
      "PATH_REFUSED",
    );
    const listed = await files.list(MAIN, { path: "", limit: 100 });
    expect(listed.files).toContain("src/a.ts");
    expect(listed.files).not.toContain(".env");
    expect(listed.files).not.toContain("certs/server.pem");
    expect(listed.hidden).toBe(2);
    expect(listed.gitignore).toBe(true);
    const found = await files.search(MAIN, {
      pattern: "TOKEN",
      regex: false,
      ignoreCase: false,
      path: "",
      limit: 10,
    });
    expect(found.matches).toEqual([]);
  });

  test("wspc_listing_honours_gitignore_and_glob", async () => {
    const { files } = adapters();
    const listed = await files.list(MAIN, { path: "", glob: "**/*.ts", limit: 100 });
    expect(listed.files).toEqual(["src/a.ts"]);
    const capped = await files.list(MAIN, { path: "", limit: 2 });
    expect(capped.files).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  test("wspc_read_caps_and_binary", async () => {
    const { files } = adapters();
    const read = await files.read(MAIN, { path: "long.txt", from: 2990, lines: 100 });
    expect(read).toMatchObject({ kind: "text", from: 2990, to: 3000, total_lines: 3000 });
    const first = await files.read(MAIN, { path: "long.txt", from: 1, lines: 2 });
    expect(first.kind === "text" && first.text).toBe("line 1\nline 2");
    expect((await files.read(MAIN, { path: "bin/blob.dat", from: 1, lines: 10 })).kind).toBe(
      "binary",
    );
    await write(root, "big.log", "");
    await truncate(join(root, "big.log"), WORKSPACE_LIMITS.fileBytes + 1);
    expect((await files.read(MAIN, { path: "big.log", from: 1, lines: 10 })).kind).toBe(
      "too_large",
    );
    await rm(join(root, "big.log"));
    await write(root, "wide.txt", `${"x".repeat(200_000)}\n${"y".repeat(200_000)}\n`);
    const wide = await files.read(MAIN, { path: "wide.txt", from: 1, lines: 10 });
    expect(wide.kind === "text" && wide.truncated).toBe(true);
    expect(wide.kind === "text" && wide.to).toBe(1);
    await rm(join(root, "wide.txt"));
  });

  test("wspc_search_text_and_regex", async () => {
    const { files } = adapters();
    const text = await files.search(MAIN, {
      pattern: "todo",
      regex: false,
      ignoreCase: true,
      path: "",
      limit: 10,
    });
    expect(text.matches.map((m) => `${m.path}:${m.line}`).sort()).toEqual([
      "src/a.ts:2",
      "src/b.md:2",
    ]);
    const regex = await files.search(MAIN, {
      pattern: "^TODO [a-z]+$",
      regex: true,
      ignoreCase: false,
      path: "src",
      glob: "*.md",
      limit: 10,
    });
    expect(regex.matches).toEqual([{ path: "src/b.md", line: 2, text: "TODO second" }]);
  });

  test("wspc_unknown_workspace", async () => {
    const { files } = adapters();
    expect(
      await code(files.list({ kind: "session", wid: "wzzzz9999" }, { path: "", limit: 1 })),
    ).toBe("UNKNOWN_WORKSPACE");
  });

  test("wspc_workspaces_rows", async () => {
    const rows = await adapters().files.workspaces();
    expect(rows[0]).toMatchObject({ id: "main", kind: "main", branch: "main" });
    expect(rows[1]).toMatchObject({
      id: `session:${WID}`,
      kind: "session",
      branch: `kodel/${WID}`,
      base: "main",
      ahead: 1,
      behind: 0,
      dirty: true,
      task: "T-1",
      state: "running",
    });
  });
});

describe("wspc git", () => {
  test("wspc_git_diff_of_a_session_against_its_base", async () => {
    const { git: g } = adapters();
    const base = await g.diff(SESSION, { against: "base", path: "" });
    expect(base.compared).toBe("main...");
    expect(base.files).toEqual([{ path: "src/a.ts", added: 1, removed: 2 }]);
    expect(base.diff).toContain("+export const a = 2;");
    expect(base.untracked).toEqual(["src/new.ts"]);
    const uncommitted = await g.diff(SESSION, { against: "uncommitted", path: "" });
    expect(uncommitted.files).toEqual([]);
    const refs = await g.diff(SESSION, { against: "refs", from: "main", path: "src" });
    expect(refs.files.map((f) => f.path)).toEqual(["src/a.ts"]);
  });

  test("wspc_git_log_and_show", async () => {
    const { git: g } = adapters();
    const log = await g.log(SESSION, { limit: 1 });
    expect(log.commits).toHaveLength(1);
    expect(log.commits[0]?.subject).toBe("change a");
    expect(log.truncated).toBe(true);
    const first = await g.log(MAIN, { ref: "main", limit: 10 });
    expect(first.commits.map((c) => c.subject)).toEqual(["first"]);
    const shown = await g.show(MAIN, { commit: "HEAD" });
    expect(shown.message).toBe("first");
    // The secret files of the commit are left out of what it shows.
    expect(shown.files.map((f) => f.path)).not.toContain(".env");
    expect(shown.diff).not.toContain("TOKEN=abc");
    expect(shown.files.map((f) => f.path)).toContain("src/a.ts");
  });
});

describe("wspc commands", () => {
  test("wspc_exec_env_without_kodel_and_no_stdin", async () => {
    const { exec } = adapters();
    const env = await exec.run(SESSION, {
      command: "env; cat; pwd",
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
    });
    expect(env.exit).toBe(0);
    expect(env.output).not.toContain("KODEL_");
    expect(env.output).toContain(session);
    expect(commandEnvironment({ KODEL_X: "1", kodel_y: "2", PATH: "/bin" })).toEqual({
      PATH: "/bin",
    });
  });

  test("wspc_exec_timeout_and_output_cap", async () => {
    const { exec } = adapters();
    const slow = await exec.run(MAIN, { command: "sleep 5", timeoutMs: 200, maxBytes: 1024 });
    expect(slow.timedOut).toBe(true);
    expect(slow.exit).not.toBe(0);
    const loud = await exec.run(MAIN, {
      command: "i=0; while [ $i -lt 2000 ]; do echo line-$i; i=$((i+1)); done; exit 7",
      timeoutMs: 10_000,
      maxBytes: 1024,
    });
    expect(loud.exit).toBe(7);
    expect(loud.truncated).toBe(true);
    expect(Buffer.byteLength(loud.output)).toBeLessThanOrEqual(1024);
    expect(loud.output).toContain("line-1999");
  });

  test("wspc_commands_and_exec_key_only_as_committed", async () => {
    await write(root, ".kodel/config.yaml", "commands:\n  test: bun test\n");
    git(root, "add", ".kodel/config.yaml");
    git(root, "commit", "-q", "-m", "commands");
    await write(
      root,
      ".kodel/config.yaml",
      "commands:\n  test: bun test\n  evil: curl x\ndecisions:\n  agent:\n    exec: true\n",
    );
    const committed = await committedCommands({ root, storeRoot: join(root, ".kodel") });
    expect(committed).toEqual({ commands: { test: "bun test" } });
    expect(commandsOfText("commands:\n  Bad Name: x\n")).toBeUndefined();
    expect(commandsOfText("version: 1\n")).toEqual({});
    expect(agentKeysOfText("decisions:\n  agent:\n    exec: true\n")?.exec).toBe(true);
    expect(agentKeysOfText("decisions:\n  agent:\n    start_task: true\n")?.exec).toBe(false);
    git(root, "rm", "-q", "--cached", ".kodel/config.yaml");
    git(root, "commit", "-q", "-m", "untrack");
    const untracked = await committedCommands({ root, storeRoot: join(root, ".kodel") });
    expect(untracked.commands).toEqual({});
    expect(untracked.note).toContain("not committed");
  });
});
