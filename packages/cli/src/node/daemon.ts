/**
 * The loop of `kodel daemon` (TASK-JEGN): one process for every project of the registry. Each project
 * has its own set of objects (`ProjectRuntime`: the host, the page's API, the MCP servers) and its own serve
 * cycle (`createServeDaemon`, as `kodel serve` ran it), which resumes, notes and finishes in every project. Whether
 * it starts tasks on its own is the node's: the registry's `autostart` setting (on by default) and the pauses of
 * the queue a person makes, the node's and the project's. A project that fails, hangs or cannot be read is
 * marked and left; the others go on.
 */

import type {
  NodeRecordHandle,
  ServeCycleResult,
  ServeDaemon,
  ServeRecordHandle,
} from "@kodel-ai/local";
import { NodeRecordRefused, ServeRecordRefused } from "@kodel-ai/local";
import type { ProjectAddStatus, ProjectRemoveStatus } from "@kodel-ai/node-client";
import {
  type HostQueue,
  type ProjectIdentity,
  type Repository,
  redactText,
} from "@kodel-ai/pipeline-core";
import type {
  AutostartPause,
  NODE_PROJECT_STATES,
  NodeRecord,
  RegistryEntry,
} from "@kodel-ai/pipeline-core/node";
import type { ServeMemory } from "@kodel-ai/pipeline-core/serve";

type ProjectState = (typeof NODE_PROJECT_STATES)[number];

/** How often the node looks at the registry and runs the cycle of each project. */
export const NODE_CYCLE_MS = 5_000;
/** A project's cycle that runs longer than this marks the project `error`; it is not run again while it hangs. */
export const NODE_HANG_MS = 10 * 60_000;
/**
 * How long an add or a remove of a project waits for the node to open it or let it go (`settle`), before it answers
 * that the node is still at it.
 */
export const NODE_SETTLE_MS = 15_000;
/** How long a stop waits for the actions and calls in hand before it cuts them (AC-11). */
export const NODE_DRAIN_MS = 10 * 60_000;

export const NODE_EXIT_RESTART = 75;
export const NODE_EXIT_REFUSED = 78;
/** An error nothing caught: the node logs it and leaves, so a service manager starts a clean one. */
export const NODE_EXIT_CRASHED = 70;

/** What the node keeps of one project: built from its config, built again when the config changes. */
export interface ProjectRuntime {
  /** Who the project is, as its settings say (the same uuid as the registry's). */
  identity?: ProjectIdentity;
  /** The serve cycle of the project, holding the given record; never on Windows. */
  serveWith(record: ServeRecordHandle, memory: ServeMemory | undefined): ServeDaemon;
  /** Takes no new call; waits for the calls and the engine work in hand, at most `drainMs`. */
  close(drainMs: number): Promise<void>;
  /**
   * Tells the host's queue what the project has at work when no serve cycle does (it is idle): its
   * agents started by hand still hold places of the executor.
   */
  report?(): Promise<void>;
  /**
   * The host's drive of the project's background runs (decision V13): the agent of each run the host drives is given
   * its next step when it is idle, whatever the switches of serve say. Never throws.
   */
  drive?(): Promise<void>;
  /**
   * Takes away the project's workspaces nobody has used for a week (TASK-WS), never one a run or a session still works
   * in; asked at most every `SWEEP_MS`. Answers the ids it removed. Never throws.
   */
  sweepWorkspaces?(): Promise<string[]>;
  /**
   * Brings the checkout up to date with origin when the project's settings say so (`sync`), at most every
   * `sync.interval_s`; says in the log what it did or why not, once per change. Never throws.
   */
  syncCheckout?(): Promise<void>;
}

/** What the node reads of its registry at a look: the projects and what decides whether it starts their tasks. */
export interface NodeRegistryView {
  projects: RegistryEntry[];
  /** The registry's `autostart` (on by default). */
  autostart: boolean;
  /** The pause of the node's queue, every project's. */
  paused?: AutostartPause;
}

