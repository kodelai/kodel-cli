/**
 * The GitHub plugin bundled with kodel (`builtin:github`), run through its process against a fake GitHub: its
 * tracker passes the task adapter contract, its code host serves pull requests, checks and merges, it asks for the
 * node's sign-in at every request, and it is trusted with kodel. `openCodeHost` picks the plugin of a remote's host.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE_LOG_TAIL_BYTES, type KodelError, type TaskAdapter } from "@kodel-ai/pipeline-core";
import { taskAdapterContract } from "../../testkit/src/task-adapter-contract";
import {
  BUNDLED_GITHUB_ENTRY,
  bundledPluginsDir,
  type OpenedCodeHost,
  openCodeHost,
  PluginStore,
  pluginCodeHost,
  pluginPlace,
  pluginTracker,
  projectRepos,
  readProjectSettings,
  writeProjectSettings,
} from "../src";
import { ProjectSecrets } from "../src/project-secrets";
import { type FakeGitHub, startFakeGitHub } from "./helpers/fake-github";
import { HOST_SCRIPT, writePlugin } from "./helpers/plugins";

const PROJECT = "projects/gh";
let fake: FakeGitHub;
let base: string;
let root: string;
let store: PluginStore;
const env = () => ({ ...process.env, KODEL_STATE_DIR: base, KODEL_GITHUB_API: fake.url });
const o = () => ({ signal: new AbortController().signal });
const SHA = "a".repeat(40);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });

beforeAll(() => {
  fake = startFakeGitHub();
  base = mkdtempSync(join(tmpdir(), "kodel-ghcode-state-"));
  root = mkdtempSync(join(tmpdir(), "kodel-ghcode-root-"));
  mkdirSync(join(root, ".kodel"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", "https://x-access-token:secret@github.com/acme/app.git");
  git(root, "remote", "add", "fork", "git@github.com:someone/app.git");
  store = new PluginStore(base);
});
afterAll(() => {
  fake.stop();
  for (const d of [base, root]) rmSync(d, { recursive: true, force: true });
});

const credential = async (name: string) => (name === "github" ? fake.token : undefined);

async function tracker(): Promise<TaskAdapter & { close(): Promise<void> }> {
  return (await pluginTracker({
    id: "github",
    project: PROJECT,
    entry: { ...BUNDLED_GITHUB_ENTRY, prefix: "GH", create: "agent", transition: "agent" },
    store,
    secrets: new ProjectSecrets(base, PROJECT),
    hostScript: HOST_SCRIPT,
    projectRoot: root,
    env: env(),
    credential,
  })) as TaskAdapter & { close(): Promise<void> };
}

async function codeHost(): Promise<OpenedCodeHost> {
  return pluginCodeHost({
    id: "github",
    project: PROJECT,
    entry: BUNDLED_GITHUB_ENTRY,
    store,
    secrets: new ProjectSecrets(base, PROJECT),
    hostScript: HOST_SCRIPT,
    projectRoot: root,
    env: env(),
    credential,
  });
}

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

describe("the bundled GitHub tracker", () => {
  for (const c of taskAdapterContract(async () => {
    fake.reset();
    const adapter = await tracker();
    return { adapter, unknownKey: "GH-9999", dispose: () => adapter.close() };
  })) {
    test(`ghcode_tracker_contract: ${c.name}`, () => c.run(), 30_000);
  }

  test("ghcode_tracker_reads_the_issues_of_the_project_repository", async () => {
    fake.reset();
    const t = await tracker();
    try {
      const made = await t.create({ title: "Login times out", run: "r_0mvimyn54_tc9o" }, o());
      expect(made.key).toBe("GH-1");
      expect(made.url).toBe("https://github.com/acme/app/issues/1");
      expect(made.runs).toEqual(["r_0mvimyn54_tc9o"]);
      // The run is a marked comment, not a note of the task.
      expect(made.comments).toBeUndefined();
      expect(fake.state.requests).toContain("POST /repos/acme/app/issues");
      expect(await t.resolveKey("#1", o())).toBe("GH-1");
      expect(await t.resolveKey("https://github.com/acme/app/issues/1", o())).toBe("GH-1");
      expect(await t.resolveKey("https://github.com/other/app/issues/1", o())).toBeUndefined();
      const moved = await t.update("GH-1", { status: "In progress" }, o());
      expect(moved?.task.state).toBe("progress");
      expect(fake.state.issues[0]?.labels).toEqual([{ name: "in progress" }]);
      fake.state.issues[0]?.labels.push({ name: "bug" });
      const read = (await t.get("GH-1", o()))?.task as { labels?: string[] } | undefined;
      expect(read?.labels).toEqual(["bug"]);
      const closed = await t.update("GH-1", { status: "Not planned" }, o());
      expect(closed?.task.state).toBe("done");
      expect(fake.state.issues[0]?.state_reason).toBe("not_planned");
      expect(fake.state.issues[0]?.labels).toEqual([{ name: "bug" }]);
      expect(await t.verify?.(o())).toEqual([]);
    } finally {
      await t.close();
    }
  }, 30_000);

  test("ghpol_github_keeps_labels_so_autostart_can_depend_on_them", async () => {
    const manifest = JSON.parse(
      readFileSync(join(bundledPluginsDir(), "github", "kodel-plugin.json"), "utf8"),
    ) as { tasks: { capabilities: { labels?: boolean } } };
    expect(manifest.tasks.capabilities.labels).toBe(true);
    fake.reset();
    const t = await tracker();
    try {
      const made = (await t.create(
        { title: "Add a flag", labels: ["kodel", "in progress"] },
        o(),
      )) as {
        labels?: string[];
        state: string;
      };
      // The status's own label is not the caller's to set.
      expect(made.labels).toEqual(["kodel"]);
      expect(made.state).toBe("todo");
      await t.create({ title: "Unlabelled" }, o());
      const listed = await t.list({ state: ["todo", "progress"], label: "kodel", limit: 50 }, o());
      expect(listed.tasks.map((x) => x.key)).toEqual(["GH-1"]);
      await t.update("GH-1", { status: "In progress" }, o());
      const relabelled = (await t.update("GH-1", { labels: ["bug"] }, o()))?.task as {
        labels?: string[];
        state: string;
      };
      expect(relabelled.labels).toEqual(["bug"]);
      expect(relabelled.state).toBe("progress");
      expect(fake.state.issues[0]?.labels.map((l) => l.name).sort()).toEqual([
        "bug",
        "in progress",
      ]);
      const both = (await t.update("GH-1", { labels: ["kodel"], status: "Open" }, o()))?.task as {
        labels?: string[];
        state: string;
      };
      expect(both.labels).toEqual(["kodel"]);
      expect(both.state).toBe("todo");
    } finally {
      await t.close();
    }
  }, 30_000);

  test("ghcode_token_is_read_at_every_request", async () => {
    fake.reset();
    const t = await tracker();
    try {
      await t.create({ title: "One" }, o());
      // The person signs in again: the same process uses the new token at once.
      fake.token = "gho_second_token_value";
      expect((await t.get("GH-1", o()))?.task.title).toBe("One");
      fake.token = undefined;
      const signedOut = await failure(t.get("GH-1", o()));
      expect(signedOut.code).toBe("TASK_AUTH_FAILED");
      expect(signedOut.message).toContain("not signed in");
    } finally {
      fake.token = "gho_first_token_value";
      await t.close();
    }
    const log = readFileSync(join(base, "plugins", "logs", "github.log"), "utf8").toString();
    expect(log).not.toContain("gho_");
  }, 30_000);
});

describe("the bundled GitHub code host", () => {
  test("ghcode_pull_request_opened_found_and_made_ready", async () => {
    fake.reset();
    const h = await codeHost();
    try {
      const repo = await h.resolveRepo("git@github.com:acme/app.git", o());
      expect(repo).toEqual({ host: "github.com", owner: "acme", name: "app" });
      expect(await h.resolveRepo("git@gitlab.com:acme/app.git", o())).toBeUndefined();
      if (!repo) throw new Error("no repo");
      expect(await h.defaultBranch(repo, o())).toBe("main");
      expect(await h.findPr(repo, "kodel/r_1", o())).toBeUndefined();
      const input = { head_ref: "kodel/r_1", base_ref: "main", title: "T", body: "B", draft: true };
      const pr = await h.openPr(repo, input, o());
      expect(pr).toMatchObject({ number: 1, draft: true, state: "open", head_sha: SHA });
      // A second open of the same branch finds the first.
      expect((await h.openPr(repo, input, o())).number).toBe(1);
      expect((await h.findPr(repo, "kodel/r_1", o()))?.number).toBe(1);
      expect(await h.getPr(repo, 77, o())).toBeUndefined();
      const ready = await h.ready(repo, 1, o());
      expect(ready.draft).toBe(false);
    } finally {
      await h.close();
    }
  }, 30_000);

  test("ghcode_checks_are_listed_with_required_from_protection_and_rules", async () => {
    fake.reset();
    const s = fake.state;
    s.protection.main = ["build"];
    s.rules.main = ["lint"];
    s.checkRuns[SHA] = [
      { id: 11, name: "build", status: "completed", conclusion: "success", html_url: "u1" },
      {
        id: 12,
        name: "lint",
        status: "completed",
        conclusion: "failure",
        app: { slug: "github-actions" },
      },
      { id: 13, name: "docs", status: "in_progress", conclusion: null },
    ];
    s.statuses[SHA] = [{ id: 5, context: "deploy/preview", state: "error", description: "boom" }];
    s.jobLogs["12"] = `${"x".repeat(CODE_LOG_TAIL_BYTES)}THE END`;
    s.workflowRuns[SHA] = [
      { id: 100, status: "completed", conclusion: "failure" },
      { id: 101, status: "completed", conclusion: "success" },
      { id: 102, status: "in_progress", conclusion: null },
    ];
    const h = await codeHost();
    try {
      const repo = { host: "github.com", owner: "acme", name: "app" };
      const { checks, required_known } = await h.checks(repo, SHA, o());
      expect(required_known).toBe(true);
      expect(checks.map((c) => [c.name, c.status, c.conclusion, c.required])).toEqual([
        ["build", "completed", "success", true],
        ["lint", "completed", "failure", true],
        ["docs", "in_progress", undefined, false],
        ["deploy/preview", "completed", "failure", false],
      ]);
      const logs = await h.failedLogs(repo, SHA, o());
      expect(logs.map((l) => l.name)).toEqual(["lint", "deploy/preview"]);
      expect(logs[0]?.log.length).toBe(CODE_LOG_TAIL_BYTES);
      expect(logs[0]?.log.endsWith("THE END")).toBe(true);
      expect(logs[1]?.log).toBe("boom");
      expect(await h.rerunFailed(repo, SHA, o())).toEqual({ rerun: 1 });
      expect(s.reruns).toEqual(["100"]);
      s.protection.main = "forbidden";
      expect((await h.checks(repo, SHA, o())).required_known).toBe(false);
    } finally {
      await h.close();
    }
  }, 30_000);

  test("ghcode_merge_only_the_approved_head", async () => {
    fake.reset();
    const h = await codeHost();
    try {
      const repo = { host: "github.com", owner: "acme", name: "app" };
      await h.openPr(
        repo,
        { head_ref: "kodel/r_2", base_ref: "main", title: "T", body: "", draft: false },
        o(),
      );
      const moved = await h.merge(
        repo,
        1,
        { expect_head_sha: "b".repeat(40), method: "squash" },
        o(),
      );
      expect(moved).toMatchObject({ merged: false, reason: "head_moved" });
      expect(fake.state.requests.some((r) => r.startsWith("PUT"))).toBe(false);
      fake.state.mergeAnswer = { status: 405, body: { message: "Pull Request is not mergeable" } };
      expect(await h.merge(repo, 1, { expect_head_sha: SHA, method: "squash" }, o())).toMatchObject(
        {
          merged: false,
          reason: "not_mergeable",
        },
      );
      fake.state.mergeAnswer = undefined;
      expect(await h.merge(repo, 1, { expect_head_sha: SHA, method: "squash" }, o())).toEqual({
        merged: true,
        sha: "c".repeat(40),
      });
      expect((await h.getPr(repo, 1, o()))?.state).toBe("merged");
    } finally {
      await h.close();
    }
  }, 30_000);

  test("ghcode_code_errors_carry_code_host_codes", async () => {
    fake.reset();
    const h = await codeHost();
    try {
      const repo = { host: "github.com", owner: "acme", name: "app" };
      const missing = await failure(h.defaultBranch({ ...repo, name: "gone" }, o()));
      expect(missing.code).toBe("CODE_NOT_FOUND");
      fake.state.rateLimited = "/repos/acme/app/pulls";
      const limited = await failure(h.findPr(repo, "x", o()));
      expect(limited.code).toBe("CODE_RATE_LIMITED");
      expect(limited.details?.retry_after_s).toBe(42);
      fake.state.rateLimited = undefined;
      fake.token = "gho_revoked_elsewhere";
      const wrong = "gho_something_else";
      const auth = await failure(
        pluginCodeHost({
          id: "github",
          project: PROJECT,
          entry: BUNDLED_GITHUB_ENTRY,
          store,
          secrets: new ProjectSecrets(base, PROJECT),
          hostScript: HOST_SCRIPT,
          env: env(),
          credential: async () => wrong,
        }).then((x) => x.defaultBranch(repo, o()).finally(() => x.close())),
      );
      expect(auth.code).toBe("CODE_AUTH_FAILED");
    } finally {
      fake.token = "gho_first_token_value";
      await h.close();
    }
  }, 30_000);
});

describe("the bundled plugin is part of kodel", () => {
  test("ghcode_builtin_is_trusted_without_a_record", async () => {
    const c = await store.inspect(PROJECT, "github", BUNDLED_GITHUB_ENTRY);
    expect(c.bundled).toBe(true);
    expect(c.record).toBeUndefined();
    expect(c.changed).toEqual([]);
    expect(c.summary.from).toBe(`bundled with kodel ${c.manifest.version}`);
    expect(c.summary.code_hosts).toEqual(["github.com"]);
    expect(c.root).toBe(join(bundledPluginsDir(), "github"));
    const refused = await failure(
      store.trust(PROJECT, "github", BUNDLED_GITHUB_ENTRY, { kind: "terminal" }, new Date()),
    );
    expect(refused.code).toBe("INVALID_ARGUMENTS");
    const prepared = await store.prepare(PROJECT, "github", BUNDLED_GITHUB_ENTRY);
    expect(prepared.root).toBe(c.root);
  });

  test("ghcode_bundled_version_follows_kodel", () => {
    const cli = JSON.parse(
      readFileSync(new URL("../../cli/package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const manifest = JSON.parse(
      readFileSync(join(bundledPluginsDir(), "github", "kodel-plugin.json"), "utf8"),
    ) as { version: string };
    expect(manifest.version).toBe(cli.version);
  });

  test("ghcode_project_repos_origin_first_without_credentials", async () => {
    expect(await projectRepos(root)).toEqual([
      { remote: "origin", url: "https://github.com/acme/app.git" },
      { remote: "fork", url: "git@github.com:someone/app.git" },
    ]);
    expect(await projectRepos(join(root, "missing"))).toEqual([]);
  });
});

describe("openCodeHost", () => {
  test("ghcode_open_code_host_picks_the_plugin_of_the_remote_host", async () => {
    const e = env();
    const place = await pluginPlace(root, e);
    const dir = writePlugin(
      join(base, "src", "gitea"),
      "gitea",
      `export default { setup(host) {
        host.code.provide({
          resolveRepo: async (url) => ({ host: "git.example.com", owner: "o", name: url.includes("x") ? "x" : "y" }),
          defaultBranch: async () => "trunk", findPr: async () => null, openPr: async () => null, getPr: async () => null,
          checks: async () => ({ checks: [], required_known: true }), failedLogs: async () => [],
          rerunFailed: async () => ({ rerun: 0 }), ready: async () => null,
          merge: async () => ({ merged: false, reason: "refused", message: "no" }),
        });
      } };`,
      { tasks: undefined, code: { hosts: ["git.example.com"] } },
    );
    const settings = await readProjectSettings(place.home);
    const entry = { kind: "plugin:gitea", from: dir, prefix: "GT", options: {} };
    await writeProjectSettings(place.home, {
      ...settings,
      tasks: {
        ...settings.tasks,
        sources: [...settings.tasks.sources, entry as (typeof settings.tasks.sources)[number]],
      },
    });
    const common = { base, projectRoot: root, env: e, hostScript: HOST_SCRIPT, credential };
    // Not trusted: refused with the reason, never replaced by the bundled one.
    const untrusted = await failure(
      openCodeHost({ ...common, remoteUrl: "https://git.example.com/o/x.git" }),
    );
    expect(untrusted.code).toBe("PLUGIN_UNTRUSTED");
    const stored = (await readProjectSettings(place.home)).tasks.sources.find(
      (s) => s.kind === "plugin:gitea",
    );
    await place.store.trust(
      place.project,
      "gitea",
      { ...(stored as unknown as Record<string, unknown>), kind: "plugin:gitea", from: dir },
      { kind: "terminal" },
      new Date(),
    );
    const gitea = await openCodeHost({ ...common, remoteUrl: "https://git.example.com/o/x.git" });
    try {
      expect(gitea?.plugin).toBe("gitea");
      expect(
        await gitea?.defaultBranch({ host: "git.example.com", owner: "o", name: "x" }, o()),
      ).toBe("trunk");
      // A plugin that answers what the contract cannot read fails closed.
      const bad = await failure(
        gitea?.openPr(
          { host: "git.example.com", owner: "o", name: "x" },
          { head_ref: "a", base_ref: "b", title: "t", body: "", draft: true },
          o(),
        ) ?? Promise.resolve(),
      );
      expect(bad.code).toBe("CODE_ADAPTER_FAILED");
    } finally {
      await gitea?.close();
    }
    const github = await openCodeHost({ ...common, remoteUrl: "git@github.com:acme/app.git" });
    try {
      expect(github?.plugin).toBe("github");
      expect(await github?.resolveRepo("git@github.com:acme/app.git", o())).toEqual({
        host: "github.com",
        owner: "acme",
        name: "app",
      });
    } finally {
      await github?.close();
    }
    expect(await openCodeHost({ ...common, remoteUrl: "git@gitlab.com:a/b.git" })).toBeUndefined();
    expect(await openCodeHost({ ...common, remoteUrl: "/a/local/path" })).toBeUndefined();
  }, 30_000);
});
