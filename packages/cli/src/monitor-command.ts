/**
 * `kodel monitor` (TASK-VAKC): one line for each new thing that waits for the person and for each run
 * that started or ended, from the shared event source. It is an agent's command: it reads, and it
 * writes nothing but its output.
 *
 * Under a tool that watches a command's output every write wakes the agent, so one batch is one
 * write, with its cursor, and a stream that has nothing to tell writes nothing. The process that
 * calls this exits right after it, so every write is awaited; a write that fails ends the watch and
 * nothing is written after it.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CONFIG_FILE,
  createEventSource,
  type EventLook,
  type EventSource,
  type FollowEnd,
  followEvents,
  type LocalPipelineHost,
  loadConfig,
  monitorDeps,
  openTaskService,
  resolveBase,
  type StoragePlace,
  serveDaemonOf,
  servePlace,
  serveTasksOf,
  sessionAgents,
  sessionPlace,
} from "@kodel-ai/local";
import {
  type CursorBase,
  encodeCursorBase,
  isInboxFact,
  MONITOR_LIMITS,
  type MonitorFact,
  type MonitorOff,
  monitorInitialJson,
  monitorInitialLine,
  monitorJson,
  monitorLine,
  monitorOffJson,
  monitorOffLine,
  monitorRedaction,
  monitorText,
  type SessionListEntry,
  startMonitorBase,
} from "@kodel-ai/pipeline-core";
import type { ServeWorkerView } from "@kodel-ai/pipeline-core/serve";
import { pipesAdapter } from "./agent-commands";
import { serveWorkerOf } from "./worker-factory";
import { workerRunOf } from "./worker-launcher";
import { workerStatusOf } from "./worker-launcher-session";

/** How long `--once` stays when nothing happens, in seconds: a night, as `kodel wait`. */
export const MONITOR_TIMEOUT_S = 28_800;

export const MONITOR_EXIT = {
  /** A batch was told, the stream was stopped by a signal, or the process that started it is gone. */
  ok: 0,
  /** An error, a failed write of the output included. */
  failed: 1,
  /** `--once` gave up: `still waiting`. */
  gaveUp: 2,
  /** Start it again with the last cursor: the project config or kodel itself changed. */
  again: 3,
} as const;

export interface MonitorFlags {
  once: boolean;
  initial: boolean;
  since?: string;
  /** Whole seconds; 0 is no limit. Only `--once` gives up. */
  timeoutS: number;
  json: boolean;
}

/** The flags as the command line gave them, or why they are refused. */
export function monitorFlags(opts: {
  once?: boolean;
  initial?: boolean;
  since?: string;
  timeout?: string;
  json?: boolean;
}): { ok: true; flags: MonitorFlags } | { ok: false; message: string } {
  const once = opts.once === true;
  let timeoutS = MONITOR_TIMEOUT_S;
  if (opts.timeout !== undefined) {
    if (!once) {
      return {
        ok: false,
        message:
          "--timeout goes with --once: a stream runs until it is stopped. Start it with --once, or without --timeout",
      };
    }
    if (!/^\d+$/.test(opts.timeout.trim())) {
      return {
        ok: false,
        message: `--timeout is a whole number of seconds, 0 for no limit; "${monitorText(opts.timeout, (text) => text)}" is not`,
      };
    }
    timeoutS = Number(opts.timeout);
  }
  return {
    ok: true,
    flags: {
      once,
      initial: opts.initial === true,
      ...(opts.since === undefined ? {} : { since: opts.since }),
      timeoutS,
      json: opts.json === true,
    },
  };
}

