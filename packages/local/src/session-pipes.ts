import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Attachable,
  type AttachStream,
  type ByeMessage,
  type CardNote,
  type CardShow,
  checkCardNote,
  checkCardShow,
  createFrameDecoder,
  DEFAULT_START_GRACE_MS,
  decodeEvents,
  deriveStatus,
  EFFORTS,
  type Effort,
  encodeCardNote,
  encodeHello,
  encodeInterrupt,
  encodeNativeAsk,
  encodeRecord,
  encodeSdkHello,
  encodeSend,
  encodeSetEffort,
  encodeSetModel,
  encodeUiShow,
  FIRST_EPOCH,
  FRAME,
  type Frame,
  foldSessionName,
  isLocalSessionId,
  isTerminalState,
  leftoverInstruction,
  MODEL_NAME,
  parseBye,
  parseEventFrame,
  parseNative,
  parseSdkWelcome,
  parseSent,
  parseUiShown,
  planSend,
  type RedactRule,
  redactText,
  type SdkSubscription,
  SESSION_FORMAT_VERSION,
  type SessionAdapter,
  type SessionCapabilities,
  SessionError,
  type SessionEvent,
  type SessionListEntry,
  type SessionSpec,
  type SessionStatus,
  type SessionWorker,
  type StartResult,
  type StopAsker,
  type StopVia,
  type TailResult,
  type TailStream,
  validateSpec,
} from "@kodel-ai/pipeline-core";
import { KILL_GRACE_MS } from "./command";
import { literalRules, secretsOf } from "./engines";
import {
  descendantsOf,
  groupMembers,
  liveProcess,
  machineId,
  type ProcessRow,
  type ProcessView,
  processIdentity,
  readOnce,
  sameIdentity,
  sameProcess,
  systemProcesses,
} from "./process-table";
import { ensureProjectIdentity } from "./project-identity";
import { sessionEnv, suppliedIn } from "./session-env";
import {
  BOOT_FILE,
  frameInput,
  type HolderInput,
  INPUT_FIFO,
  readTail,
  type WireRule,
} from "./session-holder";
import {
  ensurePrivateDir,
  newSessionId,
  type SessionPlace,
  sessionDirOf,
  sessionPlace,
} from "./session-paths";
import {
  type AgentRecord,
  createExclusive,
  type NameMarker,
  publishSession,
  readAgent,
  readMarker,
  readSession,
  readStatus,
  readWorker,
  removeDir,
  replaceRecord,
  type SessionRecord,
  type SessionWorkerRecord,
  STATUS_FILE,
  type StatusRecord,
  snapshotOf,
  WORKER_FILE,
  writeStop,
} from "./session-records";
import { FEED_FILE } from "./session-sdk";
import {
  connectSocket,
  type SocketConnect,
  type SocketRoots,
  sessionSocketProblem,
  socketStream,
  sweepSessionSockets,
} from "./session-socket";

export interface PipesAdapterOptions {
  base: string;
  root: string;
  /**
   * The project the sessions work in and the epoch this host holds. By default read from the project's settings
   * under `base` (made there the first time); a root no settings can be placed for names no project, epoch 1.
   */
  project?: { uuid?: string; epoch: number };
  uid?: number;
  /** How to run the holder entry: `exec args... holder`; the intermediate gets this as JSON. */
  holder: { exec: string; args: string[] };
  /** The intermediate process: `exec args... intermediate <json>`. */
  intermediate: { exec: string; args: string[] };
  now?: () => number;
  graceMs?: number;
  bootTimeoutMs?: number;
  pollMs?: number;
  build?: string;
  baseEnv?: Record<string, string | undefined>;
  /** Project redaction rules; one with a function cannot reach the holder and ends the session `rules_unknown`. */
  rules?: RedactRule[];
  /**
   * Terminal sessions (`mode: pty`). The adapter runs in the starter and the PTY module loads in the holder,
   * another process: this is asked before anything is written, and the holder checks again when it loads. Without
   * it the adapter runs pipes only.
   */
  ptyProbe?: () => { ok: true } | { ok: false; reason: string };
  /** Tests only: the temporary roots of a fallback socket, the connect, and the check of a socket path. */
  socket?: { roots?: SocketRoots; connect?: SocketConnect; problem?: typeof sessionSocketProblem };
  /**
   * Tests only: called right after the session folder is published, before the holder is started. A hook
   * that throws stands for a process that dies there (nothing is rolled back). Inert when absent.
   */
  testHooks?: { afterPublish?(id: string): void };
  /** Tests only: the process table, the boot time and the signals the group rule uses. The system's by default. */
  processes?: ProcessView;
  /**
   * Tests only: the named steps of a start at which this process "dies": the start throws there and nothing
   * is rolled back, as after a crash. Inert when absent.
   */
  faults?: readonly StartFault[];
}

/** The steps of a start that takes a name over (`takeName`) at which a test can stop it for good. */
export type StartFault = "take_claimed" | "take_published" | "take_moved";

export interface StartOptions {
  /**
   * The id of a finished session whose place this one takes (a resumed conversation): its name, when it has
   * one, goes to the new session. The marker is replaced in one rename after the new record exists, and put
   * back if the start fails. Only for a session a person started at the command line (`origin: "cli"`) that
   * is over, with no process of its own left.
   */
  takeName?: string;
}

/** The claim of a start that takes a name over: beside the marker, gone with the rename that moves it. */
const TAKE_SUFFIX = ".take";
/** A claim whose session folder has not appeared after this long was left by a process that died. */
const TAKE_PUBLISH_MS = 15_000;

