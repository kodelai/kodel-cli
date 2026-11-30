/**
 * File-system hints for the event source (TASK-VAKC): a change under the runs, the tasks or the
 * session records says "look now" instead of at the next safety look. A hint is never the truth: the
 * source reads the disk, and a hint that is missed is caught by the look every 5 s.
 *
 * macOS watches each folder with its subfolders. Linux has no such watch: the folder of the runs is
 * watched for new runs, and the folder of each open run for its state (written as a temporary file and
 * a rename in that folder) and its journal (appended to). Nothing is watched on Windows or under Bun.
 */
import { watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { MONITOR_LIMITS, RUN_ID_PATTERN } from "@kodel-ai/pipeline-core";

/** What changed: runs (by id), the tasks, or something that asks for a whole look. */
export type EventHint = { runs: string[] } | "tasks" | "full";

export interface HintWatcher {
  close(): void;
}

/** `fs.watch`, as much of it as is used; a test gives its own. Throws when the folder cannot be watched. */
export type HintWatch = (
  dir: string,
  options: { recursive: boolean },
  onChange: (file: string | undefined) => void,
  onError: (error: unknown) => void,
) => HintWatcher;

export interface EventHintsOptions {
  /** The folder that holds one folder per run (`StoragePlace.runsRoot`). */
  runsRoot: string;
  /** The folder of the task files, when the tracker keeps them in the project (`tasksFolder`). */
  tasksDir?: string;
  /** The folder of the session records of this checkout (`SessionPlace.dir`). */
  sessionsDir?: string;
  platform?: NodeJS.Platform;
  /** Whether the process runs under Bun, whose `fs.watch` gives neither events nor errors here. */
  bun?: boolean;
  watch?: HintWatch;
  /** The clock the pauses between two tries are counted on. */
  now?: () => number;
  onHint(hint: EventHint): void;
  /** Why nothing, or not everything, is watched; `undefined` once all that can be watched is. */
  onOff(detail: string | undefined): void;
}

export interface EventHints {
  /** The runs that are open now: on Linux each has its own watcher, closed when the run is read ended. */
  openRuns(runIds: readonly string[]): void;
  /** Called at every safety look: opens what is not watched yet and tries again what failed, with a growing pause. */
  tick(): void;
  /** How many watchers are open. */
  watching(): number;
  close(): void;
}

const nodeWatch: HintWatch = (dir, options, onChange, onError) => {
  const watcher = fsWatch(dir, { recursive: options.recursive, persistent: false });
  watcher.on("change", (_event, file) =>
    onChange(typeof file === "string" && file !== "" ? file : undefined),
  );
  watcher.on("error", onError);
  return watcher;
};

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const EVERY = `looking every ${MONITOR_LIMITS.safetyMs / 1000} s`;

interface Target {
  key: string;
  dir: string;
  recursive: boolean;
  hint(file: string | undefined): EventHint | undefined;
  watcher?: HintWatcher;
  /** Set while the folder could not be watched for a reason other than not being there. */
  failed?: { retryAt: number; gapMs: number; why: string };
  /**
   * A watcher opened after a failure, not believed yet: where the system refuses a watch only after it
   * was opened (macOS in a sandbox) every try would look like a success and the pauses would not grow.
   */
  proving?: number;
}

/**
 * Open the watchers. Each folder is opened on its own: one that is not there is no failure (it is tried
 * again at every tick, so a folder made later is watched), and one that fails leaves the others
 * watching and is tried again after 5 s, 10 s, … up to `watchRetryMaxMs`.
 */
export function openEventHints(options: EventHintsOptions): EventHints {
  const platform = options.platform ?? process.platform;
  const bun = options.bun ?? process.versions.bun !== undefined;
  const watch = options.watch ?? nodeWatch;
  const clock = options.now ?? Date.now;
  if (platform === "win32" || bun) {
    options.onOff(`file-system events are not used ${bun ? "under Bun" : "on Windows"}; ${EVERY}`);
    return { openRuns: () => undefined, tick: () => undefined, watching: () => 0, close() {} };
  }
  const recursive = platform === "darwin";
  const firstOf = (file: string) => file.split(/[\\/]/)[0] ?? "";
  const targets = new Map<string, Target>();
  let closed = false;
  let said: string | undefined | null = null;

  const report = () => {
    const failed = [...targets.values()].find((target) => target.failed !== undefined)?.failed;
    const detail = failed === undefined ? undefined : `${failed.why}; ${EVERY}`;
    if (detail === said) return;
    said = detail;
    options.onOff(detail);
  };

  const open = (target: Target) => {
    if (closed || target.watcher !== undefined) return;
    if (target.failed !== undefined && clock() < target.failed.retryAt) return;
    const fail = (error: unknown) => {
      target.watcher?.close();
      delete target.watcher;
      delete target.proving;
      if (closed || !targets.has(target.key)) return;
      if (isMissing(error)) {
        delete target.failed;
        return;
      }
      const gapMs = Math.min(
        target.failed === undefined ? MONITOR_LIMITS.safetyMs : target.failed.gapMs * 2,
        MONITOR_LIMITS.watchRetryMaxMs,
      );
      target.failed = { retryAt: clock() + gapMs, gapMs, why: messageOf(error) };
    };
    try {
      target.watcher = watch(
        target.dir,
        { recursive: target.recursive },
        (file) => {
          if (closed) return;
          const hint = target.hint(file);
          if (hint !== undefined) options.onHint(hint);
        },
        (error) => {
          fail(error);
          report();
        },
      );
      // A retry that opened is believed when it is still open a safety look later.
      if (target.failed !== undefined) target.proving = clock() + MONITOR_LIMITS.safetyMs;
    } catch (error) {
      fail(error);
    }
  };

  const add = (target: Target) => {
    targets.set(target.key, target);
    open(target);
  };

  add({
    key: "runs",
    dir: options.runsRoot,
    recursive,
    hint(file) {
      if (file === undefined) return "full";
      const runId = firstOf(file);
      return RUN_ID_PATTERN.test(runId) ? { runs: [runId] } : undefined;
    },
  });
  if (options.tasksDir !== undefined) {
    add({ key: "tasks", dir: options.tasksDir, recursive, hint: () => "tasks" });
  }
  if (options.sessionsDir !== undefined) {
    add({
      key: "sessions",
      dir: options.sessionsDir,
      recursive,
      // A session that came or went; what it writes inside its folder is read at the safety look.
      hint: (file) => (file === undefined || firstOf(file) === file ? "full" : undefined),
    });
  }
  report();

  return {
    openRuns(runIds) {
      if (closed || recursive) return;
      const wanted = new Set(runIds.filter((runId) => RUN_ID_PATTERN.test(runId)));
      for (const [key, target] of targets) {
        if (!key.startsWith("run:") || wanted.has(key.slice(4))) continue;
        target.watcher?.close();
        targets.delete(key);
      }
      for (const runId of wanted) {
        if (targets.has(`run:${runId}`)) continue;
        add({
          key: `run:${runId}`,
          dir: join(options.runsRoot, runId),
          recursive: false,
          hint: () => ({ runs: [runId] }),
        });
      }
      report();
    },
    tick() {
      for (const target of targets.values()) {
        if (target.proving !== undefined && clock() >= target.proving) {
          delete target.proving;
          delete target.failed;
        }
        open(target);
      }
      report();
    },
    watching: () => [...targets.values()].filter((target) => target.watcher !== undefined).length,
    close() {
      closed = true;
      for (const target of targets.values()) target.watcher?.close();
      targets.clear();
    },
  };
}
