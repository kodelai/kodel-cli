import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bringPipelines,
  MAX_PIPELINE_VERSIONS,
  pipelineVersions,
  pipelineVersionText,
  recordPipelineVersion,
  textHash,
  writeAtomic,
} from "../src";

// review: the versions the node keeps of a pipeline (`pipeline-store.ts`): their index, its refusals, the limit, the
// texts read back by name and number, and two saves at once.

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "kodel-pstore-")));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const indexPath = (name: string) => join(folder, "pipeline-versions", name, "versions.json");

const writeIndex = async (name: string, text: string) => {
  await mkdir(join(folder, "pipeline-versions", name), { recursive: true });
  await writeFile(indexPath(name), text);
};

describe("review pipeline versions", () => {
  test("review_pipeline_versions_none_kept_reads_as_an_empty_list", async () => {
    expect(await pipelineVersions(folder, "dev")).toEqual([]);
    expect(await pipelineVersionText(folder, "dev", 1)).toBeUndefined();
  });

  test("review_pipeline_versions_a_save_keeps_the_text_it_replaces_first_and_only_once", async () => {
    const first = await recordPipelineVersion(folder, "dev", {
      text: "b",
      by: "person",
      at: 10,
      before: "a",
    });
    expect(first.n).toBe(2);
    // The text before is the last kept now: it is not kept again.
    const second = await recordPipelineVersion(folder, "dev", {
      text: "c",
      by: "agent",
      at: 20,
      before: "b",
      summary: "why",
    });
    expect(second).toEqual({ n: 3, at: 20, by: "agent", hash: textHash("c"), summary: "why" });
    const versions = await pipelineVersions(folder, "dev");
    expect(versions.map((v) => [v.n, v.by])).toEqual([
      [1, "before"],
      [2, "person"],
      [3, "agent"],
    ]);
    expect(await pipelineVersionText(folder, "dev", 1)).toBe("a");
    expect(await pipelineVersionText(folder, "dev", 3)).toBe("c");
  });

  test("review_pipeline_versions_a_number_that_is_not_a_positive_integer_reads_nothing", async () => {
    await recordPipelineVersion(folder, "dev", { text: "a", by: "person", at: 1 });
    for (const n of [0, -1, 1.5, Number.NaN]) {
      expect(await pipelineVersionText(folder, "dev", n)).toBeUndefined();
    }
  });

  test("review_pipeline_versions_an_index_of_another_format_is_refused_not_read_as_empty", async () => {
    await writeIndex("dev", JSON.stringify({ v: 2, versions: [] }));
    await expect(pipelineVersions(folder, "dev")).rejects.toThrow("not a list of versions");
    await expect(
      recordPipelineVersion(folder, "dev", { text: "a", by: "person", at: 1 }),
    ).rejects.toThrow("not a list of versions");
    // Nothing was written over the index this kodel cannot read.
    expect(JSON.parse(await readFile(indexPath("dev"), "utf8"))).toEqual({ v: 2, versions: [] });
  });

  test("review_pipeline_versions_an_index_that_is_not_json_is_refused", async () => {
    await writeIndex("dev", "{not json");
    await expect(pipelineVersions(folder, "dev")).rejects.toThrow();
    await expect(
      recordPipelineVersion(folder, "dev", { text: "a", by: "person", at: 1 }),
    ).rejects.toThrow();
    expect(await readFile(indexPath("dev"), "utf8")).toBe("{not json");
  });

  // Bug (review 2026-12-11): the entries of versions.json are not validated, so a bad `n` makes the next number "91"; enable with the fix
  test.skip("review_pipeline_versions_an_index_with_entries_of_the_wrong_shape_is_refused", async () => {
    await writeIndex("dev", JSON.stringify({ v: 1, versions: [{ n: "9" }] }));
    await expect(pipelineVersions(folder, "dev")).rejects.toThrow();
  });

  test("review_pipeline_versions_a_versions_folder_that_is_a_link_is_refused", async () => {
    const elsewhere = join(folder, "elsewhere");
    await mkdir(elsewhere);
    await mkdir(join(folder, "pipeline-versions"), { recursive: true });
    await symlink(elsewhere, join(folder, "pipeline-versions", "dev"));
    await expect(
      recordPipelineVersion(folder, "dev", { text: "a", by: "person", at: 1 }),
    ).rejects.toThrow("not a folder of its own");
    expect(await readdir(elsewhere)).toEqual([]);
  });

  test("review_pipeline_versions_only_the_newest_are_kept_and_the_oldest_texts_removed", async () => {
    for (let i = 1; i <= MAX_PIPELINE_VERSIONS + 2; i++) {
      await recordPipelineVersion(folder, "dev", { text: `t${i}`, by: "person", at: i });
    }
    const versions = await pipelineVersions(folder, "dev");
    expect(versions).toHaveLength(MAX_PIPELINE_VERSIONS);
    expect(versions[0]?.n).toBe(3);
    expect(versions.at(-1)?.n).toBe(MAX_PIPELINE_VERSIONS + 2);
    expect(await pipelineVersionText(folder, "dev", 1)).toBeUndefined();
    expect(await pipelineVersionText(folder, "dev", 2)).toBeUndefined();
    expect(await pipelineVersionText(folder, "dev", 3)).toBe("t3");
    const files = await readdir(join(folder, "pipeline-versions", "dev"));
    expect(files.filter((f) => f.endsWith(".yaml"))).toHaveLength(MAX_PIPELINE_VERSIONS);
    expect(files.some((f) => f.includes(".tmp-"))).toBe(false);
  });

  // Bug (review 2026-12-11): two saves at once both read the same index and write the same `<n>.yaml`, one version is lost; enable with the fix
  test.skip("review_pipeline_versions_two_saves_at_once_keep_two_versions", async () => {
    await Promise.all([
      recordPipelineVersion(folder, "dev", { text: "one", by: "person", at: 1 }),
      recordPipelineVersion(folder, "dev", { text: "two", by: "person", at: 2 }),
    ]);
    const versions = await pipelineVersions(folder, "dev");
    expect(versions.map((v) => v.n)).toEqual([1, 2]);
    const texts = [
      await pipelineVersionText(folder, "dev", 1),
      await pipelineVersionText(folder, "dev", 2),
    ].sort();
    expect(texts).toEqual(["one", "two"]);
  });

  // Bug (review 2026-12-11): the name of a pipeline is not checked, so `..` reads a `<n>.yaml` outside the versions folder; enable with the fix
  test.skip("review_pipeline_versions_a_name_that_leaves_the_folder_reads_nothing", async () => {
    await mkdir(join(folder, "secret"), { recursive: true });
    await writeFile(join(folder, "secret", "1.yaml"), "not a version");
    expect(await pipelineVersionText(folder, "../secret", 1)).toBeUndefined();
    expect(await pipelineVersions(folder, "../../x")).toEqual([]);
  });
});