/** Whether and why the node starts a project's tasks on its own, for the board (`ProjectView.autostart`). */
export interface NodeAutostartView {
  /** The node starts the project's ready tasks on its own now. */
  on: boolean;
  /** The node's setting. */
  setting: boolean;
  /** The pause of the node's queue. */
  node_paused?: AutostartPause;
  /** The pause of this project's queue. */
  paused?: AutostartPause;
  /** Why nothing starts now, in kodel's words; absent when the ready tasks start. */
  why?: string;
  /** The tasks the node would start, in their order, as its last cycle saw them. */
  queue?: string[];
  /** The limits that hold the queue back, when they do. */
  full?: { workers: number; max_workers: number; runs: number; max_runs: number };
}

export interface NodeProjectView {
  id: string;
  /** The project's global id, from the registry. */
  uuid: string;
  /** Its repositories, once the project is open. */
  repositories?: Repository[];
  path: string;
  state: ProjectState;
  reason?: string;
  /** The text of what went wrong, redacted; for `kodel daemon status`, never sent out. */
  detail?: string;
  /** Whether and why the node starts its tasks on its own. */
  autostart: NodeAutostartView;
  /** Since when the node starts its tasks on its own (autostart on, no pause); absent while it does not. */
  serving_since?: number;
}

/** How often the node removes what the agents' sandbox left behind (TASK-M4CA). */
export const SWEEP_MS = 10 * 60_000;

export interface NodeDaemonDeps {
  platform: NodeJS.Platform;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  cycleMs?: number;
  hangMs?: number;
  drainMs?: number;
  /** Reads the registry; throws when it cannot be read or is refused. */
  readRegistry(): Promise<NodeRegistryView>;
  /** Whether the project's folder is still there. */
  exists(path: string): Promise<boolean>;
  /** A fingerprint of the project's config without its `serve` block; `undefined` when it does not parse. */
  stamp(entry: RegistryEntry): Promise<string | undefined>;
  /** Builds the project's set of objects; throws when it cannot be built. */
  open(entry: RegistryEntry): Promise<ProjectRuntime>;
  /** Takes the project's serve record; throws `ServeRecordRefused` while another process holds it. */
  acquireServe(entry: RegistryEntry): Promise<ServeRecordHandle>;
  record: NodeRecordHandle;
  /**
   * Removes what the agents' sandbox left behind (TASK-M4CA, `sweepSandbox`): asked at most every `SWEEP_MS`, its
   * counts are logged when it removed something.
   */
  sweepSandbox?: () => { homes: number; containers: number; envFiles: number };
  /** A fingerprint of the kodel build on disk; a change stops the node with 75. */
  buildStamp?: () => Promise<string | undefined>;
  /** The host's queue of the node's executor: its load goes into the node record, a project taken away frees its places. */
  queue?: HostQueue;
  /** One line of the node's log (already free of secrets: it carries fixed words and ids). */
  log(line: string): void;
  /** One line of the audit, beside the log: what the person must be able to find later. */
  audit(line: string): void;
  /** The project was built anew or taken away: its MCP sessions and streams end. */
  retired?(id: string): Promise<void>;
  /** A project's state changed: the pages are told. */
  changed?(id: string): void;
  /**
   * The stop begins: what takes calls from outside stops taking new ones now and drains alongside the
   * node, so the whole stop keeps one limit (AC-11).
   */
  stopping?(): void;
  /**
   * The first look is done: every registered project is open, or says why not. What tells a client the
   * node's addresses waits for this, so a client that follows them finds its project.
   */
  ready?(): void | Promise<void>;
}

/**
 * Where a project stands after a look the caller asked for (`settle`): `served`, its pages answer; `error`, the node
 * cannot open it (or its folder is gone), its view says why; `gone`, the node no longer has it; `opening` and
 * `removing`, the wait ran out before the node was done.
 */
export type SettleStatus = ProjectAddStatus | ProjectRemoveStatus;

