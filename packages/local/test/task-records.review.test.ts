import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { fileTaskMoveStore, fileTaskProvenanceStore } from "../src";

// review: kodel's own records of a task (`tasks/provenance-store.ts`, `tasks/move-store.ts`): the lock of a
// provenance record under concurrent marks, its fail-closed read, and keys that try to leave the folder.

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "kodel-taskrec-")));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const recordFile = (source: string, file: string) => join(folder, source, file);

describe("review task provenance", () => {
  test("review_task_provenance_concurrent_marks_and_an_approval_are_all_kept", async () => {
    let tick = Date.parse("2026-12-11T10:00:00Z");
    const store = fileTaskProvenanceStore(folder, () => tick++);
    await Promise.all([
      store.created("tracker", "T-1", "run-1"),
      store.edited("tracker", "T-1"),
      store.edited("tracker", "T-1"),
      store.approve("tracker", "T-1", 0),
      store.edited("tracker", "T-1"),
    ]);
    const record = await store.read("tracker", "T-1");
    expect(record?.created_by).toBe("agent");
    expect(record?.created_in_run).toBe("run-1");
    expect(record?.created_at).toBeString();
    expect(record?.agent_edited_at).toBeString();
    expect(record?.approved_at).toBeString();
    // The lock beside the record is gone and no temporary file is left.
    expect(await readdir(join(folder, "tracker"))).toEqual(["T-1.yaml"]);
  });

  test("review_task_provenance_an_approval_is_later_than_every_mark_even_when_the_clock_stands_still", async () => {
    const at = Date.parse("2026-12-11T10:00:00Z");
    const store = fileTaskProvenanceStore(folder, () => at);
    await store.created("tracker", "T-1", undefined);
    await store.edited("tracker", "T-1");
    const approved = await store.approve("tracker", "T-1", at + 5_000);
    const approvedAt = Date.parse(approved.approved_at ?? "");
    expect(approvedAt).toBeGreaterThan(Date.parse(approved.agent_edited_at ?? ""));
    expect(approvedAt).toBeGreaterThan(at + 5_000);
  });

  test("review_task_provenance_a_record_that_cannot_be_read_is_an_agent_s_task", async () => {
    await mkdir(join(folder, "tracker"), { recursive: true });
    await writeFile(recordFile("tracker", "T-1.yaml"), "created_by: [not, a, record]\n");
    expect(await fileTaskProvenanceStore(folder).read("tracker", "T-1")).toEqual({
      created_by: "agent",
    });
    await writeFile(recordFile("tracker", "T-2.yaml"), ": : not yaml : [\n");
    expect(await fileTaskProvenanceStore(folder).read("tracker", "T-2")).toEqual({
      created_by: "agent",
    });
  });

  test("review_task_provenance_a_record_of_a_newer_format_is_an_agent_s_task", async () => {
    await mkdir(join(folder, "tracker"), { recursive: true });
    await writeFile(
      recordFile("tracker", "T-1.yaml"),
      "v: 99\napproved_at: 2026-12-11T10:00:00Z\n",
    );
    expect(await fileTaskProvenanceStore(folder).read("tracker", "T-1")).toEqual({
      created_by: "agent",
    });
  });

  test("review_task_provenance_keys_and_sources_never_leave_the_folder", async () => {
    const store = fileTaskProvenanceStore(join(folder, "records"));
    await store.created("../up", "../../escape", undefined);
    await store.created("tracker", "..", undefined);
    // Everything stays under the records folder.
    expect((await readdir(folder)).sort()).toEqual(["records"]);
    expect((await store.read("../up", "../../escape"))?.created_by).toBe("agent");
    expect((await store.read("tracker", ".."))?.created_by).toBe("agent");
    expect(await store.read("tracker", "other")).toBeUndefined();
  });

  test("review_task_provenance_a_stale_lock_left_by_a_dead_process_is_broken", async () => {
    await mkdir(join(folder, "tracker"), { recursive: true });
    const lock = recordFile("tracker", "T-1.yaml.lock");
    await writeFile(lock, "999999");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const store = fileTaskProvenanceStore(folder);
    await store.edited("tracker", "T-1");
    expect((await store.read("tracker", "T-1"))?.agent_edited_at).toBeString();
    expect(await readdir(join(folder, "tracker"))).toEqual(["T-1.yaml"]);
  });

  test("review_task_provenance_a_live_lock_of_another_process_is_waited_for_then_refused", async () => {
    await mkdir(join(folder, "tracker"), { recursive: true });
    const lock = recordFile("tracker", "T-1.yaml.lock");
    await writeFile(lock, "999999");
    const store = fileTaskProvenanceStore(folder);
    const error = await store.approve("tracker", "T-1", 0).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(KodelError);
    expect((error as KodelError).code).toBe("TASK_ADAPTER_FAILED");
    // Neither the other process's lock nor a record was touched.
    expect(await readdir(join(folder, "tracker"))).toEqual(["T-1.yaml.lock"]);
  }, 15_000);
});

describe("review task moves", () => {
  test("review_task_moves_a_move_is_read_back_and_an_unknown_key_moves_nothing", async () => {
    const store = fileTaskMoveStore(folder, () => Date.parse("2026-12-11T10:00:00Z"));
    await store.moved({
      from: { source: "local", key: "TASK-1" },
      to: { source: "github", key: "42" },
      by: "person",
    });
    const move = await store.read("TASK-1");
    expect(move?.at).toBe("2026-12-11T10:00:00.000Z");
    expect(move?.to.key).toBe("42");
    expect(await store.read("TASK-2")).toBeUndefined();
  });

  test("review_task_moves_a_record_that_cannot_be_read_moves_nothing", async () => {
    await writeFile(join(folder, "TASK-1.yaml"), "from: nonsense\n");
    expect(await fileTaskMoveStore(folder).read("TASK-1")).toBeUndefined();
  });

  test("review_task_moves_a_key_never_leaves_the_folder", async () => {
    const records = join(folder, "moves");
    const store = fileTaskMoveStore(records);
    await store.moved({
      from: { source: "local", key: "../../escape" },
      to: { source: "github", key: "1" },
      by: "agent",
    });
    expect(await readdir(folder)).toEqual(["moves"]);
    expect((await store.read("../../escape"))?.to.key).toBe("1");
  });
});