describe("review pipeline files", () => {
  test("review_pipeline_files_write_atomic_replaces_the_file_with_its_mode_and_leaves_no_temporary", async () => {
    const path = join(folder, "dev.yaml");
    await writeFile(path, "old");
    await writeAtomic(path, "new", 0o640);
    expect(await readFile(path, "utf8")).toBe("new");
    expect((await lstat(path)).mode & 0o777).toBe(0o640);
    expect(await readdir(folder)).toEqual(["dev.yaml"]);
  });

  test("review_pipeline_files_write_atomic_into_a_missing_folder_fails_and_writes_nothing", async () => {
    await expect(writeAtomic(join(folder, "missing", "dev.yaml"), "x")).rejects.toThrow();
    expect(await readdir(folder)).toEqual([]);
  });

  test("review_pipeline_files_bring_copies_only_plain_pipeline_files_and_never_over_existing_ones", async () => {
    const from = join(folder, "from");
    const to = join(folder, "to");
    await mkdir(from);
    await writeFile(join(from, "b.yml"), "b");
    await writeFile(join(from, "a.yaml"), "a");
    await writeFile(join(from, "notes.txt"), "n");
    await mkdir(join(from, "dir.yaml"));
    await writeFile(join(folder, "outside"), "secret");
    await symlink(join(folder, "outside"), join(from, "link.yaml"));
    expect(await bringPipelines(from, to)).toEqual(["a.yaml", "b.yml"]);
    expect((await readdir(to)).sort()).toEqual(["a.yaml", "b.yml"]);
    // A place that already has pipelines is left as it is.
    await writeFile(join(from, "c.yaml"), "c");
    expect(await bringPipelines(from, to)).toEqual([]);
    expect((await readdir(to)).sort()).toEqual(["a.yaml", "b.yml"]);
  });

  test("review_pipeline_files_bring_from_a_missing_folder_copies_nothing", async () => {
    expect(await bringPipelines(join(folder, "none"), join(folder, "to"))).toEqual([]);
    expect(await readdir(folder)).toEqual([]);
  });
});
