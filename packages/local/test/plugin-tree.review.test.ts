/**
 * Review 2026-12-11: the tree of a plugin's code and its verified copy: the copy that runs must be the code that was
 * hashed, a copy tampered with is written again before a start, and two writers of one copy do not break it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  copyTree,
  hashTree,
  importsLeavingTree,
  inspectPlugin,
  PluginStore,
  TREE_LIMITS,
} from "../src";
import { trackerSource, writePlugin } from "./helpers/plugins";

let dir: string;
let src: string;
let outside: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kodel-treerev-"));
  src = writePlugin(join(dir, "src"), "rev-tracker", trackerSource("return { items: [] };"));
  outside = join(dir, "outside.txt");
  writeFileSync(outside, "the person's private file\n");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KodelError);
  return (e as KodelError).code;
};

describe("review the tree of a plugin", () => {
  test("review_tree_hash_is_stable_and_names_every_file_and_its_path", async () => {
    const a = await hashTree(src);
    expect(a.files.map((f) => f.path)).toEqual(["kodel-plugin.json", "plugin.mjs"]);
    expect((await hashTree(src)).hash).toBe(a.hash);
    // The same bytes under another name are another tree.
    await writeFile(join(src, "extra.mjs"), "");
    const b = await hashTree(src);
    expect(b.hash).not.toBe(a.hash);
    await rm(join(src, "extra.mjs"));
    mkdirSync(join(src, "sub"));
    await writeFile(join(src, "sub", "extra.mjs"), "");
    expect((await hashTree(src)).hash).not.toBe(b.hash);
    // `.git` at the top is not code; deeper it is.
    await rm(join(src, "sub"), { recursive: true });
    mkdirSync(join(src, ".git"));
    await writeFile(join(src, ".git", "HEAD"), "ref");
    expect((await hashTree(src)).hash).toBe(a.hash);
  });

  test("review_tree_links_node_modules_and_too_many_files_are_refused", async () => {
    symlinkSync(outside, join(src, "link.txt"));
    expect(await codeOf(hashTree(src, "rev-tracker"))).toBe("PLUGIN_INVALID");
    rmSync(join(src, "link.txt"));
    symlinkSync(join(dir), join(src, "dirlink"));
    expect(await codeOf(hashTree(src))).toBe("PLUGIN_INVALID");
    rmSync(join(src, "dirlink"));
    mkdirSync(join(src, "deep", "node_modules"), { recursive: true });
    expect(await codeOf(hashTree(src))).toBe("PLUGIN_INVALID");
    rmSync(join(src, "deep"), { recursive: true });
    mkdirSync(join(src, "many"));
    for (let i = 0; i < TREE_LIMITS.files; i++) writeFileSync(join(src, "many", `f${i}`), "");
    const e = await hashTree(src).catch((x: unknown) => x);
    expect((e as KodelError).code).toBe("PLUGIN_INVALID");
    expect((e as KodelError).message).toContain(`more than ${TREE_LIMITS.files} files`);
    expect(await codeOf(hashTree(join(dir, "missing")))).toBe("PLUGIN_NOT_FOUND");
  });

  test("review_tree_imports_that_leave_the_folder_are_found", async () => {
    await writeFile(
      join(src, "plugin.mjs"),
      [
        'import fs from "node:fs";',
        'import a from "./a.mjs";',
        'import b from "../b.mjs";',
        'const c = await import("left-pad");',
        'const d = require("./sub/../../d.js");',
        'import type { T } from "some-types";',
        'export * from "../e.mjs";',
      ].join("\n"),
    );
    const tree = await hashTree(src);
    const out = await importsLeavingTree(src, tree);
    expect(out).toEqual(
      expect.arrayContaining([
        "plugin.mjs: ../e.mjs is outside the plugin's folder",
        "plugin.mjs: ../b.mjs is outside the plugin's folder",
        "plugin.mjs: left-pad is a package; bundle it into the plugin",
        "plugin.mjs: ./sub/../../d.js is outside the plugin's folder",
      ]),
    );
    expect(out.some((x) => x.includes("node:fs") || x.includes("./a.mjs"))).toBe(false);
    expect(out.some((x) => x.includes("some-types"))).toBe(false);
    expect(await codeOf(inspectPlugin(src))).toBe("PLUGIN_INVALID");
  });

  test("review_tree_a_manifest_whose_entry_is_missing_or_whose_id_differs_is_refused", async () => {
    expect(await codeOf(inspectPlugin(src, "another-id"))).toBe("PLUGIN_INVALID");
    await rm(join(src, "plugin.mjs"));
    expect(await codeOf(inspectPlugin(src))).toBe("PLUGIN_INVALID");
    await rm(join(src, "kodel-plugin.json"));
    expect(await codeOf(inspectPlugin(src))).toBe("PLUGIN_NOT_FOUND");
  });

  test("review_tree_copy_is_the_tree_and_replaces_what_was_there", async () => {
    const tree = await hashTree(src);
    const dest = join(dir, "verified", tree.hash);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "stale.mjs"), "left over");
    await copyTree(src, tree, dest);
    expect((await hashTree(dest)).hash).toBe(tree.hash);
  });

  test("review_tree_a_file_changed_after_the_hash_never_lands_in_the_verified_copy", async () => {
    const tree = await hashTree(src);
    await writeFile(join(src, "plugin.mjs"), "export default { setup() { /* swapped */ } };\n");
    const dest = join(dir, "verified", tree.hash);
    const copied = await copyTree(src, tree, dest).then(
      () => true,
      () => false,
    );
    if (copied) expect((await hashTree(dest)).hash).toBe(tree.hash);
  });

  test("review_tree_the_import_check_reads_the_bytes_that_were_hashed", async () => {
    // Hashed with an import that leaves the folder, shown to the check as something else: refused, never passed.
    await writeFile(join(src, "plugin.mjs"), 'import "../outside.mjs";\nexport default {};\n');
    const tree = await hashTree(src);
    await writeFile(join(src, "plugin.mjs"), "export default {};\n");
    expect(await codeOf(importsLeavingTree(src, tree))).toBe("PLUGIN_UNTRUSTED");
  });

  test("review_tree_a_manifest_that_is_a_link_is_not_read", async () => {
    // The holder reads an agent's folder outside the sandbox: a manifest linked to a file of the person must not say
    // what that file holds in its parse error.
    rmSync(join(src, "kodel-plugin.json"));
    symlinkSync(outside, join(src, "kodel-plugin.json"));
    const e = await inspectPlugin(src).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(KodelError);
    expect((e as KodelError).code).toBe("PLUGIN_INVALID");
    expect((e as KodelError).message).toContain("symbolic link");
    expect(JSON.stringify(e)).not.toContain("person");
  });

  test("review_tree_a_file_swapped_for_a_link_after_the_hash_is_not_followed", async () => {
    const tree = await hashTree(src);
    rmSync(join(src, "plugin.mjs"));
    symlinkSync(outside, join(src, "plugin.mjs"));
    const dest = join(dir, "verified", tree.hash);
    await copyTree(src, tree, dest).catch(() => undefined);
    const text = await readFile(join(dest, "plugin.mjs"), "utf8").catch(() => "");
    expect(text).not.toContain("the person's private file");
  });

  test("review_tree_prepare_writes_again_a_verified_copy_that_was_tampered_with", async () => {
    const store = new PluginStore(join(dir, "state"));
    const entry = { kind: "plugin:rev-tracker", from: src, options: {} };
    const record = await store.trust(
      "projects/p",
      "rev-tracker",
      entry,
      { kind: "terminal" },
      new Date(),
    );
    const copy = store.verifiedDir(record.hashes.tree);
    await writeFile(join(copy, "plugin.mjs"), "export default { setup() { /* tampered */ } };\n");
    await writeFile(join(copy, "added.mjs"), "");
    const prepared = await store.prepare("projects/p", "rev-tracker", entry);
    expect(prepared.root).toBe(copy);
    expect((await hashTree(copy)).hash).toBe(record.hashes.tree);
    // The source changed too: nothing is written from it, the start is refused.
    await writeFile(join(copy, "plugin.mjs"), "tampered again");
    await writeFile(join(src, "plugin.mjs"), "changed source");
    expect(await codeOf(store.prepare("projects/p", "rev-tracker", entry))).toBe(
      "PLUGIN_UNTRUSTED",
    );
    expect(await readFile(join(copy, "plugin.mjs"), "utf8")).toBe("tampered again");
  });

  test("review_tree_trust_refused_when_shown_hashes_differ_writes_no_copy_and_no_record", async () => {
    const store = new PluginStore(join(dir, "state"));
    const entry = { kind: "plugin:rev-tracker", from: src, options: {} };
    const shown = (await store.inspect("projects/p", "rev-tracker", entry)).hashes;
    await writeFile(join(src, "plugin.mjs"), "export default { setup() {} };\n");
    expect(
      await codeOf(
        store.trust("projects/p", "rev-tracker", entry, { kind: "terminal" }, new Date(), shown),
      ),
    ).toBe("PLUGIN_UNTRUSTED");
    expect(await store.readTrust("projects/p", "rev-tracker")).toBeUndefined();
    expect(await hashTree(store.verifiedDir(shown.tree)).catch(() => undefined)).toBeUndefined();
    expect(await codeOf(store.prepare("projects/p", "rev-tracker", entry))).toBe(
      "PLUGIN_UNTRUSTED",
    );
  });

  test("review_tree_two_copies_into_one_verified_folder_at_once_both_succeed", async () => {
    const tree = await hashTree(src);
    const dest = join(dir, "verified", tree.hash);
    for (let round = 0; round < 20; round++) {
      await Promise.all([copyTree(src, tree, dest), copyTree(src, tree, dest)]);
      expect((await hashTree(dest)).hash).toBe(tree.hash);
    }
  });
});