export interface NodeDaemon {
  /**
   * Cycles until `signal` is aborted (0), the build on disk changed (75) or another node took the node
   * record over (78); then drains and releases.
   */
  run(signal: AbortSignal): Promise<{ exit: 0 | 75 | 78; reason?: string }>;
  /** One look at the registry and one cycle of each project that is free; for tests. */
  tick(): Promise<void>;
  /**
   * A pause the person just wrote to the registry, of the node (no `project`) or of one project: held from now on,
   * by a cycle already going too, before the next look reads it and says it in the log.
   */
  notePause(change: { project?: string; paused?: AutostartPause; at: number }): void;
  /** The projects as the node sees them now, in registry order. */
  projects(): NodeProjectView[];
  /** The runtime of a project, when it has one. */
  runtime(id: string): ProjectRuntime | undefined;
  /**
   * Looks at the registry now, not at the next cycle, and again until the project `id` is open or cannot be opened
   * (`want: "open"`), or is no longer the node's (`want: "gone"`); at most `waitMs` (`NODE_SETTLE_MS`), measured
   * with `sleep`. What `POST /v1/projects` and `DELETE /v1/projects/{id}` wait for before they answer.
   */
  settle(id: string, want: "open" | "gone", waitMs?: number): Promise<SettleStatus>;
  /** Waits for the cycles in hand (at most `drainMs`) and lets everything go; for tests and `run`. */
  stop(): Promise<void>;
}