/** The command a person typed, for `ls`: a shell command, or the argv joined (already redacted in the record). */
const commandOf = (record: SessionRecord): string =>
  record.spec.command ?? (record.spec.argv ?? []).join(" ");

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class PipesSessionAdapter implements SessionAdapter {
  readonly place: SessionPlace;
  private heldProject: Promise<{ uuid?: string; epoch: number }> | undefined;

  /** The project of the sessions and the epoch held, read once (`PipesAdapterOptions.project`). */
  private held(): Promise<{ uuid?: string; epoch: number }> {
    const given = this.opts.project;
    if (given !== undefined) return Promise.resolve(given);
    this.heldProject ??= ensureProjectIdentity(this.opts.root, {
      ...process.env,
      KODEL_STATE_DIR: this.opts.base,
    }).then(
      (identity) => ({ uuid: identity.uuid, epoch: identity.epoch }),
      () => ({ epoch: FIRST_EPOCH }),
    );
    return this.heldProject;
  }
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly poll: number;
  private readonly processes: ProcessView;

  constructor(private readonly opts: PipesAdapterOptions) {
    this.place = sessionPlace({
      base: opts.base,
      root: opts.root,
      ...(opts.uid !== undefined ? { uid: opts.uid } : {}),
    });
    this.now = opts.now ?? Date.now;
    this.graceMs = opts.graceMs ?? DEFAULT_START_GRACE_MS;
    this.poll = opts.pollMs ?? 100;
    this.processes = opts.processes ?? systemProcesses;
  }

  /** `streams` is about the adapter: its pipes sessions have two; a terminal session has one (`tail` says so). */
  capabilities(): SessionCapabilities {
    const pty = this.ptyUsable().ok;
    // An sdk session needs no terminal module: the holder drives the engine over pipes or its network protocol.
    const sdk = process.platform !== "win32";
    return { pty, send: true, attach: pty, lastOutputAt: true, streams: true, sdk };
  }

  private ptyUsable(): { ok: true } | { ok: false; reason: string } {
    const probe = this.opts.ptyProbe;
    if (!probe) return { ok: false, reason: "this adapter runs pipes only" };
    try {
      return probe();
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  /** Never fails the command it follows: a socket that stays is a dead file in a private folder. */
  private async sweep(id: string, stored?: string): Promise<void> {
    try {
      await sweepSessionSockets(this.place, id, {
        ...(stored !== undefined ? { stored } : {}),
        ...(this.opts.socket?.roots ? { roots: this.opts.socket.roots } : {}),
        ...(this.opts.socket?.connect ? { connect: this.opts.socket.connect } : {}),
      });
    } catch {
      // not removed
    }
  }

  private storedSock(id: string): string | undefined {
    const recorded = readStatus(sessionDirOf(this.place, id));
    return typeof recorded === "string" ? undefined : recorded.sock;
  }

  private markerPath(name: string): string {
    return join(this.place.namesDir, `${foldSessionName(name)}.json`);
  }

  /** A fault of the tests: the process "dies" at this step. */
  private fault(step: StartFault): void {
    if (this.opts.faults?.includes(step)) throw new Error(`fault: ${step}`);
  }

  /**
   * Why the name of `old` cannot go to a new session, checked before anything is written: the session must be
   * a person's own (`cli`), over, with nothing of it still running.
   */
  private takeProblem(old: string, name: string | undefined): SessionError | undefined {
    const dir = sessionDirOf(this.place, old);
    const record = isLocalSessionId(old) ? readSession(dir) : "missing";
    if (typeof record === "string") {
      return new SessionError(
        record === "newer" ? "NEWER_FORMAT" : record === "missing" ? "NOT_FOUND" : "CANNOT_READ",
        record === "newer"
          ? `session ${old} was written by a newer kodel; upgrade kodel`
          : record === "missing"
            ? `no session ${old}`
            : `session ${old} cannot be read`,
      );
    }
    if (this.isForeign(dir)) {
      return new SessionError("IDENTITY_UNKNOWN", `session ${old} belongs to another machine`);
    }
    if (record.spec.origin !== "cli") {
      return new SessionError(
        "UNSUPPORTED",
        `session ${old} was started by the engine, not by a person: its name is never moved`,
      );
    }
    let status: SessionStatus;
    try {
      status = this.settle(old);
    } catch (error) {
      return error instanceof SessionError
        ? error
        : new SessionError("CANNOT_READ", (error as Error).message);
    }
    if (status.childAlive && isTerminalState(status.state)) {
      return new SessionError(
        "STILL_RUNNING",
        `session ${old}: its process still runs without a holder; stop it: kodel agent stop ${old}`,
      );
    }
    if (!isTerminalState(status.state)) {
      return new SessionError("STILL_RUNNING", `session ${old} still runs; stop it first`);
    }
    if ((record.name ?? undefined) !== (name === undefined ? undefined : foldSessionName(name))) {
      return new SessionError(
        "SPEC_INVALID",
        `the name of session ${old} is ${record.name ?? "none"}: a session that takes its place keeps it`,
      );
    }
    return undefined;
  }

  /**
   * Whether the claim beside a marker belongs to a start that is at it now. One whose session never began
   * (a moment is given for the folder to appear) or is over was left by a process that died.
   */
  private takeInProgress(claimFile: string): boolean {
    const claim = readMarker(claimFile);
    if (claim === "missing") return false;
    if (typeof claim === "string") return true; // cannot be judged: not ours to take away
    if (!existsSync(sessionDirOf(this.place, claim.id))) {
      return this.now() - claim.started < TAKE_PUBLISH_MS;
    }
    try {
      return !isTerminalState(this.read(claim.id).state);
    } catch {
      return true;
    }
  }

  /**
   * Claims the move of a name from `old` to `id`: the new marker, written beside the old one, exclusively. One
   * of two resumes gets it. A claim left by a process that died is taken away once.
   */
  private claimTake(name: string, old: string, claim: NameMarker): string {
    const markerFile = this.markerPath(name);
    const claimFile = `${markerFile}${TAKE_SUFFIX}`;
    const taken = () => new SessionError("NAME_TAKEN", `a session named ${name} exists`);
    for (let attempt = 0; ; attempt++) {
      const held = readMarker(markerFile);
      if (held === "newer") {
        throw new SessionError("NEWER_FORMAT", "the name marker was written by a newer kodel");
      }
      // The marker must still name the session whose place is taken: another resume, or a start, was first.
      if (typeof held === "string" || held.id !== old) throw taken();
      if (createExclusive(claimFile, encodeRecord("name", claim))) return claimFile;
      if (attempt > 0) throw taken();
      if (this.takeInProgress(claimFile)) throw taken();
      removeDir(claimFile);
    }
  }

  async start(spec: SessionSpec, options: StartOptions = {}): Promise<StartResult> {
    if (process.platform === "win32") {
      throw new SessionError("PLATFORM_UNSUPPORTED", "sessions are not supported on Windows yet");
    }
    const problem = validateSpec(spec);
    if (problem) throw new SessionError("SPEC_INVALID", problem);
    if (spec.mode === "pty") {
      const usable = this.ptyUsable();
      if (!usable.ok) throw new SessionError("UNSUPPORTED", usable.reason);
    }
    if (spec.lifetime === "with-starter") {
      throw new SessionError("UNSUPPORTED", "lifetime with-starter is not built yet");
    }

    const takeName = options.takeName;
    if (takeName !== undefined) {
      const refused = this.takeProblem(takeName, spec.name);
      if (refused) throw refused;
    }

    ensurePrivateDir(this.place.runDir);
    ensurePrivateDir(this.place.dir);
    ensurePrivateDir(this.place.namesDir);

    const held = await this.held();
    const started = this.now();
    let id = newSessionId(started);
    while (existsSync(sessionDirOf(this.place, id))) id = newSessionId(started);
    const dir = sessionDirOf(this.place, id);
    let marker: string | undefined;
    /** A name that is being taken over: the claim beside the marker, and the marker as it was. */
    let take: { claim: string; marker: string; before: string; moved: boolean } | undefined;
    if (spec.name !== undefined && takeName !== undefined) {
      const markerFile = this.markerPath(spec.name);
      const claim = this.claimTake(spec.name, takeName, {
        v: SESSION_FORMAT_VERSION,
        name: foldSessionName(spec.name),
        id,
        started,
      });
      take = { claim, marker: markerFile, before: readFileSync(markerFile, "utf8"), moved: false };
      this.fault("take_claimed");
    } else if (spec.name !== undefined) {
      const markerFile = this.markerPath(spec.name);
      marker = markerFile;
      const claim: NameMarker = {
        v: SESSION_FORMAT_VERSION,
        name: foldSessionName(spec.name),
        id,
        started,
      };
      let retried = false;
      for (;;) {
        if (!createExclusive(markerFile, encodeRecord("name", claim))) {
          marker = undefined; // not ours: never rolled back
          const held = readMarker(markerFile);
          if (held === "missing" && !retried) {
            // it was removed between our create and our read: claim again once
            retried = true;
            continue;
          }
          if (held === "newer") {
            throw new SessionError("NEWER_FORMAT", "the name marker was written by a newer kodel");
          }
          // The marker's own id decides: its folder is there (taken) or it is gone (used). A starter that has
          // claimed the name but not yet published its folder is told apart by looking once more a moment later.
          let live = typeof held !== "string" && existsSync(sessionDirOf(this.place, held.id));
          if (!live && typeof held !== "string") {
            await sleep(150);
            live = existsSync(sessionDirOf(this.place, held.id));
          }
          throw new SessionError(
            live || held === "unreadable" ? "NAME_TAKEN" : "NAME_USED",
            live || held === "unreadable"
              ? `a session named ${spec.name} exists`
              : `the name ${spec.name} was used by a session that is gone; a person frees it with \`kodel agent forget-name\``,
          );
        }
        marker = markerFile; // ours now, and rolled back if the start fails
        break;
      }
    }

    let published = false;
    const rollback = async () => {
      if (take !== undefined) {
        // The old marker first, by a rename, so the name is never without a session; then what was claimed.
        if (take.moved && takeName !== undefined) {
          if (existsSync(sessionDirOf(this.place, takeName))) {
            const back = `${take.marker}.${process.pid}.back`;
            writeFileSync(back, take.before, { mode: 0o600 });
            renameSync(back, take.marker);
          } else {
            // The old session was removed meanwhile: its name is nobody's, as after `rm`.
            removeDir(take.marker);
          }
        }
        removeDir(take.claim);
      }
      if (published) removeDir(dir);
      removeDir(`${dir}.tmp-${process.pid}`);
      if (marker) removeDir(marker);
      // A holder that was killed, or lost the race, after it bound may have left its socket: no record names it.
      if (spec.mode === "pty" || spec.mode === "sdk") await this.sweep(id);
    };

    // `env` holds secrets, and the size is the attached terminal's from the first resize on: neither is stored.
    // The agent goes into a record of its own, written before `session.json`. What drives an sdk session (its
    // prompt, its watcher and the watcher's environment) goes to the holder only.
    const { env: _env, size, command, agent, startedBy, sdk, worker, sandbox, ...safeSpec } = spec;
    const workerRecord: SessionWorkerRecord | undefined =
      worker === undefined ? undefined : { v: SESSION_FORMAT_VERSION, ...worker };
    const agentRecord: AgentRecord | undefined =
      agent === undefined
        ? undefined
        : {
            v: SESSION_FORMAT_VERSION,
            engine: agent.engine,
            ...(agent.session !== undefined
              ? { session: agent.session, source: "chosen" as const }
              : {}),
            ...(agent.resumes !== undefined ? { resumes: agent.resumes } : {}),
            ...(agent.driver === "host" ? { driver: "host" as const } : {}),
          };
    const record: SessionRecord = {
      v: SESSION_FORMAT_VERSION,
      id,
      ...(spec.name !== undefined ? { name: foldSessionName(spec.name) } : {}),
      mode: spec.mode ?? "pipes",
      spec: {
        ...safeSpec,
        ...(command !== undefined ? { command: redactText(command, this.opts.rules ?? []) } : {}),
        ...(spec.argv !== undefined
          ? { argv: spec.argv.map((a) => redactText(a, this.opts.rules ?? [])) }
          : {}),
        envNames: Object.keys(spec.env ?? {}),
      },
      started,
      ...(startedBy === undefined ? {} : { startedBy }),
      root: this.opts.root,
      ...(machineId() ? { machine: machineId() as string } : {}),
      ...(held.uuid === undefined ? {} : { project: held.uuid }),
      epoch: held.epoch,
    };
    try {
      publishSession(dir, record, agentRecord, workerRecord);
      published = true;
    } catch (error) {
      await rollback();
      throw new SessionError("STATE_UNWRITABLE", (error as Error).message);
    }
    this.opts.testHooks?.afterPublish?.(id);
    if (take !== undefined) {
      this.fault("take_published");
      // One rename: the name goes from the old session to this one, and the claim is gone with it.
      try {
        renameSync(take.claim, take.marker);
        take.moved = true;
      } catch (error) {
        await rollback();
        throw new SessionError("STATE_UNWRITABLE", (error as Error).message);
      }
      this.fault("take_moved");
    }

    // A value passed on from a plugin's secret store is redacted from what the session writes (TASK-PSBC).
    const rules = [
      ...(this.opts.rules ?? []),
      ...literalRules(secretsOf(Object.values(suppliedIn(spec.cwd)))),
    ];
    const wire: WireRule[] = rules
      .filter((r) => r.replace === undefined)
      .map((r) => ({ name: r.name, source: r.pattern.source, flags: r.pattern.flags }));
    const input: HolderInput = {
      v: SESSION_FORMAT_VERSION,
      dir,
      ...(spec.command !== undefined ? { command: spec.command } : {}),
      ...(spec.argv !== undefined ? { argv: spec.argv } : {}),
      cwd: spec.cwd,
      env: sessionEnv(spec.env, spec.inheritEnv ?? true, this.opts.baseEnv, spec.cwd),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
      ...(spec.input ? { input: true } : {}),
      ...(spec.mode === "pty" || spec.mode === "sdk"
        ? {
            mode: spec.mode,
            ...(size !== undefined ? { size } : {}),
            ...(sdk !== undefined ? { sdk } : {}),
            ...(sandbox !== undefined ? { sandbox } : {}),
            socket: {
              runDir: this.place.runDir,
              uid: this.place.uid,
              checkoutKey: this.place.key,
              id,
            },
          }
        : {}),
      graceMs: this.graceMs,
      started,
      ...(this.opts.build ? { build: this.opts.build } : {}),
      ...(wire.length > 0 ? { rules: wire } : {}),
      ...(rules.some((r) => r.replace !== undefined) ? { rulesUnknown: true } : {}),
    };

    const middle = spawn(
      this.opts.intermediate.exec,
      [...this.opts.intermediate.args, "intermediate", JSON.stringify(this.opts.holder)],
      { detached: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    middle.on("error", () => {});
    middle.stdin?.on("error", () => {});
    middle.stdin?.end(frameInput(input));
    const boot = await this.awaitBoot(dir);
    middle.unref();
    if (boot.line !== "ready") {
      const why = redactText(boot.line.replace(/^HOLDER_BOOT_FAILED:?/, ""), rules);
      if (boot.timedOut) {
        // No answer in time. The tombstone, created exclusively, makes the session final: a holder that is late
        // then finds it and never starts the child. If the holder was first, it may be starting the child, so the
        // session and its name stay and the person is told.
        let tombstone = false;
        try {
          tombstone = createExclusive(
            join(dir, STATUS_FILE),
            encodeRecord("status", {
              v: SESSION_FORMAT_VERSION,
              state: "lost",
              by: "reader",
              reason: "no_status",
              since: this.now(),
            }),
          );
        } catch {
          tombstone = true; // the folder is gone: nothing can run in it
        }
        if (!tombstone) {
          throw new SessionError(
            "HOLDER_BOOT_FAILED",
            `the holder did not answer in time but has begun; the session ${id} stays (see \`kodel agent ls\`)`,
          );
        }
      }
      // The holder said it failed (or lost the race to the tombstone): nothing ran, so name and folder go.
      await rollback();
      throw new SessionError("HOLDER_BOOT_FAILED", why);
    }
    return { id, ...(spec.name !== undefined ? { name: foldSessionName(spec.name) } : {}) };
  }

  /** The holder reports its boot in `boot.txt` of the session folder; the wait is bounded (10 s by default). */
  private async awaitBoot(dir: string): Promise<{ line: string; timedOut: boolean }> {
    const end = this.now() + (this.opts.bootTimeoutMs ?? 10_000);
    for (;;) {
      try {
        const text = readFileSync(join(dir, BOOT_FILE), "utf8").trim();
        if (text !== "") return { line: text, timedOut: false };
      } catch {
        // not written yet
      }
      if (this.now() >= end) {
        return { line: "HOLDER_BOOT_FAILED:no answer within the boot bound", timedOut: true };
      }
      await sleep(20);
    }
  }

  /**
   * Read-only: never writes a tombstone. `view` is the process table of one listing: it is read at most once,
   * and only for a record whose holder went away without recording its child's end.
   */
  private read(id: string, view: ProcessView = readOnce(this.processes)): SessionStatus {
    const dir = sessionDirOf(this.place, id);
    let group: SessionStatus["group"];
    let leftover: ProcessRow[] = [];
    // Asked only when the recorded child is gone: whatever is in its group then has no leader.
    const snapshot = snapshotOf(dir, (child, since) => {
      const answer = groupMembers(child.pid, since, child.identity, view);
      if (!answer.known) group = "unread";
      else if (answer.stranger) group = "stranger";
      else if (answer.members.length > 0) {
        group = "leaderless";
        leftover = answer.members;
      }
      return answer.known && answer.members.length > 0;
    });
    const result = deriveStatus(snapshot, this.now(), this.graceMs);
    if (!result.ok) {
      throw new SessionError(
        result.code === "UNKNOWN" ? "NOT_FOUND" : result.code,
        `session ${id}: ${result.code}`,
      );
    }
    const status = result.status;
    const recorded = readStatus(dir);
    if (typeof recorded !== "string" && recorded.lastOutputAt !== undefined) {
      status.lastOutputAt = recorded.lastOutputAt;
    }
    if (group !== undefined && isTerminalState(status.state)) {
      status.group = group;
      if (group === "leaderless") status.leftover = leftover.map((row) => ({ pid: row.pid }));
    }
    return status;
  }

  /** Makes `lost` final: the first reader to find no `status.json` after the grace creates the tombstone exclusively. */
  private settle(id: string): SessionStatus {
    const status = this.read(id);
    if (status.state === "lost" && status.reason === "no_status") {
      const dir = sessionDirOf(this.place, id);
      if (this.isForeign(dir)) return status; // another machine's session is never judged lost here
      createExclusive(
        join(dir, STATUS_FILE),
        encodeRecord("status", {
          v: SESSION_FORMAT_VERSION,
          state: "lost",
          by: "reader",
          reason: "no_status",
          since: this.now(),
        }),
      );
      return this.read(id);
    }
    return status;
  }

  /** A session of another machine (a shared folder): listed, never judged, never signalled. */
  private isForeign(dir: string): boolean {
    const record = readSession(dir);
    const here = machineId();
    return (
      typeof record !== "string" &&
      record.machine !== undefined &&
      here !== undefined &&
      record.machine !== here
    );
  }

  async status(id: string): Promise<SessionStatus> {
    if (this.isForeign(sessionDirOf(this.place, id))) {
      throw new SessionError("IDENTITY_UNKNOWN", `session ${id} belongs to another machine`);
    }
    return this.settle(id);
  }

  async wait(
    id: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<SessionStatus & { timedOut?: boolean }> {
    const deadline =
      opts.timeoutMs === undefined ? Number.POSITIVE_INFINITY : this.now() + opts.timeoutMs;
    if (this.isForeign(sessionDirOf(this.place, id))) {
      throw new SessionError("IDENTITY_UNKNOWN", `session ${id} belongs to another machine`);
    }
    for (;;) {
      const status = this.settle(id);
      if (status.state !== "starting" && status.state !== "running") return status;
      if (opts.signal?.aborted) return { ...status, timedOut: true };
      if (this.now() >= deadline) return { ...status, timedOut: true };
      await sleep(this.poll);
    }
  }

  async tail(id: string, bytes = 64 * 1024, stream: TailStream = "both"): Promise<TailResult> {
    const dir = sessionDirOf(this.place, id);
    if (!existsSync(dir)) throw new SessionError("NOT_FOUND", `no session ${id}`);
    if (!Number.isInteger(bytes) || bytes <= 0) {
      throw new SessionError("SPEC_INVALID", "bytes must be a positive whole number");
    }
    if (stream !== "both") {
      const record = readSession(dir);
      if (typeof record !== "string" && record.mode === "pty") {
        throw new SessionError(
          "UNSUPPORTED",
          `session ${id} runs in a terminal: it has one stream`,
        );
      }
      if (typeof record !== "string" && record.mode === "sdk") {
        throw new SessionError(
          "UNSUPPORTED",
          `session ${id} is driven over a protocol: it has one stream`,
        );
      }
    }
    const text = readTail(dir, stream);
    const cut = Buffer.from(text).length > bytes;
    return {
      text: cut ? Buffer.from(text).subarray(-bytes).toString("utf8") : text,
      complete: !cut,
    };
  }

  async stop(id: string, opts: { by?: StopAsker; via?: StopVia } = {}): Promise<SessionStatus> {
    const stored = this.storedSock(id);
    const status = await this.stopNow(id, opts.by ?? "person", opts.via);
    // The holder removes its socket on its way out; one that was killed could not.
    if (isTerminalState(status.state)) await this.sweep(id, stored);
    return status;
  }

  private async stopNow(id: string, by: StopAsker, via?: StopVia): Promise<SessionStatus> {
    const dir = sessionDirOf(this.place, id);
    let before = this.settle(id);
    if (this.isForeign(dir)) {
      throw new SessionError("IDENTITY_UNKNOWN", `session ${id} belongs to another machine`);
    }
    // A session that is still starting has no child to signal yet: give the holder a moment to record it, then
    // decide on the status read after the wait, not on the one read before it.
    for (let i = 0; before.state === "starting" && i < 60; i++) {
      await sleep(50);
      before = this.settle(id);
    }
    if (before.state === "starting") {
      throw new SessionError("NOT_RUNNING", `session ${id} is still starting; try again`);
    }
    const recorded = readStatus(dir);
    if (typeof recorded === "string") return before;
    const child = recorded.child;
    if (before.state !== "running" && !(before.childAlive && child)) {
      // A manager's stop of an agent that already ended at a wait (a print worker has exited by then) is still
      // the person's word that nothing resumes it: the record is left, and `writeStop` keeps an earlier one.
      if (via !== undefined && isTerminalState(before.state)) {
        writeStop(dir, by, this.now(), undefined, via, (await this.held()).epoch);
        return this.settle(id);
      }
      return before;
    }
    if (!child) return before;
    if (!liveProcess(child.pid)) return this.stopGroup(id, child, by, via);

    // The recorded identity must be the live process. Without a recorded identity, or when it cannot be read or
    // compared now, nothing is signalled: a pid may have been taken by a stranger.
    if (!child.identity) {
      throw new SessionError(
        "IDENTITY_UNKNOWN",
        `no identity was recorded for ${child.pid}; not signalling`,
      );
    }
    const now = processIdentity(child.pid);
    if (!now)
      throw new SessionError("IDENTITY_UNKNOWN", `cannot read the identity of ${child.pid}`);
    const same = sameIdentity(child.identity, now);
    if (same === undefined) {
      throw new SessionError("IDENTITY_UNKNOWN", `cannot compare the identity of ${child.pid}`);
    }
    // Another process has the pid now: the session's child is gone (the group rule then finds a stranger).
    if (!same) return this.stopGroup(id, child, by, via);
    writeStop(dir, by, this.now(), now, via, (await this.held()).epoch);
    // The group as it is while its leader is known to live: its members are the session's.
    const group = (this.processes.rows() ?? []).filter(
      (row) => row.pgid === child.pid && row.pid !== child.pid && !row.state.startsWith("Z"),
    );
    /**
     * A group is signalled only while its recorded leader lives, and that is looked at again right before every
     * signal (the stop record, the listing and the walk of the table take time): once the leader is gone, or
     * cannot be told, the number may have changed hands, so the members listed above are signalled one by one,
     * each only while it is still the process of that listing.
     */
    const signalGroup = (signal: NodeJS.Signals) => {
      const leader = liveProcess(child.pid) ? processIdentity(child.pid) : undefined;
      if (leader !== undefined && sameIdentity(now, leader) === true) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // the group is gone
        }
        return;
      }
      for (const member of this.stillThere(group)) this.processes.signal(member.pid, signal);
    };
    const killGroup = () => signalGroup("SIGKILL");
    const descendants = descendantsOf(child.pid).map((pid) => ({
      pid,
      identity: processIdentity(pid),
    }));
    const signalDescendants = (signal: NodeJS.Signals) => {
      for (const d of descendants) {
        const alive = processIdentity(d.pid);
        if (alive && d.identity && sameIdentity(d.identity, alive)) {
          try {
            process.kill(d.pid, signal);
          } catch {
            // gone
          }
        }
      }
    };
    signalGroup("SIGTERM");
    signalDescendants("SIGTERM");
    const grace = this.now() + KILL_GRACE_MS;
    let escalated = false;
    const limit = grace + 3_000;
    const descendantsAlive = () =>
      descendants.some((d) => {
        const alive = processIdentity(d.pid);
        return alive && d.identity && sameIdentity(d.identity, alive);
      });
    while (this.now() < limit) {
      const s = this.settle(id);
      const over = s.state !== "running" && s.state !== "starting" && !liveProcess(child.pid);
      if (over && !descendantsAlive()) break;
      if (!escalated && this.now() >= grace) {
        escalated = true;
        killGroup();
      }
      await sleep(this.poll);
    }
    signalDescendants("SIGKILL");
    killGroup();
    return this.settle(id);
  }

  /** The rows that are still the processes of an earlier listing: the same pid, group and start time. */
  private stillThere(members: ProcessRow[]): ProcessRow[] {
    if (members.length === 0) return [];
    const rows = this.processes.rows();
    if (rows === undefined) return [];
    return members.filter((member) =>
      rows.some(
        (row) =>
          row.pid === member.pid &&
          row.pgid === member.pgid &&
          row.started === member.started &&
          !row.state.startsWith("Z"),
      ),
    );
  }

  /**
   * The recorded child is gone, so nothing is signalled: kodel never signals a group without its live leader.
   * If its holder went away without recording the end and processes are still in the child's group
   * (`groupMembers`), they may be the session's or, the group's number given out again, another program's. The
   * stop record is written all the same (somebody did ask: a person's stop is never resumed by the daemon), and
   * the status names the processes with their commands for the person to look at and end.
   */
  private async stopGroup(
    id: string,
    child: NonNullable<StatusRecord["child"]>,
    by: StopAsker,
    via?: StopVia,
  ): Promise<SessionStatus> {
    const dir = sessionDirOf(this.place, id);
    const status = this.settle(id);
    if (!isTerminalState(status.state) || !status.childAlive) return status;
    const record = readSession(dir);
    if (typeof record === "string") return status;
    const answer = groupMembers(child.pid, record.started, child.identity, this.processes);
    if (!answer.known || answer.stranger || answer.members.length === 0) return this.settle(id);
    writeStop(dir, by, this.now(), undefined, via, (await this.held()).epoch);
    const after = this.settle(id);
    if (after.leftover !== undefined) {
      after.leftover = after.leftover.map((left) => {
        const command = this.processes.command(left.pid);
        return command === undefined ? left : { ...left, command };
      });
    }
    return after;
  }

  /**
   * Writes into the child's stdin (a session started with `input: true`). A pipe is not a terminal, so there is no
   * bracketed paste: the text and a newline. It returns the bytes written and promises nothing about a program that
   * does not read.
   */
  async send(
    id: string,
    text: string,
    opts: { submit?: boolean; host?: boolean; shown?: string } = {},
  ): Promise<{ bytes: number }> {
    const dir = sessionDirOf(this.place, id);
    const status = this.settle(id);
    if (status.state !== "running")
      throw new SessionError("NOT_RUNNING", `session ${id} is ${status.state}`);
    const record = readSession(dir);
    if (typeof record !== "string" && record.mode === "pty") {
      return this.sendToTerminal(id, text, opts.submit !== false);
    }
    if (typeof record !== "string" && record.mode === "sdk") {
      return this.sendToSdk(id, text, opts.host === true, opts.shown);
    }
    if (opts.host === true) {
      throw new SessionError(
        "UNSUPPORTED",
        `session ${id} is not driven over its engine's protocol`,
      );
    }
    if (typeof record === "string" || !record.spec.input) {
      throw new SessionError("UNSUPPORTED", `session ${id} was not started with input`);
    }
    const plan = planSend(text, false, "\n");
    const data = opts.submit === false ? plan.paste : `${plan.paste}${plan.submit}`;
    const bytes = Buffer.from(data);
    let written = 0;
    try {
      const fd = openSync(join(dir, INPUT_FIFO), constants.O_WRONLY | constants.O_NONBLOCK);
      try {
        // A full pipe answers EAGAIN: keep writing what is left for a while, so a line is never left cut in two.
        const until = this.now() + 5_000;
        while (written < bytes.length) {
          try {
            written += writeSync(fd, bytes, written);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || this.now() >= until)
              throw error;
            await sleep(10);
          }
        }
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new SessionError(
        code === "EAGAIN" ? "UNSUPPORTED" : "NOT_RUNNING",
        code === "EAGAIN"
          ? `session ${id} did not read its input; ${written} of ${bytes.length} bytes were taken`
          : `could not write to session ${id}: ${(error as Error).message}`,
      );
    }
    return { bytes: written };
  }

  /**
   * The holder's side decides how the text is typed (a bracketed paste only while the program has it on, the
   * submit key as its own write after a pause): it follows the program's output, this process does not.
   */
  private async sendToTerminal(
    id: string,
    text: string,
    submit: boolean,
  ): Promise<{ bytes: number }> {
    let frame: Uint8Array;
    try {
      frame = encodeSend({ text, submit });
    } catch {
      throw new SessionError("SPEC_INVALID", "the text is longer than one frame holds");
    }
    return this.exchange(id, "pty", encodeHello(undefined), [frame], (answer) =>
      answer.type === FRAME.SENT ? parseSent(answer.payload) : undefined,
    );
  }

  /**
   * A person's message to an sdk session: the holder queues it while a turn runs (`SENT` says it took it). The host's
   * turn (`host`) is taken only by an idle session: `SENT` with 0 bytes says it was not.
   */
  private async sendToSdk(
    id: string,
    text: string,
    host = false,
    shown?: string,
  ): Promise<{ bytes: number }> {
    let frame: Uint8Array;
    try {
      frame = encodeSend({
        text,
        ...(host ? { host: true } : {}),
        ...(shown === undefined ? {} : { shown }),
      });
    } catch {
      throw new SessionError("SPEC_INVALID", "the text is longer than one frame holds");
    }
    // `from` past every event: the client wants no replay, only the answer.
    return this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [frame],
      (answer) => (answer.type === FRAME.SENT ? parseSent(answer.payload) : undefined),
    );
  }

  /** Ends the turn an sdk session runs; the stream shows `turn.completed` with `interrupted`. */
  async interrupt(id: string): Promise<void> {
    this.sdkRecord(id);
    await this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [],
      (answer, write) => {
        // After the welcome: the holder has taken the hello, and frames are handled in order.
        if (answer.type !== FRAME.WELCOME) return undefined;
        write(encodeInterrupt());
        return true;
      },
    );
  }

  /** The model of the next turns of an sdk session that runs; the holder says it in the feed (`session.model`). */
  async setModel(id: string, model: string): Promise<void> {
    if (!MODEL_NAME.test(model))
      throw new SessionError("SPEC_INVALID", "that is not the name of a model");
    this.sdkRecord(id);
    await this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [],
      (answer, write) => {
        if (answer.type !== FRAME.WELCOME) return undefined;
        write(encodeSetModel(model));
        return true;
      },
    );
  }

  /** The effort of the next turns of an sdk session that runs; the holder says it in the feed (`session.effort`). */
  async setEffort(id: string, effort: Effort): Promise<void> {
    if (!(EFFORTS as readonly string[]).includes(effort))
      throw new SessionError("SPEC_INVALID", "that is not an effort");
    this.sdkRecord(id);
    await this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [],
      (answer, write) => {
        if (answer.type !== FRAME.WELCOME) return undefined;
        write(encodeSetEffort(effort));
        return true;
      },
    );
  }

  /**
   * A card for an sdk session that runs to keep in its feed (`ui.show`): the server of a manager hands it to its own
   * holder. Checked here and again by the holder; a refusal is `NOT_RUNNING` with the holder's words, and nothing is
   * kept. Resolves to the `seq` the card took.
   */
  async showCard(id: string, card: CardShow): Promise<number> {
    const checked = checkCardShow(card);
    if (!checked.ok)
      throw new SessionError("SPEC_INVALID", `the card is refused: ${checked.message}`);
    this.sdkRecord(id);
    return this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [],
      (answer, write) => {
        if (answer.type === FRAME.WELCOME) {
          write(encodeUiShow(checked.value));
          return undefined;
        }
        return answer.type === FRAME.UI_SHOWN ? parseUiShown(answer.payload)?.seq : undefined;
      },
    );
  }

  /**
   * What the person did through a card of an sdk session that runs (the node's facts): its holder gathers the notes
   * and tells its agent (`docs/plans/agent_cards.md`). Checked here and again by the holder; `NOT_RUNNING` when no
   * holder took it.
   */
  async noteCard(id: string, note: CardNote): Promise<void> {
    const checked = checkCardNote(note);
    if (!checked.ok)
      throw new SessionError("SPEC_INVALID", `the note is refused: ${checked.message}`);
    this.sdkRecord(id);
    await this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [],
      (answer, write) => {
        if (answer.type === FRAME.WELCOME) {
          write(encodeCardNote(checked.value));
          return undefined;
        }
        return answer.type === FRAME.NOTED ? true : undefined;
      },
    );
  }

  /**
   * How a person's own program of the engine joins an sdk session that runs (an engine whose `nativeAttach` is live):
   * asked of its holder after the welcome. A refusal is `NOT_ATTACHABLE` with the holder's words.
   */
  async nativeLaunch(id: string): Promise<{ argv: string[]; env: Record<string, string> }> {
    this.sdkRecord(id);
    const launch = await this.exchange(
      id,
      "sdk",
      encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }),
      [],
      (answer, write) => {
        if (answer.type === FRAME.WELCOME) {
          write(encodeNativeAsk());
          return undefined;
        }
        if (answer.type !== FRAME.NATIVE) return undefined;
        return parseNative(answer.payload) ?? { refused: "the holder's answer cannot be read" };
      },
    );
    if ("refused" in launch) {
      throw new SessionError("NOT_ATTACHABLE", `session ${id}: ${launch.refused}`);
    }
    return launch;
  }

  /** The live stream of an sdk session that runs. */
  async subscribe(
    id: string,
    opts: { from?: number; native?: boolean } = {},
  ): Promise<SdkSubscription> {
    this.sdkRecord(id);
    const reached = await this.reach(id, "sdk");
    if (!reached.ok) throw new SessionError("NOT_RUNNING", reached.reason);
    const stream = reached.stream;
    return new Promise((resolve, reject) => {
      const decoder = createFrameDecoder();
      const listeners: ((event: SessionEvent) => void)[] = [];
      const enders: ((bye?: ByeMessage) => void)[] = [];
      const early: SessionEvent[] = [];
      let welcomed = false;
      let ended = false;
      const end = (bye?: ByeMessage) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        if (!welcomed) {
          reject(
            new SessionError(
              "NOT_RUNNING",
              `session ${id}: ${bye?.text ?? "the holder closed the connection"}`,
            ),
          );
          return;
        }
        for (const listener of enders) listener(bye);
      };
      const timer = setTimeout(() => {
        stream.close();
        end({ reason: "hello_timeout", text: "the holder did not answer" });
      }, 10_000);
      stream.onClose(() => end());
      stream.onData((data) => {
        const { frames, problem } = decoder.push(data);
        for (const frame of frames) {
          if (frame.type === FRAME.WELCOME && !welcomed) {
            const welcome = parseSdkWelcome(frame.payload);
            if (!welcome) continue;
            welcomed = true;
            clearTimeout(timer);
            resolve({
              welcome,
              onEvent(listener) {
                listeners.push(listener);
                for (const event of early.splice(0)) listener(event);
              },
              onEnd(listener) {
                enders.push(listener);
              },
              close: () => stream.close(),
            });
          } else if (frame.type === FRAME.EVENT) {
            const read = parseEventFrame(frame.payload);
            if (!read.ok) continue;
            if (listeners.length === 0) early.push(read.event);
            for (const listener of listeners) listener(read.event);
          } else if (frame.type === FRAME.BYE) {
            end(parseBye(frame.payload));
            stream.close();
          }
        }
        if (problem) {
          stream.close();
          end({ reason: "protocol", text: "the holder sent a frame that cannot be read" });
        }
      });
      stream.write(
        encodeSdkHello({
          ...(opts.from !== undefined ? { from: opts.from } : {}),
          ...(opts.native ? { native: true } : {}),
        }),
      );
    });
  }

  /**
   * The feed of an sdk session (`events.jsonl`) after `from`, read from its file: a session that ended has it too.
   * A line of a newer kodel stops the reading with `NEWER_FORMAT`.
   */
  async feed(id: string, from = 0): Promise<SessionEvent[]> {
    const dir = this.sdkRecord(id);
    let text: string;
    try {
      text = readFileSync(join(dir, FEED_FILE), "utf8");
    } catch {
      return [];
    }
    const read = decodeEvents(text);
    if (!read.ok) throw new SessionError("NEWER_FORMAT", `session ${id}: ${read.why}`);
    return read.events.filter((event) => event.seq > from);
  }

  async linkTask(id: string, task: string, by: "person" | "agent"): Promise<SessionWorker> {
    const dir = sessionDirOf(this.place, id);
    if (!isLocalSessionId(id) || !existsSync(dir)) {
      throw new SessionError("NOT_FOUND", `no session ${id}`);
    }
    const stored = readWorker(dir);
    if (typeof stored === "string") {
      throw new SessionError(
        stored === "newer" ? "NEWER_FORMAT" : "NOT_FOUND",
        `session ${id} is not one started by hand`,
      );
    }
    if (stored.task === task) {
      const { v: _v, ...same } = stored;
      return same;
    }
    if (stored.task !== undefined) {
      throw new SessionError(
        "UNSUPPORTED",
        `session ${id} is already tied to task ${stored.task}; a session belongs to one task`,
      );
    }
    const next: SessionWorkerRecord = { ...stored, task, linked: { by, at: this.now() } };
    replaceRecord(join(dir, WORKER_FILE), encodeRecord("worker", next));
    const { v: _v, ...worker } = next;
    return worker;
  }

  /** The folder of an sdk session; refuses any other. */
  private sdkRecord(id: string): string {
    const dir = sessionDirOf(this.place, id);
    if (!isLocalSessionId(id) || !existsSync(dir))
      throw new SessionError("NOT_FOUND", `no session ${id}`);
    const record = readSession(dir);
    if (record === "newer") {
      throw new SessionError(
        "NEWER_FORMAT",
        `session ${id} was written by a newer kodel; upgrade kodel`,
      );
    }
    if (typeof record === "string")
      throw new SessionError("CANNOT_READ", `session ${id} cannot be read`);
    if (record.mode !== "sdk") {
      throw new SessionError(
        "UNSUPPORTED",
        `session ${id} is not driven over a protocol (mode ${record.mode})`,
      );
    }
    return dir;
  }

  /**
   * One request to a holder: the hello, the frames, and the first answer `take` accepts (it may write more on
   * its way, as `interrupt` does after the welcome). A `BYE`, a close or ten seconds without an answer refuse it.
   */
  private async exchange<T>(
    id: string,
    mode: "pty" | "sdk",
    hello: Uint8Array,
    frames: Uint8Array[],
    take: (answer: Frame, write: (frame: Uint8Array) => void) => T | undefined,
  ): Promise<T> {
    const reached = await this.reach(id, mode);
    if (!reached.ok) throw new SessionError("NOT_RUNNING", reached.reason);
    const stream = reached.stream;
    return new Promise((resolve, reject) => {
      const decoder = createFrameDecoder();
      let over = false;
      const finish = (result: { value: T } | string) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        stream.close();
        if (typeof result === "string") reject(new SessionError("NOT_RUNNING", result));
        else resolve(result.value);
      };
      const timer = setTimeout(() => finish(`session ${id} did not answer the send`), 10_000);
      stream.onClose(() => finish(`session ${id} closed the connection`));
      stream.onData((data) => {
        const { frames: answers, problem } = decoder.push(data);
        for (const answer of answers) {
          if (answer.type === FRAME.BYE) {
            finish(`session ${id}: ${parseBye(answer.payload)?.text ?? "the holder said bye"}`);
            continue;
          }
          const value = take(answer, (frame) => stream.write(frame));
          if (value !== undefined) finish({ value });
        }
        if (problem) finish(`session ${id} answered with a frame that cannot be read`);
      });
      stream.write(hello);
      for (const frame of frames) stream.write(frame);
    });
  }

  /**
   * Connects to the holder of a session that has a socket (`pty`, `sdk`). The status decides first (a `sock` in a
   * record alone never means somebody listens), then the path must be this session's in a folder that is
   * trusted, and a connect that fails is a reason too, never a raw error.
   */
  private async reach(
    id: string,
    mode: "pty" | "sdk" = "pty",
  ): Promise<{ ok: true; stream: AttachStream } | { ok: false; reason: string }> {
    const dir = sessionDirOf(this.place, id);
    const no = (reason: string) => ({ ok: false as const, reason });
    const status = this.settle(id);
    if (this.isForeign(dir)) return no(`session ${id} belongs to another machine`);
    const record = readSession(dir);
    if (typeof record === "string") return no(`session ${id} cannot be read`);
    if (record.mode !== mode) {
      return no(
        record.mode === "sdk"
          ? `session ${id} is driven over a protocol (mode sdk): it has no terminal to attach to`
          : mode === "sdk"
            ? `session ${id} is not driven over a protocol (mode ${record.mode})`
            : `session ${id} runs on pipes: it has no terminal to attach to`,
      );
    }
    if (status.state !== "running") return no(`session ${id} is ${status.state}`);
    const recorded = readStatus(dir);
    if (typeof recorded === "string" || recorded.sock === undefined) {
      return no("the record names no socket");
    }
    const problem = (this.opts.socket?.problem ?? sessionSocketProblem)(
      recorded.sock,
      this.place,
      id,
    );
    if (problem !== undefined) return no(problem);
    try {
      const socket = await (this.opts.socket?.connect ?? connectSocket)(recorded.sock);
      return { ok: true, stream: socketStream(socket) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      return no(`the holder of session ${id} does not listen on its socket (${code})`);
    }
  }

  async attachable(id: string): Promise<Attachable> {
    const reached = await this.reach(id);
    if (!reached.ok) return reached;
    reached.stream.close();
    return { ok: true };
  }

  async attach(id: string): Promise<AttachStream> {
    const reached = await this.reach(id);
    if (!reached.ok) throw new SessionError("NOT_ATTACHABLE", reached.reason);
    return reached.stream;
  }

  async remove(id: string): Promise<void> {
    const stored = this.storedSock(id);
    await this.removeNow(id);
    // After the folder: a socket is outside it, and a holder that was killed left one no record may name.
    await this.sweep(id, stored);
  }

  private async removeNow(id: string): Promise<void> {
    const dir = sessionDirOf(this.place, id);
    if (!existsSync(dir)) return;
    const record = readSession(dir);
    if (record === "missing") {
      removeDir(dir); // an orphan without session.json: nothing runs there
      return;
    }
    if (record === "newer") {
      throw new SessionError(
        "NEWER_FORMAT",
        `session ${id} was written by a newer kodel; upgrade kodel`,
      );
    }
    if (record === "unreadable") {
      // The folder cannot be judged; it goes only when nothing of it is alive and nothing in it is a newer kodel's.
      const written = readStatus(dir);
      if (written === "newer") {
        throw new SessionError(
          "NEWER_FORMAT",
          `session ${id} was written by a newer kodel; upgrade kodel`,
        );
      }
      if (typeof written !== "string") {
        const holderAlive =
          written.holder && sameProcess(written.holder.pid, written.holder.identity);
        const childAlive = written.child && sameProcess(written.child.pid, written.child.identity);
        if (holderAlive || childAlive) {
          throw new SessionError("STILL_RUNNING", `session ${id} still runs; stop it first`);
        }
      } else if (written === "unreadable") {
        throw new SessionError(
          "CANNOT_READ",
          `session ${id} cannot be read; remove its folder by hand`,
        );
      }
      removeDir(dir);
      return;
    }
    if (this.isForeign(dir)) {
      throw new SessionError(
        "IDENTITY_UNKNOWN",
        `session ${id} belongs to another machine; remove it there`,
      );
    }
    const status = this.settle(id);
    if (status.group === "leaderless" && status.childAlive) {
      throw new SessionError(
        "STILL_RUNNING",
        `session ${id} is not removed: ${leftoverInstruction(id, status.leftover ?? [])}`,
      );
    }
    if (status.state === "starting" || status.state === "running" || status.childAlive) {
      throw new SessionError("STILL_RUNNING", `session ${id} still runs; stop it first`);
    }
    // The name marker stays unless the session says it came from a person at the command line (`origin: "cli"`):
    // a host's retry rule, and any starter that did not say, need "used" to outlive the folder. The marker goes
    // first, so a start with the same name never sees a marker without a folder for a name about to be freed.
    if (record.name !== undefined && record.spec.origin === "cli") {
      const markerFile = this.markerPath(record.name);
      const held = readMarker(markerFile);
      // A resume is moving the name away from this record: until it is done (or given up) the record stays,
      // so a failed resume has a session to give the name back to.
      if (
        typeof held !== "string" &&
        held.id === id &&
        this.takeInProgress(`${markerFile}${TAKE_SUFFIX}`)
      ) {
        throw new SessionError(
          "STILL_RUNNING",
          `session ${id} is being resumed under its name; try again`,
        );
      }
      if (typeof held !== "string" && held.id === id) removeDir(markerFile);
    }
    removeDir(dir);
  }

  /** The `agent` record as a listing shows it; nothing for a session without one, or one that cannot be read. */
  private agentOf(dir: string): Pick<SessionListEntry, "agent"> {
    const stored = readAgent(dir);
    if (typeof stored === "string") return {};
    const { v: _v, ...agent } = stored;
    return { agent };
  }

  /** The `worker` record as a listing shows it; nothing for a session without one, or one that cannot be read. */
  private workerOf(dir: string): Pick<SessionListEntry, "worker"> {
    const stored = readWorker(dir);
    if (typeof stored === "string") return {};
    const { v: _v, ...worker } = stored;
    return { worker };
  }

  async list(filter?: { name?: string }): Promise<SessionListEntry[]> {
    if (!existsSync(this.place.dir)) return [];
    const entries: SessionListEntry[] = [];
    // One read of the process table for the whole listing, and none when no record needs it.
    const view = readOnce(this.processes);
    const wanted = filter?.name === undefined ? undefined : foldSessionName(filter.name);
    for (const entry of readdirSync(this.place.dir)) {
      if (!isLocalSessionId(entry)) continue;
      const record = readSession(join(this.place.dir, entry));
      if (typeof record === "string") {
        if (wanted === undefined && record !== "missing") {
          entries.push({
            id: entry,
            status: { state: "lost" },
            problem: record === "newer" ? "NEWER_FORMAT" : "CANNOT_READ",
          });
        }
        continue;
      }
      if (wanted !== undefined && record.name !== wanted) continue;
      if (this.isForeign(join(this.place.dir, entry))) {
        // listed, never judged: the holder pid of another machine means nothing here
        entries.push({
          id: entry,
          ...(record.name !== undefined ? { name: record.name } : {}),
          status: { state: "lost" },
          problem: "FOREIGN",
        });
        continue;
      }
      try {
        entries.push({
          id: entry,
          ...(record.name !== undefined ? { name: record.name } : {}),
          command: commandOf(record),
          mode: record.mode,
          ...(record.mode === "sdk" ? { cwd: record.spec.cwd } : {}),
          ...(record.spec.parent === undefined ? {} : { parent: record.spec.parent }),
          ...this.agentOf(join(this.place.dir, entry)),
          ...this.workerOf(join(this.place.dir, entry)),
          status: this.read(entry, view),
        });
      } catch (error) {
        entries.push({
          id: entry,
          ...(record.name !== undefined ? { name: record.name } : {}),
          status: { state: "lost" },
          problem:
            error instanceof SessionError && error.code === "NEWER_FORMAT"
              ? "NEWER_FORMAT"
              : "CANNOT_READ",
        });
      }
    }
    return entries;
  }
}
