import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { fetchGitSource, PluginSecrets, PluginStore, pluginEntriesOf } from "../src/plugins";
import { trackerSource, writePlugin } from "./helpers/plugins";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kodel-trust-"));
  dirs.push(d);
  return d;
};

const PROJECT = "projects/p1";
const options = {
  schema: { type: "object", properties: { space: { type: "string" } }, required: ["space"] },
};

function setup() {
  const base = tmp();
  const store = new PluginStore(base);
  const dir = writePlugin(
    store.localDir("acme"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    {
      options: options.schema,
      env: ["ACME_TOKEN"],
    },
  );
  const entry = {
    kind: "plugin:acme",
    from: dir,
    options: { space: "ENG" },
    create: "off",
    transition: "off",
  };
  return { base, store, dir, entry };
}

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

const NOW = new Date("2026-12-05T12:00:00Z");

describe("trust", () => {
  test("pc62_declared_untrusted_plugin_not_started", async () => {
    const { store, entry } = setup();
    const e = await failure(store.prepare(PROJECT, "acme", entry));
    expect(e.code).toBe("PLUGIN_UNTRUSTED");
    expect(e.details?.command).toBe("kodel plugin trust acme");
  });

  test("pc62_verified_copy_is_what_runs", async () => {
    const { store, entry, base } = setup();
    const rec = await store.trust(PROJECT, "acme", entry, { kind: "terminal" }, NOW);
    const p = await store.prepare(PROJECT, "acme", entry);
    expect(p.root).toBe(join(base, "verified", rec.hashes.tree));
    expect(readFileSync(p.entry, "utf8")).toContain("setup(host)");
    // A copy changed behind kodel's back is written again from the source that still matches.
    writeFileSync(p.entry, "tampered");
    const again = await store.prepare(PROJECT, "acme", entry);
    expect(readFileSync(again.entry, "utf8")).toContain("setup(host)");
  });

  test("pc62_changed_code_not_started", async () => {
    const { store, entry, dir } = setup();
    await store.trust(PROJECT, "acme", entry, { kind: "terminal" }, NOW);
    writeFileSync(
      join(dir, "plugin.mjs"),
      `${readFileSync(join(dir, "plugin.mjs"), "utf8")}\n// more`,
    );
    const e = await failure(store.prepare(PROJECT, "acme", entry));
    expect(e.code).toBe("PLUGIN_UNTRUSTED");
    expect(e.details?.changed).toEqual(["code"]);
  });

  test("pc62_changed_options_not_started", async () => {
    const { store, entry } = setup();
    await store.trust(PROJECT, "acme", entry, { kind: "terminal" }, NOW);
    const e = await failure(
      store.prepare(PROJECT, "acme", { ...entry, options: { space: "OPS" } }),
    );
    expect(e.details?.changed).toEqual(["config"]);
  });

  test("pc62_changed_source_policy_not_started", async () => {
    const { store, entry } = setup();
    await store.trust(PROJECT, "acme", entry, { kind: "terminal" }, NOW);
    for (const change of [
      { create: "agent" },
      { transition: "agent" },
      { pass_env: ["ACME_TOKEN"] },
      { prefix: "X" },
    ]) {
      const e = await failure(store.prepare(PROJECT, "acme", { ...entry, ...change }));
      expect(e.details?.changed).toEqual(["config"]);
    }
  });

  test("pc62_trust_call_refused_when_hashes_changed_since_shown", async () => {
    const { store, entry, dir } = setup();
    const shown = (await store.inspect(PROJECT, "acme", entry)).hashes;
    writeFileSync(join(dir, "extra.mjs"), "export const x = 1;");
    const e = await failure(
      store.trust(PROJECT, "acme", entry, { kind: "device", device: "d1" }, NOW, shown),
    );
    expect(e.code).toBe("PLUGIN_UNTRUSTED");
    expect(await store.readTrust(PROJECT, "acme")).toBeUndefined();
  });

  test("pc62_device_trust_records_the_device", async () => {
    const { store, entry } = setup();
    const shown = (await store.inspect(PROJECT, "acme", entry)).hashes;
    await store.trust(PROJECT, "acme", entry, { kind: "device", device: "d1" }, NOW, shown);
    expect((await store.readTrust(PROJECT, "acme"))?.via).toEqual({ kind: "device", device: "d1" });
  });

  test("pc62_trust_store_beside_not_inside_history_base", async () => {
    const { store, entry, base } = setup();
    await store.trust(PROJECT, "acme", entry, { kind: "terminal" }, NOW);
    const file = store.trustFile(PROJECT, "acme");
    expect(file.startsWith(join(base, "trust"))).toBe(true);
    expect(file.startsWith(join(base, "projects"))).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("pc62_trust_is_per_project", async () => {
    const { store, entry } = setup();
    await store.trust(PROJECT, "acme", entry, { kind: "terminal" }, NOW);
    expect((await failure(store.prepare("projects/p2", "acme", entry))).code).toBe(
      "PLUGIN_UNTRUSTED",
    );
  });

  test("pc62_import_outside_folder_refused", async () => {
    const { store, entry, dir } = setup();
    writeFileSync(
      join(dir, "plugin.mjs"),
      `import x from "left-pad";\nimport y from "../other.mjs";\nexport default {};`,
    );
    const e = await failure(store.inspect(PROJECT, "acme", entry));
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.details?.issues).toHaveLength(2);
  });

  test("pc62_type_only_import_is_not_a_package", async () => {
    const { store, entry, dir } = setup();
    writeFileSync(
      join(dir, "types.ts"),
      `import type { KodelPlugin } from "@kodel-ai/pipeline-core/plugins";\nexport type { TaskSchema } from "@kodel-ai/pipeline-core";\nexport type P = KodelPlugin;\n`,
    );
    await store.inspect(PROJECT, "acme", entry);
    // A type import cannot hide a real one written after it.
    writeFileSync(join(dir, "types.ts"), `import type X\nimport y from "left-pad";\n`);
    const e = await failure(store.inspect(PROJECT, "acme", entry));
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain("left-pad");
  });

  test("pc62_symlink_and_node_modules_refused", async () => {
    const { store, entry, dir } = setup();
    symlinkSync("/etc/hosts", join(dir, "hosts"));
    mkdirSync(join(dir, "node_modules"));
    const e = await failure(store.inspect(PROJECT, "acme", entry));
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.details?.issues).toHaveLength(2);
  });

  test("pc62_id_must_match_the_source", async () => {
    const { store, entry } = setup();
    const e = await failure(store.inspect(PROJECT, "other", { ...entry, kind: "plugin:other" }));
    expect(e.code).toBe("PLUGIN_INVALID");
  });

  test("pc62_bad_options_refused_before_trust", async () => {
    const { store, entry } = setup();
    const e = await failure(store.inspect(PROJECT, "acme", { ...entry, options: {} }));
    expect(e.code).toBe("CONFIG_INVALID");
  });

  test("pc62_plugin_entries_of_settings", () => {
    expect(
      pluginEntriesOf({
        tasks: {
          sources: [{ kind: "local" }, { kind: "plugin:a", from: "/x" }, { kind: "plugin:b" }],
        },
      }).map((e) => e.id),
    ).toEqual(["a"]);
  });
});

describe("secrets", () => {
  test("pc62_secret_store_write_only_and_outside_history_base", async () => {
    const base = tmp();
    const s = new PluginSecrets(base);
    await s.set("acme", "ACME_TOKEN", "tok-1");
    expect(await s.status("acme", ["ACME_TOKEN", "OTHER"])).toEqual({
      ACME_TOKEN: true,
      OTHER: false,
    });
    expect(statSync(s.file("acme")).mode & 0o777).toBe(0o600);
    expect(s.file("acme").startsWith(join(base, "secrets"))).toBe(true);
    await s.set("acme", "ACME_TOKEN", undefined);
    expect(await s.status("acme", ["ACME_TOKEN"])).toEqual({ ACME_TOKEN: false });
  });

  test("pc62_store_value_wins_over_node_environment", async () => {
    const s = new PluginSecrets(tmp());
    await s.set("acme", "ACME_TOKEN", "from-store");
    expect(
      await s.valuesFor("acme", ["ACME_TOKEN", "B"], { ACME_TOKEN: "env", B: "b", C: "c" }),
    ).toEqual({
      ACME_TOKEN: "from-store",
      B: "b",
    });
  });

  test("pc62_secret_names_and_values_checked", async () => {
    const s = new PluginSecrets(tmp());
    expect((await failure(s.set("acme", "lower", "x"))).code).toBe("INVALID_ARGUMENTS");
    expect((await failure(s.set("acme", "A", "two\nlines"))).code).toBe("INVALID_ARGUMENTS");
  });
});

describe("git source", () => {
  test("pc62_git_source_fetched_without_hooks_or_submodules", async () => {
    const base = tmp();
    const repo = join(tmp(), "repo");
    writePlugin(
      repo,
      "acme",
      trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    );
    const g = (...a: string[]) =>
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], {
        cwd: repo,
        encoding: "utf8",
      });
    g("init", "-q", "-b", "main");
    g("add", ".");
    g("commit", "-q", "-m", "one");
    // A hook in the repository is never run: hooks are not cloned, and the clone runs none of its own.
    const store = new PluginStore(base);
    const commit = await fetchGitSource(store, "acme", repo, "main");
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    const dir = store.gitDir("acme", commit);
    expect(statSync(join(dir, "kodel-plugin.json")).isFile()).toBe(true);
    expect(() => statSync(join(dir, ".git"))).toThrow();
    const entry = { kind: "plugin:acme", from: `git:${repo}#${commit}` };
    const c = await store.inspect(PROJECT, "acme", entry);
    expect(c.from).toMatchObject({ kind: "git", commit });
    // A short commit of the same repository and a tag resolve too.
    g("tag", "v1");
    expect(await fetchGitSource(store, "acme", repo, "v1")).toBe(commit);
    expect(await fetchGitSource(store, "acme", repo, commit.slice(0, 12))).toBe(commit);
  });

  test("pc62_git_url_with_credentials_refused", async () => {
    const e = await failure(
      fetchGitSource(new PluginStore(tmp()), "acme", "https://me:tok@example.com/r.git", "main"),
    );
    expect(e.code).toBe("CONFIG_INVALID");
  });
});
