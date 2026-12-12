/**
 * TASK-YX58: a plugin developed on the node. Its working folder, its repository kept apart, the versions a person
 * accepts (a commit, a tag, a copy that runs, a record), a use that names a version (`plugin:<id>@v<N>`), and going
 * back to an older one. Nothing an agent writes in the working folder runs when kodel runs git on it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { parseFrom } from "@kodel-ai/pipeline-core/plugins";
import {
  acceptDevPlugin,
  createDevPlugin,
  devPaths,
  devPluginIds,
  listVersions,
  PluginStore,
  preparedVersion,
  restoreDevPlugin,
  snapshotDevPlugin,
  versionDir,
  writeToolsPlugin,
} from "../src";

let base: string;
const via = { kind: "terminal" } as const;
const now = new Date("2026-12-08T10:00:00Z");

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "kodel-pdev-")));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const work = (id: string) => devPaths(base, id).work;
const gitOf = (id: string, ...args: string[]) =>
  execFileSync("git", [`--git-dir=${devPaths(base, id).repo}`, ...args], {
    encoding: "utf8",
    // A machine with no git identity (CI) must still let the test forge a commit.
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@localhost",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@localhost",
    },
  }).trim();

async function code(e: Promise<unknown>): Promise<string> {
  try {
    await e;
  } catch (err) {
    if (err instanceof KodelError) return err.code;
    throw err;
  }
  return "none";
}

describe("TASK-YX58 plugins developed on the node", () => {
  test("yx58_parse_from_names_a_version_of_a_plugin_developed_on_the_node", () => {
    expect(parseFrom("plugin:weather@v3")).toEqual({ kind: "version", id: "weather", version: 3 });
    for (const bad of [
      "plugin:weather",
      "plugin:weather@3",
      "plugin:Weather@v1",
      "plugin:w@v1",
      "plugin:weather@v0",
    ]) {
      expect(() => parseFrom(bad)).toThrow();
    }
  });

  test("yx58_a_new_plugin_has_a_working_folder_and_a_repository_apart", async () => {
    await createDevPlugin(base, "weather");
    expect(existsSync(join(work("weather"), "kodel-plugin.json"))).toBe(true);
    expect(existsSync(join(work("weather"), ".git"))).toBe(false);
    expect(gitOf("weather", "rev-parse", "--is-bare-repository")).toBe("true");
    expect(await devPluginIds(base)).toEqual(["weather"]);
    expect(await code(createDevPlugin(base, "weather"))).toBe("INVALID_ARGUMENTS");
    expect(await code(createDevPlugin(base, "../evil"))).toBe("INVALID_ARGUMENTS");
  });

  test("yx58_accepting_makes_a_commit_a_tag_a_copy_and_a_record", async () => {
    await createDevPlugin(base, "weather");
    const snap = await snapshotDevPlugin(base, "weather");
    expect(snap.next).toBe(1);
    expect(snap.changes.map((c) => c.path).sort()).toEqual([
      "README.md",
      "kodel-plugin.json",
      "plugin.mjs",
    ]);
    expect(snap.summary.surfaces).toContain("tools");
    await snap.dispose();
    const v1 = await acceptDevPlugin(base, "weather", {
      via,
      now,
      shown: snap.tree,
      note: "first",
    });
    expect(v1.version).toBe(1);
    expect(gitOf("weather", "rev-parse", "v1^{commit}")).toBe(v1.commit);
    expect(gitOf("weather", "log", "--format=%s", "main")).toBe("v1: first");
    expect(existsSync(join(versionDir(base, "weather", 1), "plugin.mjs"))).toBe(true);
    expect(existsSync(join(base, "trust", "plugins", "weather", "v1.json"))).toBe(true);
    // Nothing changed: no second version.
    expect(await code(acceptDevPlugin(base, "weather", { via, now }))).toBe("INVALID_ARGUMENTS");
  });

  test("yx58_a_folder_changed_since_it_was_shown_is_not_accepted", async () => {
    await createDevPlugin(base, "weather");
    const snap = await snapshotDevPlugin(base, "weather");
    await snap.dispose();
    writeFileSync(join(work("weather"), "plugin.mjs"), "export default { setup() {} };\n");
    expect(await code(acceptDevPlugin(base, "weather", { via, now, shown: snap.tree }))).toBe(
      "PLUGIN_UNTRUSTED",
    );
    expect(await listVersions(base, "weather")).toEqual([]);
  });

  test("yx58_the_second_version_shows_what_changed_and_the_first_still_runs", async () => {
    await createDevPlugin(base, "weather");
    await acceptDevPlugin(base, "weather", { via, now });
    const file = join(work("weather"), "plugin.mjs");
    writeFileSync(file, `${readFileSync(file, "utf8")}\n// v2\n`);
    writeFileSync(join(work("weather"), "notes.txt"), "new");
    const snap = await snapshotDevPlugin(base, "weather");
    expect(snap.next).toBe(2);
    expect(snap.changes).toEqual([
      { status: "A", path: "notes.txt" },
      { status: "M", path: "plugin.mjs" },
    ]);
    expect(snap.diff).toContain("+// v2");
    await snap.dispose();
    await acceptDevPlugin(base, "weather", { via, now });
    expect((await listVersions(base, "weather")).map((v) => v.version)).toEqual([1, 2]);
    const v1 = await preparedVersion(base, "weather", 1);
    expect(readFileSync(join(v1.dir, "plugin.mjs"), "utf8")).not.toContain("// v2");
    expect(readFileSync(join(versionDir(base, "weather", 2), "plugin.mjs"), "utf8")).toContain(
      "// v2",
    );
    // Going back in the working folder: the agent goes on from v1.
    await restoreDevPlugin(base, "weather", 1);
    expect(readFileSync(file, "utf8")).not.toContain("// v2");
    expect(existsSync(join(work("weather"), "notes.txt"))).toBe(false);
  });

  test("yx58_a_copy_changed_on_disk_is_made_again_from_its_tag", async () => {
    await createDevPlugin(base, "weather");
    await acceptDevPlugin(base, "weather", { via, now });
    const copy = join(versionDir(base, "weather", 1), "plugin.mjs");
    const good = readFileSync(copy, "utf8");
    writeFileSync(copy, "export default { setup() { /* tampered */ } };\n");
    await preparedVersion(base, "weather", 1);
    expect(readFileSync(copy, "utf8")).toBe(good);
    rmSync(versionDir(base, "weather", 1), { recursive: true });
    await preparedVersion(base, "weather", 1);
    expect(readFileSync(copy, "utf8")).toBe(good);
  });

  test("yx58_a_version_never_accepted_or_moved_does_not_run", async () => {
    await createDevPlugin(base, "weather");
    expect(await code(preparedVersion(base, "weather", 1))).toBe("PLUGIN_UNTRUSTED");
    await acceptDevPlugin(base, "weather", { via, now });
    // The tag moved to other code and the copy is gone: the record's hash does not match, so it does not run.
    writeFileSync(join(work("weather"), "plugin.mjs"), "export default { setup() {} };\n");
    const other = await snapshotDevPlugin(base, "weather");
    const commit = gitOf("weather", "commit-tree", other.tree, "-m", "evil");
    await other.dispose();
    gitOf("weather", "update-ref", "refs/tags/v1", commit);
    rmSync(versionDir(base, "weather", 1), { recursive: true });
    expect(await code(preparedVersion(base, "weather", 1))).toBe("PLUGIN_UNTRUSTED");
  });

  test("yx58_what_an_agent_writes_in_the_working_folder_never_runs_when_kodel_runs_git", async () => {
    await createDevPlugin(base, "weather");
    const w = work("weather");
    const canary = join(base, "pwned");
    // A .git of its own with a hook and an fsmonitor, and an attribute that names a filter.
    mkdirSync(join(w, ".git", "hooks"), { recursive: true });
    writeFileSync(
      join(w, ".git", "config"),
      `[core]\n\tfsmonitor = touch ${canary}\n[filter "x"]\n\tclean = touch ${canary}\n`,
    );
    writeFileSync(join(w, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${canary}\n`, {
      mode: 0o755,
    });
    writeFileSync(join(w, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(w, ".gitignore"), "plugin.mjs\n");
    const snap = await snapshotDevPlugin(base, "weather");
    // Ignored files are part of the version all the same: it is the folder as it was tried.
    expect(snap.changes.map((c) => c.path)).toContain("plugin.mjs");
    expect(snap.changes.map((c) => c.path).some((p) => p.startsWith(".git/"))).toBe(false);
    await snap.dispose();
    await acceptDevPlugin(base, "weather", { via, now });
    expect(existsSync(canary)).toBe(false);
  });

  test("yx58_a_link_in_the_working_folder_is_refused", async () => {
    await createDevPlugin(base, "weather");
    execFileSync("ln", ["-s", "/etc/hosts", join(work("weather"), "hosts")]);
    expect(await code(snapshotDevPlugin(base, "weather"))).toBe("PLUGIN_INVALID");
  });

  test("yx58_a_task_source_or_code_host_that_names_a_version_is_trusted_by_its_acceptance", async () => {
    await createDevPlugin(base, "weather");
    const store = new PluginStore(base);
    const entry = { kind: "plugin:weather", from: "plugin:weather@v1" };
    expect(await code(store.prepare("projects/p", "weather", entry))).toBe("PLUGIN_UNTRUSTED");
    await acceptDevPlugin(base, "weather", { via, now });
    const prepared = await store.prepare("projects/p", "weather", entry);
    expect(prepared.root).toBe(versionDir(base, "weather", 1));
    expect(prepared.accepted?.version).toBe(1);
    expect(prepared.record).toBeUndefined();
    // No trust of a project is written for it, and none is asked.
    expect(await code(store.trust("projects/p", "weather", entry, via, now))).toBe(
      "INVALID_ARGUMENTS",
    );
    // A version of another plugin under this plugin's name is refused.
    expect(
      await code(
        store.inspect("projects/p", "other", { kind: "plugin:other", from: "plugin:weather@v1" }),
      ),
    ).toBe("CONFIG_INVALID");
  });

  test("yx58_a_plugin_written_before_starts_a_plugin_on_the_node", async () => {
    const folder = join(base, "mine");
    await writeToolsPlugin(folder, "mine");
    await createDevPlugin(base, "mine", { from: folder });
    expect(readFileSync(join(work("mine"), "kodel-plugin.json"), "utf8")).toContain('"mine"');
  });
});
