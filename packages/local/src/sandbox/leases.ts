/**
 * Who uses an area's container (TASK-M4CA). Several sessions may work in one area (a session started in a run's
 * worktree, the steps of a run): the container must outlive all of them, not the first that ends. Each holder takes a
 * lease, a file named for it in `<state base>/sandbox/leases/<container>/`; the container is removed with the last
 * live lease, and the sweep keeps a container that has one even while its engine sleeps between turns. A lease of a
 * process that is gone does not count: a holder that died never blocks the removal.
 *
 * Taking a lease and the check-then-remove of the last one run under one lock per area, so a session that starts
 * while the last one ends either is seen by it or finds the container gone and makes a new one.
 */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const LEASES = join("sandbox", "leases");
/** A lock older than this was left by a process that died in it (the removal of a container takes under a minute). */
const STALE_LOCK_MS = 120_000;
const LOCK_WAIT_MS = 150_000;

export interface AreaLease {
  /** Ends this lease; runs `whenLast` (under the lock) when no other live lease of the area is left. */
  end(whenLast: () => void | Promise<void>): Promise<void>;
}

export interface LeaseDeps {
  /** Whether a process is alive (tests). */
  alive?: (pid: number) => boolean;
  pid?: number;
  now?: () => number;
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it is there, it is someone else's
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const KEY = /^[a-z0-9-]{1,80}$/;

function dirOf(stateBase: string, key: string): string {
  if (!KEY.test(key)) throw new Error(`sandbox lease: bad key ${key}`);
  return join(stateBase, LEASES, key);
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

async function withLock<T>(dir: string, now: () => number, fn: () => T | Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, ".lock");
  const until = now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmdirSync(lock);
      } catch {
        // released meanwhile
      }
      if (now() > until) throw new Error("sandbox lease: the area's lock is held too long");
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

/** The pids of the live leases of an area; the leases of dead processes are removed on the way. */
export function liveLeases(stateBase: string, key: string, deps: LeaseDeps = {}): number[] {
  const alive = deps.alive ?? pidAlive;
  let names: string[] = [];
  try {
    names = readdirSync(dirOf(stateBase, key));
  } catch {
    return [];
  }
  const out: number[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const file = join(dirOf(stateBase, key), name);
    let pid = Number.NaN;
    try {
      pid = Number((JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown }).pid);
    } catch {
      // half written: its holder is taking it under the lock, or died doing so
    }
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) out.push(pid);
    else if (!Number.isNaN(pid)) rmSync(file, { force: true });
  }
  return out;
}

/** Takes a lease of an area for this process. */
export async function takeLease(
  stateBase: string,
  key: string,
  deps: LeaseDeps = {},
): Promise<AreaLease> {
  const now = deps.now ?? Date.now;
  const pid = deps.pid ?? process.pid;
  const dir = dirOf(stateBase, key);
  const file = join(dir, `${pid}-${randomUUID()}`);
  await withLock(dir, now, () => {
    writeFileSync(file, JSON.stringify({ pid, at: now() }), { mode: 0o600, flag: "wx" });
  });
  let ended = false;
  return {
    async end(whenLast) {
      if (ended) return;
      ended = true;
      await withLock(dir, now, async () => {
        rmSync(file, { force: true });
        if (liveLeases(stateBase, key, deps).length === 0) await whenLast();
      });
    },
  };
}