export function describeDuration(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}min`;
  return `${seconds}s`;
}

/** What a look at the monitor's own ground says: start again, or a config that cannot be read. */
export interface RestartCheck {
  changed?: "config" | "kodel";
  /** Why the project config cannot be read; the monitor goes on with the one it started with. */
  off?: string;
}

const RESTART_TEXT: Record<NonNullable<RestartCheck["changed"]>, string> = {
  config: "the project config changed",
  kodel: "kodel was updated",
};

/**
 * Whether the monitor outlived what it was started with: the bytes of the project config (its rules,
 * the place of the history) and the file kodel runs from (its size and time: a new build reads formats
 * this process takes for unreadable). The first call is what later calls are compared with.
 */
export function restartProbe(input: {
  configFile: string;
  /** The file kodel was started from (`process.argv[1]`); without one only the config is watched. */
  selfFile?: string;
}): () => Promise<RestartCheck> {
  const configNow = async (): Promise<{ hash: string } | { error: string }> => {
    try {
      return {
        hash: createHash("sha256")
          .update(await readFile(input.configFile))
          .digest("hex"),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { hash: "absent" };
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };
  const selfNow = async (): Promise<string> => {
    if (input.selfFile === undefined) return "";
    try {
      const info = await stat(input.selfFile);
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return "absent";
    }
  };
  let config: string | undefined;
  let self: string | undefined;
  return async () => {
    const out: RestartCheck = {};
    const selfIs = await selfNow();
    if (self === undefined) self = selfIs;
    else if (selfIs !== self) out.changed = "kodel";
    const configIs = await configNow();
    if ("error" in configIs) {
      out.off = `the project config cannot be read (${configIs.error}): going on with the one read at the start`;
    } else if (config === undefined) {
      config = configIs.hash;
    } else if (configIs.hash !== config) {
      out.changed = "config";
    }
    return out;
  };
}

export interface MonitorDeps {
  source: EventSource;
  flags: MonitorFlags;
  /** The host's redaction. One that throws is rules that could not be read: titles are left out from then on. */
  redact: (text: string) => string;
  /** `false` when the caller knows the redaction rules could not be read: no free text is shown. */
  titles?: boolean;
  /** One write of the output, done when the text is handed over; it rejects when the output is closed. */
  write: (text: string) => Promise<void>;
  err: (text: string) => void;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The signal to stop: the cursor is written and the code is 0. */
  signal: AbortSignal;
  /** The pid of the process that started this one (`process.ppid`); without it nothing is checked. */
  parent?: () => number;
  restart?: () => Promise<RestartCheck>;
}

const PARENT_GONE = "parent";

/** The watch. The answer is the exit code. */
export async function runMonitor(deps: MonitorDeps): Promise<number> {
  const L = MONITOR_LIMITS;
  const { source, flags, now } = deps;
  const guard = monitorRedaction(deps.redact, { titles: deps.titles !== false });
  const { redact } = guard;
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  if (deps.signal.aborted) stop.abort();
  else deps.signal.addEventListener("abort", onSignal, { once: true });

  const say = (value: Record<string, unknown>, plain: string) =>
    flags.json ? JSON.stringify(value) : plain;
  const line = {
    cursor: (cursor: string) => say({ kind: "cursor", cursor }, `cursor ${cursor}`),
    event: (fact: MonitorFact) =>
      guard.text((r, text) => say(monitorJson(fact, r, text), monitorLine(fact, r, text))),
    off: (off: MonitorOff) => say(monitorOffJson(off, redact), monitorOffLine(off, redact)),
    initial: (facts: readonly MonitorFact[]) =>
      guard.text((r, text) =>
        say(monitorInitialJson(facts, r, text), monitorInitialLine(facts, r, text)),
      ),
    still: (seconds: number) =>
      say(
        { kind: "still_waiting", seconds },
        `still waiting: nothing happened in ${describeDuration(seconds)}. Not watching any more.`,
      ),
  };

  let broken = false;
  let lastCursor: string | undefined;
  let untitled = deps.titles === false;
  /** One record: its lines in one write. After a write that failed nothing is written. */
  const put = async (lines: string[], cursor?: string): Promise<void> => {
    if (!untitled && !guard.titles()) {
      // Said once, where the person reads the errors; the lines themselves stay the contract's.
      untitled = true;
      deps.err(
        "kodel: the project's redaction rules cannot be applied: titles and other free text are left out of the lines\n",
      );
    }
    if (broken) return;
    const all = cursor === undefined ? lines : [...lines, line.cursor(cursor)];
    if (all.length === 0) return;
    try {
      await deps.write(`${all.join("\n")}\n`);
      if (cursor !== undefined) lastCursor = cursor;
    } catch {
      broken = true;
      stop.abort();
    }
  };

  const startedAt = now();
  // `null`: not remembered yet. A wrapper that starts the command may leave within the first moments;
  // the parent is whoever it is once they have passed, and a command without one is never ended by this.
  let parent: number | undefined | null = null;
  const parentGone = (): boolean => {
    if (deps.parent === undefined) return false;
    if (parent === null) {
      if (now() - startedAt < L.parentGraceMs) return false;
      const pid = deps.parent();
      parent = pid > 1 ? pid : undefined;
      return false;
    }
    return parent !== undefined && deps.parent() !== parent;
  };
  const onLook = async (look: EventLook): Promise<string | undefined> => {
    if (parentGone()) return PARENT_GONE;
    if (!look.full || deps.restart === undefined) return undefined;
    const check = await deps.restart();
    if (check.off !== undefined) look.off.push({ part: "config", detail: check.off });
    return check.changed;
  };

  try {
    let base: CursorBase;
    let owed: MonitorOff[] = [];
    let quietOnly = false;
    const opened = flags.since === undefined ? undefined : source.open(flags.since);
    if (opened !== undefined && !opened.ok) {
      deps.err(
        `kodel: this cursor cannot be used here: ${opened.why}. Start again with: kodel monitor --once --initial\n`,
      );
      return MONITOR_EXIT.failed;
    }
    await deps.restart?.();

    if (opened === undefined || flags.initial) {
      const look = await source.look();
      let cursor: string;
      let said: MonitorOff[] = [];
      if (opened === undefined) {
        if (!look.runs.read) {
          // "From now" needs a now: with no list of runs everything there is would be told as new later.
          const why = look.off.find((off) => off.part === "runs")?.detail;
          deps.err(
            `kodel: cannot watch the runs: ${monitorText(why ?? "the runs cannot be read", redact, 200)}\n`,
          );
          return MONITOR_EXIT.failed;
        }
        const started = startMonitorBase(look, monitorDeps);
        base = started.base;
        cursor = started.cursor;
        said = started.said;
      } else {
        base = opened.base;
        cursor = encodeCursorBase(base, monitorDeps);
      }
      const waiting = [
        ...look.parts.runs.facts,
        ...look.parts.tracker.facts,
        ...look.parts.agents.facts,
      ]
        .filter(isInboxFact)
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      if (flags.once) {
        await put([
          line.cursor(cursor),
          ...said.map(line.off),
          ...(flags.initial ? [line.initial(waiting)] : []),
        ]);
        lastCursor = cursor;
        // A summary that names something is a batch: what comes in the quiet window joins it.
        quietOnly = flags.initial && waiting.length > 0;
      } else if (flags.initial && waiting.length > 0) {
        await put([...said.map(line.off), line.initial(waiting)], cursor);
      } else {
        owed = said;
      }
    } else {
      base = opened.base;
      if (flags.once) await put([], encodeCursorBase(base, monitorDeps));
    }
    if (broken) return MONITOR_EXIT.failed;

    const end: FollowEnd = await followEvents(source, {
      base,
      owed,
      signal: stop.signal,
      now,
      sleep: deps.sleep,
      once: flags.once,
      timeoutMs: quietOnly ? L.quietMs : flags.once ? flags.timeoutS * 1000 : 0,
      onLook,
      onBatch: (batch) =>
        put(
          [
            ...batch.said.map(line.off),
            // Rules that fail on one line take the titles out of every line of the batch.
            ...guard.text(() => batch.events.map(line.event)),
          ],
          batch.cursor,
        ),
    });
    if (broken) return MONITOR_EXIT.failed;

    /** What the cursor counts as said and no batch carried, then the cursor, unless it was just written. */
    const finish = async (extra: string[] = []) => {
      const lines = [...end.said.map(line.off), ...extra];
      if (lines.length > 0 || end.cursor !== lastCursor) await put(lines, end.cursor);
    };
    switch (end.why) {
      case "once":
      case "aborted":
        await finish();
        return broken ? MONITOR_EXIT.failed : MONITOR_EXIT.ok;
      case "timeout":
        if (quietOnly) {
          await finish();
          return broken ? MONITOR_EXIT.failed : MONITOR_EXIT.ok;
        }
        await finish([line.still(flags.timeoutS)]);
        return broken ? MONITOR_EXIT.failed : MONITOR_EXIT.gaveUp;
      case "down":
        await finish();
        if (broken) return MONITOR_EXIT.failed;
        deps.err(
          `kodel: cannot watch the runs: ${monitorText(end.detail ?? "the runs cannot be read", redact, 200)}\n`,
        );
        return MONITOR_EXIT.failed;
      case "stopped":
        await finish();
        // Whoever read the output is gone with the parent: a cursor that could not be written is no error.
        if (end.detail === PARENT_GONE) return MONITOR_EXIT.ok;
        if (broken) return MONITOR_EXIT.failed;
        deps.err(
          `kodel: ${RESTART_TEXT[end.detail === "kodel" ? "kodel" : "config"]}; start the monitor again with the last cursor\n`,
        );
        return MONITOR_EXIT.again;
    }
  } finally {
    deps.signal.removeEventListener("abort", onSignal);
  }
}

/**
 * The event source as the command builds it: the tracker when tasks are on, the session records through
 * their list alone (nothing here can start, stop or settle an agent), the daemon's record, and the
 * folders to take file-system events from.
 */
export async function openMonitorSource(input: {
  host: LocalPipelineHost;
  root: string;
  dataDir: string;
  place: StoragePlace;
  environment: Record<string, string | undefined>;
  launcher: { exec: string; args: string[] };
  now?: () => number;
}): Promise<EventSource> {
  const { root, dataDir, environment } = input;
  const base = resolveBase(environment);
  let tasks: Parameters<typeof createEventSource>[0]["tasks"];
  let trackerKind: string | undefined;
  let tasksDir: string | undefined;
  try {
    const opened = await openTaskService({ storeRoot: dataDir, env: environment });
    tasks = serveTasksOf(opened.service);
    // Only a project whose tasks are all local files is read at every look; another tracker is asked less often.
    const kinds = new Set(opened.settings.sources.map((source) => source.kind));
    trackerKind = kinds.size === 1 ? [...kinds][0] : "several";
    if (trackerKind === "local") tasksDir = opened.folder;
  } catch (error) {
    // A tracker that cannot be opened is a part this watch does not see, not a project without tasks.
    const fail = async (): Promise<never> => {
      throw error;
    };
    tasks = { list: fail, get: fail };
  }
  // A config that cannot be read leaves no limit to judge a quiet agent by: the rule is off, and said to be.
  const stalled = await loadConfig(dataDir).then(
    (config) => ({ afterS: config.serve.stalled_after_s, off: undefined }),
    (error: unknown) => ({
      afterS: 0,
      off: `an agent that goes quiet is not reported as stalled: the project config cannot be read (${error instanceof Error ? error.message : String(error)})`,
    }),
  );
  return createEventSource({
    project: input.place.projectId ?? root,
    host: input.host,
    ...(tasks === undefined ? {} : { tasks }),
    ...(trackerKind === undefined ? {} : { trackerKind }),
    agents: sessionAgents({
      sessions: pipesAdapter({ root, environment, launcher: input.launcher }),
      runOf: (name) => workerRunOf(name)?.runId,
      statusOf: monitorWorkerOf,
    }),
    daemon: serveDaemonOf(servePlace({ base, root })),
    stalledAfterS: stalled.afterS,
    ...(stalled.off === undefined ? {} : { stalledOff: stalled.off }),
    ...(input.now === undefined ? {} : { now: input.now }),
    watch: {
      runsRoot: input.place.runsRoot,
      ...(tasksDir === undefined ? {} : { tasksDir }),
      sessionsDir: sessionPlace({ base, root }).dir,
    },
  });
}

/**
 * A run's records as the rules of `serve` read them, the way the daemon reads them (`serveWorkerOf`): an sdk agent
 * stays alive at a wait like one in a terminal, so it is not called stalled while the run waits for the person.
 */
export function monitorWorkerOf(entries: readonly SessionListEntry[]): ServeWorkerView | undefined {
  const status = workerStatusOf(entries);
  return status === undefined ? undefined : serveWorkerOf(status);
}

/** The file of the project config, for `restartProbe`. */
export const monitorConfigFile = (dataDir: string): string => join(dataDir, CONFIG_FILE);
