import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirLock } from "../src/dir-lock";

// review: the folder lock that guards the leases of an area and the record of a workspace (`dir-lock.ts`).

let dir: string;
let lock: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-dirlock-")));
  lock = join(dir, "area.lock");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("review dir-lock", () => {
  test("review_dir_lock_holds_the_folder_while_the_work_runs_and_frees_it_after", async () => {
    let seen = false;
    const value = await withDirLock(lock, () => {
      seen = existsSync(lock);
      return 42;
    });
    expect(value).toBe(42);
    expect(seen).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test("review_dir_lock_is_freed_when_the_work_throws", async () => {
    await expect(
      withDirLock(lock, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(lock)).toBe(false);
    // And it can be taken again at once.
    expect(await withDirLock(lock, () => "again")).toBe("again");
  });

  test("review_dir_lock_an_error_other_than_a_held_lock_is_not_waited_out", async () => {
    const missingParent = join(dir, "no-such-folder", "x.lock");
    let ran = false;
    await expect(
      withDirLock(missingParent, () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(ran).toBe(false);
  });

  test("review_dir_lock_a_fresh_lock_of_another_holder_is_not_broken_and_times_out", async () => {
    mkdirSync(lock);
    let ran = false;
    await expect(
      withDirLock(
        lock,
        () => {
          ran = true;
        },
        { waitMs: 0 },
      ),
    ).rejects.toThrow("held too long");
    expect(ran).toBe(false);
    // The other holder's lock is still there.
    expect(existsSync(lock)).toBe(true);
  });

  test("review_dir_lock_a_lock_older_than_stale_ms_is_broken_and_taken", async () => {
    mkdirSync(lock);
    const later = Date.now() + 10 * 60_000;
    const value = await withDirLock(lock, () => existsSync(lock), {
      now: () => later,
      staleMs: 1_000,
      waitMs: 5_000,
    });
    expect(value).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test("review_dir_lock_a_second_caller_in_the_same_process_waits_for_the_first_to_finish", async () => {
    const order: string[] = [];
    const first = withDirLock(lock, async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("first:end");
    });
    const second = withDirLock(
      lock,
      () => {
        order.push("second");
      },
      { waitMs: 2_000 },
    );
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second"]);
  });

  test("review_dir_lock_the_old_holder_does_not_remove_the_lock_of_the_one_that_broke_it", async () => {
    const releaseFirst = deferred();
    const releaseSecond = deferred();
    const first = withDirLock(lock, () => releaseFirst.promise);
    // The second caller sees the first's lock as stale (a long fetch) and takes it.
    const second = withDirLock(lock, () => releaseSecond.promise, {
      now: () => Date.now() + 10 * 60_000,
      staleMs: 1_000,
    });
    releaseFirst.resolve();
    await first;
    // The second still works under the lock: it must still be there.
    expect(existsSync(lock)).toBe(true);
    releaseSecond.resolve();
    await second;
  });

  test("review_dir_lock_a_holder_does_not_remove_a_lock_another_process_took_after_breaking_it", async () => {
    await withDirLock(lock, () => {
      // Another process judged this lock stale, broke it and took the folder with its own token.
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), "999999:other");
    });
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe("999999:other");
  });

  test("review_dir_lock_a_live_holder_keeps_its_lock_fresh", async () => {
    await withDirLock(
      lock,
      async () => {
        utimesSync(lock, new Date(0), new Date(0));
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(statSync(lock).mtimeMs).toBeGreaterThan(0);
      },
      { staleMs: 40 },
    );
  });

  test("review_dir_lock_a_caller_of_the_same_process_times_out_in_the_queue", async () => {
    const release = deferred();
    const first = withDirLock(lock, () => release.promise);
    await expect(withDirLock(lock, () => "never", { waitMs: 30 })).rejects.toThrow("held too long");
    release.resolve();
    await first;
    expect(await withDirLock(lock, () => "after")).toBe("after");
  });
});
