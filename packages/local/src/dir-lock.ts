/**
 * A lock that is a folder (`mkdir` is atomic on every file system kodel runs on), for records several processes of
 * the node change: the leases of an area, the record of a workspace. A lock older than `staleMs` was left by a process
 * that died holding it and is broken.
 */
import { mkdirSync, rmdirSync, statSync } from "node:fs";

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface DirLockOptions {
  now?: () => number;
  staleMs?: number;
  waitMs?: number;
}

export async function withDirLock<T>(
  lock: string,
  fn: () => T | Promise<T>,
  options: DirLockOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? 120_000;
  const until = now() + (options.waitMs ?? 150_000);
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (now() - statSync(lock).mtimeMs > staleMs) rmdirSync(lock);
      } catch {
        // released meanwhile
      }
      if (now() > until) throw new Error(`the lock ${lock} is held too long`);
      sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // a stale-lock breaker took it
    }
  }
}
