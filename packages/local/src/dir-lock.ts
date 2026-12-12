/**
 * A lock that is a folder (`mkdir` is atomic on every file system kodel runs on), for records several processes of
 * the node change: the leases of an area, the record of a workspace, a mirror. The folder holds the token of its
 * holder, so a holder removes only its own lock. A live holder keeps the folder's mtime fresh, so a lock whose
 * mtime is older than `staleMs` was left by a process that died holding it and is broken. Callers in one process
 * queue on an in-process mutex first, and the wait is asynchronous: the event loop never stops while a lock is held.
 */
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export interface DirLockOptions {
  now?: () => number;
  staleMs?: number;
  waitMs?: number;
}

const OWNER = "owner";
const POLL_MS = 50;

/**
 * The locks this process holds or is taking, each with the callers of this process that wait for it. A caller of the
 * same process never polls the folder of a lock this process holds: it waits for its turn here.
 */
const held = new Map<string, Array<() => void>>();

function enter(lock: string, waitMs: number): Promise<void> | undefined {
  const waiters = held.get(lock);
  if (!waiters) {
    held.set(lock, []);
    return undefined;
  }
  return new Promise<void>((done, reject) => {
    const go = () => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(() => {
      const at = waiters.indexOf(go);
      if (at >= 0) waiters.splice(at, 1);
      reject(new Error(`the lock ${lock} is held too long`));
    }, waitMs);
    waiters.push(go);
  });
}

function leave(lock: string): void {
  const next = held.get(lock)?.shift();
  if (next) next();
  else held.delete(lock);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function ownerOf(lock: string): string | undefined {
  try {
    return readFileSync(join(lock, OWNER), "utf8");
  } catch {
    return undefined;
  }
}

/** Takes the folder, or answers false when another holder has it. */
function tryTake(lock: string, token: string): boolean {
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(join(lock, OWNER), token, { mode: 0o600 });
  } catch (error) {
    rmSync(lock, { recursive: true, force: true });
    throw error;
  }
  return true;
}

/**
 * Breaks a lock judged stale. The folder is first moved aside (atomic), and removed only if it is the very folder that
 * was judged stale (same inode and same owner token: an inode is reused on some file systems); a folder another
 * breaker made meanwhile is put back, so no fresh lock is removed.
 */
function breakStale(lock: string, now: number, staleMs: number): void {
  const owner = ownerOf(lock);
  let seen: ReturnType<typeof statSync>;
  try {
    seen = statSync(lock);
  } catch {
    return; // released meanwhile
  }
  if (now - seen.mtimeMs <= staleMs) return;
  const aside = `${lock}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(lock, aside);
  } catch {
    return; // released or broken meanwhile
  }
  let moved: ReturnType<typeof statSync> | undefined;
  try {
    moved = statSync(aside);
  } catch {
    moved = undefined;
  }
  if (moved && (moved.ino !== seen.ino || moved.dev !== seen.dev || ownerOf(aside) !== owner)) {
    try {
      renameSync(aside, lock);
      return;
    } catch {
      // a third holder took the path: the moved lock is lost either way
    }
  }
  rmSync(aside, { recursive: true, force: true });
}

async function acquire(
  lock: string,
  token: string,
  now: () => number,
  staleMs: number,
  until: number,
) {
  for (;;) {
    if (tryTake(lock, token)) return;
    breakStale(lock, now(), staleMs);
    if (tryTake(lock, token)) return;
    if (now() > until) throw new Error(`the lock ${lock} is held too long`);
    await sleep(POLL_MS);
  }
}

function release(lock: string, token: string): void {
  if (ownerOf(lock) !== token) return; // a stale-lock breaker took it since
  rmSync(lock, { recursive: true, force: true });
}

export async function withDirLock<T>(
  lock: string,
  fn: () => T | Promise<T>,
  options: DirLockOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? 120_000;
  const waitMs = options.waitMs ?? 150_000;
  const until = now() + waitMs;
  const token = `${process.pid}:${randomBytes(12).toString("hex")}`;

  const key = resolve(lock);
  const turn = enter(key, waitMs);
  if (turn) await turn;
  try {
    await acquire(lock, token, now, staleMs, until);
  } catch (error) {
    leave(key);
    throw error;
  }
  const keepAlive = setInterval(
    () => {
      try {
        // The file system's clock, as `mkdir` set it: `now` only judges staleness.
        if (ownerOf(lock) === token) {
          const at = new Date();
          utimesSync(lock, at, at);
        }
      } catch {
        // the next tick tries again; a lock lost to a breaker is not ours to refresh
      }
    },
    Math.max(10, Math.floor(staleMs / 4)),
  );
  keepAlive.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(keepAlive);
    try {
      release(lock, token);
    } finally {
      leave(key);
    }
  }
}