interface Slot {
  entry: RegistryEntry;
  runtime?: ProjectRuntime;
  stamp?: string | undefined;
  /** Built again at the next look (the serve cycle said the config changed). */
  stale?: boolean;
  /** The serve record the node holds for the project, and the cycle of the current build that writes it. */
  serve?: { record: ServeRecordHandle; daemon?: ServeDaemon };
  /** The serve memory carried to the next build of the project. */
  memory?: ServeMemory;
  cycle?: { since: number; controller: AbortController; done: Promise<void> };
  state: ProjectState;
  reason?: string;
  detail?: string;
  /** The `resumed_at` of the registry entry last seen: a new one lifts the pause after dead workers. */
  resumedAt?: number;
  /** Since when the node starts the project's tasks on its own: a turn-on is announced once (AC-27). */
  servingSince?: number;
  /** The queue of the project's last cycle. */
  queue?: { tasks: string[]; why?: string; full?: NodeAutostartView["full"] };
  /** The pause last seen, `by@at`: a change is said in the log and the audit. */
  pauseSeen?: string;
  /** A refused or failed serve record: taken again at the next look. */
  heldBy?: string;
  /** The checkout's sync and the workspaces' sweep, still at work from an earlier look. */
  chores?: Promise<void>;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A reason that goes out of the process: fixed words, never the text of an exception. */
const REASONS = {
  missing: "the project folder is not there",
  open: "the project cannot be opened; see kodel daemon status",
  hung: "its cycle has run for more than 10 minutes",
  windows: "no agents run on Windows",
  cycle: "its serve cycle failed; see the node's log",
} as const;

export function createNodeDaemon(deps: NodeDaemonDeps): NodeDaemon {
  const cycleMs = deps.cycleMs ?? NODE_CYCLE_MS;
  const hangMs = deps.hangMs ?? NODE_HANG_MS;
  const drainMs = deps.drainMs ?? NODE_DRAIN_MS;
  const slots = new Map<string, Slot>();
  let order: string[] = [];
  /** The node's setting and the pause of its queue, as the last registry read says. */
  let nodeAutostart: Omit<NodeRegistryView, "projects"> = { autostart: true };
  let nodePauseSeen: string | undefined;
  let registryProblem: string | undefined;
  let baseBuild: string | undefined;
  let stopping = false;
  /** Another node took the node record over: this one stops (one node per user and state base). */
  let takenOver: string | undefined;
  let recordProblem: string | undefined;
  /** Looks begun so far; a waiter of `nextLook` waits for one that begins after it asked. */
  let looks = 0;
  const lookWaiters: { after: number; resolve: () => void }[] = [];
  /** Aborted to cut the loop's sleep short: someone waits for a look. */
  let wake = new AbortController();
  /** Old builds and removed projects being let go: they never hold up the cycles of the others (AC-7). */
  const pending = new Set<Promise<void>>();
  const later = (work: Promise<void>) => {
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  /** At most `ms`, then go on: what hangs is left to itself. */
  const within = (work: Promise<unknown>, ms: number) =>
    Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.()),
    ]);

  /** Why the node starts nothing in the project now, whatever its queue holds; `undefined` when it starts. */
  const holdOf = (slot: Slot): string | undefined =>
    !nodeAutostart.autostart
      ? "autostart is off in the node's settings (autostart: false in projects.yaml)"
      : nodeAutostart.paused !== undefined
        ? `the node's queue is paused by ${nodeAutostart.paused.by}`
        : slot.entry.paused !== undefined
          ? `the project's queue is paused by ${slot.entry.paused.by}`
          : undefined;

  const autostartView = (slot: Slot): NodeAutostartView => {
    const hold = holdOf(slot);
    const why =
      hold ??
      (slot.state === "active" ? slot.queue?.why : (slot.reason ?? "the project is not served"));
    return {
      on: why === undefined,
      setting: nodeAutostart.autostart,
      ...(nodeAutostart.paused === undefined ? {} : { node_paused: nodeAutostart.paused }),
      ...(slot.entry.paused === undefined ? {} : { paused: slot.entry.paused }),
      ...(why === undefined ? {} : { why }),
      ...(slot.queue === undefined ? {} : { queue: slot.queue.tasks }),
      ...(slot.queue?.full === undefined ? {} : { full: slot.queue.full }),
    };
  };

  const setState = (slot: Slot, state: ProjectState, reason?: string, detail?: string) => {
    if (detail === undefined) delete slot.detail;
    else slot.detail = redactText(detail);
    if (slot.state === state && slot.reason === reason) return;
    slot.state = state;
    if (reason === undefined) delete slot.reason;
    else slot.reason = reason;
    deps.changed?.(slot.entry.id);
  };

  /** The node stopped starting tasks here (or the project is gone): the next turn-on is announced again. */
  const notActing = (slot: Slot) => {
    if (slot.servingSince === undefined) return;
    delete slot.servingSince;
    deps.changed?.(slot.entry.id);
  };

  /** AC-27: every turn-on of the node's work in a project is said where the person sees it. */
  const announce = (slot: Slot) => {
    slot.servingSince = deps.now();
    const line = `${slot.entry.id}: the node now starts tasks here on its own (autostart on, the queue not paused)`;
    deps.log(line);
    deps.audit(line);
    deps.changed?.(slot.entry.id);
  };

  /**
   * Lets the project's runtime go: its sessions take no new call and the calls in hand finish, in the
   * background, so the next build of the project and the other projects go on at once (AC-7, AC-22).
   * The serve record stays.
   */
  const retire = (slot: Slot) => {
    const runtime = slot.runtime;
    if (runtime === undefined) return;
    delete slot.runtime;
    if (slot.serve !== undefined) {
      if (slot.serve.daemon !== undefined) slot.memory = slot.serve.daemon.memory();
      // The record goes to the next build of the project without being freed: no other process
      // can take the project in between (AC-22).
      slot.serve = { record: slot.serve.record };
    }
    const id = slot.entry.id;
    later(
      (async () => {
        await deps.retired?.(id).catch(() => undefined);
        await runtime.close(drainMs).catch((error) => {
          deps.log(`${id}: closing the old build failed: ${messageOf(error)}`);
        });
      })(),
    );
  };

  const releaseServe = async (slot: Slot) => {
    const held = slot.serve;
    if (held === undefined) return;
    delete slot.serve;
    await held.record.release().catch(() => undefined);
  };

  /**
   * Takes a project away: nothing more is done in it; its agents live on. A cycle in hand is asked to
   * stop and waited for in the background, at most `drainMs` (one that hangs never holds the node up);
   * the serve record is let go after it.
   */
  const drop = (slot: Slot) => {
    deps.queue?.forget(slot.entry.id);
    slot.cycle?.controller.abort();
    const cycle = slot.cycle?.done ?? Promise.resolve();
    retire(slot);
    delete slot.memory;
    notActing(slot);
    later(
      (async () => {
        await within(cycle, drainMs);
        await releaseServe(slot);
      })(),
    );
  };

  const handle = (slot: Slot, result: ServeCycleResult) => {
    switch (result.kind) {
      case "active": {
        if (result.queue !== undefined) {
          const changed = JSON.stringify(result.queue) !== JSON.stringify(slot.queue);
          slot.queue = result.queue;
          if (changed) deps.changed?.(slot.entry.id);
        }
        if (holdOf(slot) !== undefined) {
          notActing(slot);
          setState(slot, "active");
          return;
        }
        // Only a turn-on is announced, not a return from a hung or failed cycle.
        const turnedOn = slot.servingSince === undefined;
        // A project whose agents cannot start in the node's environment says why (AC-25).
        setState(
          slot,
          "active",
          result.blocked === undefined ? undefined : `starts are blocked: ${result.blocked}`,
        );
        if (turnedOn) announce(slot);
        return;
      }
      case "idle":
        // The config does not load: the next turn-on is announced again.
        notActing(slot);
        delete slot.queue;
        setState(slot, "idle", result.reason);
        return;
      case "stopped":
        // The runs or the records could not be read in this cycle: said, and tried again.
        setState(slot, "idle", "the runs or the agent records could not be read in its last cycle");
        return;
      case "restart":
        slot.stale = true;
        return;
      case "refused":
        // The record is no longer the node's: nothing more is done here until it is taken again (TC-3).
        deps.log(`${slot.entry.id}: ${result.reason}`);
        if (slot.serve !== undefined) {
          slot.memory = slot.serve.daemon?.memory();
          delete slot.serve;
        }
        setState(slot, "error", "another process holds the serve record of this project");
        return;
    }
  };

  const cycleOf = (slot: Slot) => {
    const daemon = slot.serve?.daemon;
    if (daemon === undefined) return;
    const controller = new AbortController();
    const done = daemon
      .cycle(controller.signal, { hold: () => holdOf(slot) })
      .then(
        (result) => {
          // A cycle of an older build of the project says nothing about the current one.
          if (slot.serve?.daemon === daemon) handle(slot, result);
        },
        (error: unknown) => {
          deps.log(`${slot.entry.id}: the serve cycle failed: ${messageOf(error)}`);
          setState(slot, "error", REASONS.cycle, messageOf(error));
        },
      )
      .finally(() => {
        if (slot.cycle?.controller === controller) delete slot.cycle;
      });
    slot.cycle = { since: deps.now(), controller, done };
  };

  const look = async (slot: Slot) => {
    const { entry } = slot;
    if (slot.cycle !== undefined) {
      // A cycle in hand is never run a second time beside itself; one that ran too long marks the project.
      if (deps.now() - slot.cycle.since > hangMs) setState(slot, "error", REASONS.hung);
      return;
    }
    if (!(await deps.exists(entry.path))) {
      retire(slot);
      notActing(slot);
      await releaseServe(slot);
      setState(slot, "missing", REASONS.missing);
      return;
    }
    const stamp = await deps.stamp(entry).catch(() => undefined);
    if (slot.runtime !== undefined && (slot.stale === true || stamp !== slot.stamp)) {
      deps.log(`${entry.id}: the config changed; the project is built again`);
      retire(slot);
    }
    if (slot.runtime === undefined) {
      try {
        slot.runtime = await deps.open(entry);
        slot.stamp = stamp;
        delete slot.stale;
      } catch (error) {
        deps.log(`${entry.id}: the project cannot be opened: ${messageOf(error)}`);
        setState(slot, "error", REASONS.open, messageOf(error));
        return;
      }
    }
    if (deps.platform === "win32") {
      setState(slot, "idle", REASONS.windows);
      return;
    }
    const pause = entry.paused === undefined ? undefined : `${entry.paused.by}@${entry.paused.at}`;
    if (pause !== slot.pauseSeen) {
      slot.pauseSeen = pause;
      const line =
        entry.paused === undefined
          ? `${entry.id}: the queue is resumed; the node starts its tasks on its own again`
          : `${entry.id}: the queue is paused by ${entry.paused.by} since ${new Date(entry.paused.at).toISOString()}; nothing new starts here, the runs go on`;
      deps.log(line);
      deps.audit(line);
      deps.changed?.(entry.id);
    }
    if (entry.resumed_at !== slot.resumedAt) {
      // Resumed by a person (maybe paused and resumed between two looks): the pause after dead workers and the
      // give-ups kept in memory are lifted.
      if (slot.resumedAt !== undefined || entry.resumed_at !== undefined) {
        delete slot.memory;
        if (slot.serve !== undefined) slot.serve = { record: slot.serve.record };
      }
      if (entry.resumed_at === undefined) delete slot.resumedAt;
      else slot.resumedAt = entry.resumed_at;
    }
    if (slot.serve === undefined) {
      try {
        const record = await deps.acquireServe(entry);
        slot.serve = { record };
        delete slot.heldBy;
      } catch (error) {
        const why = error instanceof ServeRecordRefused ? error.message : messageOf(error);
        if (slot.heldBy !== why) deps.log(`${entry.id}: ${why}`);
        slot.heldBy = why;
        setState(
          slot,
          "error",
          error instanceof ServeRecordRefused
            ? "another process holds the serve record of this project"
            : "the serve record of this project cannot be written",
        );
        return;
      }
    }
    if (slot.serve.daemon === undefined) {
      slot.serve = {
        record: slot.serve.record,
        daemon: slot.runtime.serveWith(slot.serve.record, slot.memory),
      };
      delete slot.memory;
    }
    cycleOf(slot);
  };

  const writeRecord = async () => {
    const load = deps.queue?.load();
    const projects: NodeRecord["projects"] = order.flatMap((id) => {
      const slot = slots.get(id);
      if (slot === undefined) return [];
      const working = load?.projects[id];
      return [
        {
          id,
          path: slot.entry.path,
          state: slot.state,
          ...(slot.reason === undefined ? {} : { reason: slot.reason }),
          ...(slot.detail === undefined ? {} : { detail: slot.detail }),
          // Shown only while it acts: a project in error does nothing, whatever its switches say.
          ...(slot.servingSince === undefined || slot.state !== "active"
            ? {}
            : { serving_since: slot.servingSince }),
          ...(working === undefined ? {} : { working }),
        },
      ];
    });
    const written = await deps.record
      .write({
        cycle_at: deps.now(),
        projects,
        ...(load === undefined
          ? {}
          : { agents: { max_agents: load.max_agents, working: load.working } }),
      })
      .catch((error: unknown) => ({ ok: false as const, error }));
    if (written.ok) {
      recordProblem = undefined;
      return;
    }
    if (written.error instanceof NodeRecordRefused && written.error.why === "taken_over") {
      takenOver = written.error.message;
      return;
    }
    const why = messageOf(written.error);
    if (recordProblem !== why) deps.log(`the node record was not written: ${why}`);
    recordProblem = why;
  };

  /** Resolves once a look that began after this call is done; wakes the loop for it. */
  const nextLook = (): Promise<void> =>
    new Promise<void>((resolve) => {
      lookWaiters.push({ after: looks, resolve });
      wake.abort();
    });

  const tick = async () => {
    const mine = ++looks;
    try {
      await lookAll();
    } finally {
      for (let i = lookWaiters.length - 1; i >= 0; i--) {
        const waiter = lookWaiters[i];
        if (waiter === undefined || waiter.after >= mine) continue;
        lookWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };

  /** Where the project stands for a caller of `settle`; `undefined` while the node is not done with it. */
  const settled = (id: string, want: "open" | "gone"): SettleStatus | undefined => {
    const slot = slots.get(id);
    if (want === "gone") return slot === undefined ? "gone" : undefined;
    if (slot === undefined) return undefined;
    if (slot.runtime !== undefined) return "served";
    return slot.state === "error" || slot.state === "missing" ? "error" : undefined;
  };

  const settle = async (
    id: string,
    want: "open" | "gone",
    waitMs: number = NODE_SETTLE_MS,
  ): Promise<SettleStatus> => {
    const timer = new AbortController();
    let over = false;
    const limit = deps.sleep(waitMs, timer.signal).then(() => {
      over = true;
    });
    try {
      // The registry was just written: what the node had before says nothing, so the first answer comes after a look.
      for (;;) {
        await Promise.race([nextLook(), limit]);
        const status = settled(id, want);
        if (status !== undefined) return status;
        if (over || stopping) return want === "open" ? "opening" : "removing";
      }
    } finally {
      timer.abort();
    }
  };

  let sweptAt: number | undefined;
  let workspacesSweptAt: number | undefined;
  /** Whether the workspaces of the projects are swept at this look. */
  const workspacesDue = (): boolean => {
    const now = deps.now();
    if (workspacesSweptAt !== undefined && now - workspacesSweptAt < SWEEP_MS) return false;
    workspacesSweptAt = now;
    return true;
  };
  const sweep = () => {
    if (deps.sweepSandbox === undefined) return;
    const now = deps.now();
    if (sweptAt !== undefined && now - sweptAt < SWEEP_MS) return;
    sweptAt = now;
    try {
      const swept = deps.sweepSandbox();
      if (swept.homes + swept.containers + swept.envFiles > 0) {
        deps.log(
          `the sandbox's leftovers removed: ${swept.homes} private home(s), ${swept.containers} container(s), ${swept.envFiles} env file(s)`,
        );
      }
    } catch (error) {
      deps.log(`the sandbox's leftovers could not be removed (${messageOf(error)})`);
    }
  };

  const lookAll = async () => {
    sweep();
    const sweepWorkspaces = workspacesDue();
    // Reports older than a few looks no longer hold places: a project whose cycle stopped frees them.
    deps.queue?.look();
    let entries: RegistryEntry[] | undefined;
    try {
      const read = await deps.readRegistry();
      entries = read.projects;
      nodeAutostart = {
        autostart: read.autostart,
        ...(read.paused === undefined ? {} : { paused: read.paused }),
      };
      const pause =
        read.paused === undefined
          ? read.autostart
            ? undefined
            : "off"
          : `${read.paused.by}@${read.paused.at}`;
      if (pause !== nodePauseSeen) {
        const line = !read.autostart
          ? "autostart is off in the node's settings: no project's task starts on its own"
          : read.paused !== undefined
            ? `the node's queue is paused by ${read.paused.by} since ${new Date(read.paused.at).toISOString()}; nothing new starts, the runs go on`
            : nodePauseSeen === undefined
              ? undefined
              : "the node's queue is resumed; the projects start their tasks on their own again";
        if (line !== undefined) {
          deps.log(line);
          deps.audit(line);
        }
        nodePauseSeen = pause;
        for (const id of order) deps.changed?.(id);
      }
      if (registryProblem !== undefined) deps.log("the registry is read again");
      registryProblem = undefined;
    } catch (error) {
      // A registry that cannot be read leaves the node on the last one it read.
      const why = messageOf(error);
      if (registryProblem !== why)
        deps.log(`the registry is refused (${why}); the last one read stays`);
      registryProblem = why;
    }
    if (entries !== undefined) {
      const ids = new Set(entries.map((e) => e.id));
      for (const [id, slot] of slots) {
        if (ids.has(id)) continue;
        slots.delete(id);
        deps.log(`${id}: removed from the registry; nothing more is done there, its agents go on`);
        drop(slot);
        deps.changed?.(id);
      }
      for (const entry of entries) {
        const slot = slots.get(entry.id);
        if (slot === undefined) {
          slots.set(entry.id, { entry, state: "off" });
          deps.changed?.(entry.id);
        } else if (slot.entry.path !== entry.path) {
          drop(slot);
          slots.set(entry.id, { entry, state: "off" });
        } else {
          slot.entry = entry;
        }
      }
      order = entries.map((e) => e.id);
      // The projects whose cycles share the executor's places out: each reports before any gets one.
      deps.queue?.expect(entries.map((e) => e.id));
    }
    await Promise.all(
      order.map(async (id) => {
        const slot = slots.get(id);
        if (slot === undefined) return;
        try {
          await look(slot);
          // A project no serve cycle reports for still has agents a person started: they hold places.
          if (slot.state !== "active") await slot.runtime?.report?.();
          // The host drives its runs on every look, with no client attached and whether serve is on or not.
          if (deps.platform !== "win32" && slot.state !== "missing") await slot.runtime?.drive?.();
          // A fetch of the checkout or a sweep can take minutes: in the background, one at a time per project, so
          // they never hold up the looks of this project's runs or of the other projects.
          const runtime = slot.runtime;
          if (slot.state !== "missing" && runtime !== undefined && slot.chores === undefined) {
            const chores = (async () => {
              await runtime.syncCheckout?.();
              if (!sweepWorkspaces) return;
              const removed = (await runtime.sweepWorkspaces?.()) ?? [];
              if (removed.length > 0) {
                deps.log(
                  `${id}: ${removed.length} idle workspace(s) removed, their branches kept: ${removed.join(", ")}`,
                );
              }
            })()
              .catch((error: unknown) => deps.log(`${id}: ${messageOf(error)}`))
              .finally(() => {
                if (slot.chores === chores) delete slot.chores;
              });
            slot.chores = chores;
            later(chores);
          }
        } catch (error) {
          deps.log(`${id}: ${messageOf(error)}`);
          setState(slot, "error", REASONS.cycle);
        }
      }),
    );
    await writeRecord();
  };

  const buildChanged = async (): Promise<string | undefined> => {
    if (deps.buildStamp === undefined) return undefined;
    const build = await deps.buildStamp().catch(() => undefined);
    if (build === undefined) return undefined;
    baseBuild ??= build;
    return build === baseBuild ? undefined : "the kodel build on disk changed";
  };

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    deps.stopping?.();
    // One limit for the whole drain (AC-11), however many parts it waits for.
    const until = Date.now() + drainMs;
    const left = () => Math.max(0, until - Date.now());
    for (const slot of slots.values()) slot.cycle?.controller.abort();
    const cycles = [...slots.values()].flatMap((s) =>
      s.cycle === undefined ? [] : [s.cycle.done],
    );
    await within(Promise.all(cycles), left());
    await Promise.all(
      [...slots.values()].map(async (slot) => {
        const runtime = slot.runtime;
        delete slot.runtime;
        await within(runtime?.close(left()) ?? Promise.resolve(), left());
        await releaseServe(slot);
      }),
    );
    // What was being let go before the stop: at most `drainMs` more.
    await within(Promise.all([...pending]), left());
  };

  return {
    tick,
    stop,
    projects: () =>
      order.flatMap((id) => {
        const slot = slots.get(id);
        if (slot === undefined) return [];
        return [
          {
            id,
            uuid: slot.entry.uuid,
            ...(slot.runtime?.identity === undefined
              ? {}
              : { repositories: slot.runtime.identity.repositories }),
            path: slot.entry.path,
            state: slot.state,
            autostart: autostartView(slot),
            ...(slot.reason === undefined ? {} : { reason: slot.reason }),
            // Shown only while it acts: a project in error does nothing, whatever its switches say.
            ...(slot.servingSince === undefined || slot.state !== "active"
              ? {}
              : { serving_since: slot.servingSince }),
          },
        ];
      }),
    runtime: (id) => slots.get(id)?.runtime,
    settle,
    notePause(change) {
      if (change.project === undefined) {
        const { paused: _was, ...rest } = nodeAutostart;
        nodeAutostart = change.paused === undefined ? rest : { ...rest, paused: change.paused };
        for (const id of order) deps.changed?.(id);
        return;
      }
      const slot = slots.get(change.project);
      if (slot === undefined) return;
      const { paused: _was, ...rest } = slot.entry;
      slot.entry =
        change.paused === undefined
          ? { ...rest, resumed_at: change.at }
          : { ...rest, paused: change.paused };
      deps.changed?.(change.project);
    },
    async run(signal) {
      await buildChanged();
      let announced = false;
      try {
        for (;;) {
          if (signal.aborted) return { exit: 0 };
          await tick();
          if (!announced) {
            announced = true;
            await Promise.resolve(deps.ready?.()).catch((error: unknown) => {
              deps.log(`the addresses could not be printed: ${messageOf(error)}`);
            });
          }
          if (takenOver !== undefined) {
            deps.log(`${takenOver}; this kodel daemon stops`);
            return { exit: NODE_EXIT_REFUSED, reason: takenOver };
          }
          const changed = await buildChanged();
          if (changed !== undefined) {
            deps.log(`${changed}; kodel daemon stops to be started again`);
            return { exit: NODE_EXIT_RESTART, reason: changed };
          }
          if (signal.aborted) return { exit: 0 };
          await deps.sleep(cycleMs, AbortSignal.any([signal, wake.signal]));
          if (wake.signal.aborted) wake = new AbortController();
        }
      } finally {
        await stop();
      }
    },
  };
}
