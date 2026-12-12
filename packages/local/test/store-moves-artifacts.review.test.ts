/**
 * Two reads of the file store the global review found untested: a run's task key read where the task lives now
 * (`movedTask`, the moves of a published task), and `readArtifact`, which trusts a journal's ref only as far as its
 * shape (no other folder, no link, no folder, nothing over the size it is asked for).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunState, TaskMove } from "@kodel-ai/pipeline-core";
import { FileStore, type RunMeta } from "../src";

const RUN = "r_000000001_aaaa";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-store-moves-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const meta: RunMeta = {
  v: 2,
  runId: RUN,
  pipeline: "feature",
  task: "add a limit",
  specHash: "h",
  createdAt: 1000,
};

const state = (over: Partial<RunState> = {}): RunState => ({
  v: 3,
  runId: RUN,
  epoch: 1,
  task: "add a limit",
  specHash: "h",
  status: "running",
  startedAt: 0,
  nodes: {},
  active: [],
  trail: [],
  pauses: [],
  nextVisitId: 1,
  seq: 0,
  ...over,
});

const move = (from: string, to: string): TaskMove => ({
  from: { source: "local", key: from },
  to: { source: "github", key: to },
  at: "2026-12-01T00:00:00.000Z",
  by: "person",
});

function storeWith(moves: Record<string, TaskMove | Error>) {
  const asked: string[] = [];
  const store = new FileStore({
    root: dir,
    taskMoves: {
      read: async (key: string) => {
        asked.push(key);
        const found = moves[key];
        if (found instanceof Error) throw found;
        return found;
      },
    },
  });
  return { store, asked };
}

describe("review a live run's task key follows the task's moves", () => {
  test("review_store_a_moved_task_is_read_under_its_key_now_and_the_file_keeps_the_old_one", async () => {
    const { store } = storeWith({
      "TASK-1": move("TASK-1", "acme/app#7"),
      "acme/app#7": move("acme/app#7", "acme/other#3"),
    });
    await store.createRun(meta);
    await store.writeState(RUN, state({ taskKey: "TASK-1" }));
    expect((await store.readState(RUN))?.taskKey).toBe("acme/other#3");
    const raw = await store.readStateRaw(RUN);
    expect(raw?.state.taskKey).toBe("acme/other#3");
    // The bytes on disk are what was written: the move is a reading, never a rewrite of the history.
    const onDisk = JSON.parse(await readFile(join(store.runDir(RUN), "state.json"), "utf8"));
    expect(onDisk.taskKey).toBe("TASK-1");
  });

  test("review_store_a_task_never_moved_and_a_run_with_no_task_are_read_as_they_are", async () => {
    const { store, asked } = storeWith({});
    await store.createRun(meta);
    await store.writeState(RUN, state({ taskKey: "TASK-1" }));
    expect((await store.readState(RUN))?.taskKey).toBe("TASK-1");
    expect(asked).toEqual(["TASK-1"]);
    await store.writeState(RUN, state());
    expect((await store.readState(RUN))?.taskKey).toBeUndefined();
    expect(asked).toEqual(["TASK-1"]);
  });

  test("review_store_a_move_record_that_cannot_be_read_stops_the_trail_where_it_is", async () => {
    const { store } = storeWith({
      "TASK-1": move("TASK-1", "acme/app#7"),
      "acme/app#7": new Error("the record is broken"),
    });
    await store.createRun(meta);
    await store.writeState(RUN, state({ taskKey: "TASK-1" }));
    expect((await store.readState(RUN))?.taskKey).toBe("acme/app#7");
  });

  test("review_store_moves_that_go_round_in_a_circle_end", async () => {
    const { store } = storeWith({
      "TASK-1": move("TASK-1", "acme/app#7"),
      "acme/app#7": move("acme/app#7", "TASK-1"),
    });
    await store.createRun(meta);
    await store.writeState(RUN, state({ taskKey: "TASK-1" }));
    expect((await store.readState(RUN))?.taskKey).toBe("acme/app#7");
  });

  test("review_store_without_moves_the_key_is_the_runs", async () => {
    const store = new FileStore({ root: dir });
    await store.createRun(meta);
    await store.writeState(RUN, state({ taskKey: "TASK-1" }));
    expect((await store.readState(RUN))?.taskKey).toBe("TASK-1");
  });
});

describe("review readArtifact trusts a ref only as far as its shape", () => {
  test("review_store_read_artifact_reads_what_write_artifact_kept", async () => {
    const store = new FileStore({ root: dir });
    await store.createRun(meta);
    const { ref } = await store.writeArtifact(RUN, "build", 1, "command", "it printed this");
    expect(await store.readArtifact(RUN, ref)).toBe("it printed this");
  });

  test("review_store_read_artifact_refuses_a_ref_of_another_shape", async () => {
    const store = new FileStore({ root: dir });
    await store.createRun(meta);
    await writeFile(join(store.runDir(RUN), "state.json"), "{}");
    await mkdir(join(store.runDir(RUN), "artifacts"), { recursive: true });
    await writeFile(join(store.runDir(RUN), "artifacts", "x.log"), "not a txt");
    for (const ref of [
      "state.json",
      "artifacts/../state.json",
      "artifacts/..txt",
      "artifacts/x.log",
      "artifacts/sub/x.txt",
      "/etc/passwd",
      "artifacts/x.txt\n",
      "./artifacts/x.txt",
    ]) {
      expect(await store.readArtifact(RUN, ref)).toBeUndefined();
    }
  });

  test("review_store_read_artifact_does_not_follow_a_link_or_read_a_folder", async () => {
    const store = new FileStore({ root: dir });
    await store.createRun(meta);
    const outside = join(dir, "secret.txt");
    await writeFile(outside, "outside the run");
    const artifacts = join(store.runDir(RUN), "artifacts");
    await mkdir(join(artifacts, "folder.txt"), { recursive: true });
    await symlink(outside, join(artifacts, "link.txt"));
    expect(await store.readArtifact(RUN, "artifacts/link.txt")).toBeUndefined();
    expect(await store.readArtifact(RUN, "artifacts/folder.txt")).toBeUndefined();
    expect(await store.readArtifact(RUN, "artifacts/missing.txt")).toBeUndefined();
  });

  test("review_store_read_artifact_refuses_a_file_over_the_size_asked", async () => {
    const store = new FileStore({ root: dir });
    await store.createRun(meta);
    const { ref } = await store.writeArtifact(RUN, "build", 1, "check0", "x".repeat(100));
    expect(await store.readArtifact(RUN, ref, 99)).toBeUndefined();
    expect(await store.readArtifact(RUN, ref, 100)).toBe("x".repeat(100));
  });
});
