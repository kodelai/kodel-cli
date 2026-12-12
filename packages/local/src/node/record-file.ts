/**
 * The record of a running node, `kodel daemon` (TASK-JEGN): `<state base>/daemon/<uid>.json`.
 * Machine-local, not history. One node per user holds it: `acquireNodeRecord` makes it or refuses
 * while the recorded process is alive; the node rewrites it after each cycle and removes it when it
 * stops. `kodel daemon status` reads it with `readNodeRecord`. Taken the way `kodel serve` takes its
 * record (`serve/files.ts`): an exclusive create, and a takeover of a dead holder's file behind a guard.
 */
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeNodeRecord,
  encodeNodeRecord,
  NODE_RECORD_VERSION,
  type NodeRecord,
} from "@kodel-ai/pipeline-core/node";
import { isBusy, readText, takeOver, writeAtomic } from "../exclusive-record";
import { liveProcess, type ProcessIdentity, processIdentity, sameProcess } from "../process-table";

/** A record that stays empty or half-written this long was left by a process that died while making it. */
const UNFINISHED_RECORD_MS = 5_000;

export interface NodePlace {
  /** The state base (`KODEL_STATE_DIR`, else `~/.kodel`). */
  base: string;
  /** `<base>/daemon`. */
  dir: string;
  /** The record's file, one per user. */
  file: string;
}

const currentUid = (): number => (typeof process.getuid === "function" ? process.getuid() : 0);

/** Where the node of this user keeps its record; `base` comes from `resolveBase`. */
export function nodePlace(input: { base: string; uid?: number }): NodePlace {
  const dir = join(input.base, "daemon");
  return { base: input.base, dir, file: join(dir, `${input.uid ?? currentUid()}.json`) };
}

/** Why a node cannot take the record. */
export class NodeRecordRefused extends Error {
  constructor(
    readonly why: "running" | "unreadable" | "taken_over",
    message: string,
    readonly record?: NodeRecord,
  ) {
    super(message);
    this.name = "NodeRecordRefused";
  }
}

export interface NodeProcessCheck {
  /**
   * Whether `pid` is still the process that wrote the record; `sameProcess` by default, and on
   * Windows, where no identity is read, whether the pid is alive.
   */
  isSame?: (pid: number, identity: ProcessIdentity | undefined) => boolean;
  /** The platform (tests). */
  platform?: NodeJS.Platform;
}

export interface AcquireNodeInput extends NodeProcessCheck {
  pid?: number;
  identity?: ProcessIdentity;
  now: number;
  build: string;
  listen: NodeRecord["listen"];
  url?: string;
  mcp: boolean;
  ask: boolean;
  /** The channel of `--self-update`, when the node updates itself. */
  selfUpdate?: string;
  projects?: NodeRecord["projects"];
  /** The newest version of the registry this node reads (`REGISTRY_READ_VERSION`). */
  registry?: number;
}

/** What a cycle rewrites; the rest stays as it was taken. */
export type NodeRecordUpdate = Partial<
  Pick<NodeRecord, "cycle_at" | "projects" | "url" | "listen" | "agents">
>;

export interface NodeRecordHandle {
  readonly place: NodePlace;
  /** What the file says now, as this node wrote it last. */
  current(): NodeRecord;
  /**
   * Rewrite the whole record (a temporary file, then a rename). A failed write does not stop the
   * node: the caller logs it. A file that is no longer this node's is not written: the error is a
   * `NodeRecordRefused` (`taken_over`), and the node stops.
   */
  write(update: NodeRecordUpdate): Promise<{ ok: true } | { ok: false; error: unknown }>;
  /** Remove the record, if it is still this node's. */
  release(): Promise<void>;
}

const NOT_JSON = "not JSON";

function decodeText(text: string) {
  try {
    return decodeNodeRecord(JSON.parse(text));
  } catch {
    return { ok: false as const, code: "CANNOT_READ" as const, why: NOT_JSON };
  }
}

const windows = (options: NodeProcessCheck) => (options.platform ?? process.platform) === "win32";

/** Windows reads no process identity: a live pid there is taken for the node. */
function checkOf(options: NodeProcessCheck) {
  if (options.isSame !== undefined) return options.isSame;
  return windows(options) ? (pid: number) => liveProcess(pid) : sameProcess;
}

function runningMessage(record: NodeRecord, place: NodePlace, options: NodeProcessCheck): string {
  const url = record.url === undefined ? "" : `, ${record.url}`;
  const hint = windows(options) ? `; if no kodel daemon runs, remove ${place.file}` : "";
  return `kodel daemon is already running (pid ${record.pid}, since ${new Date(record.started).toISOString()}${url})${hint}`;
}

/**
 * Take the record for this process: made with an exclusive create. A record whose process is alive
 * refuses with its pid, start and address; one whose process is gone (or whose pid now names another
 * process) is taken over, and only if its text is still what was judged. A record that cannot be
 * read, or is written by a newer kodel, refuses and names the file.
 */
export async function acquireNodeRecord(
  place: NodePlace,
  input: AcquireNodeInput,
): Promise<NodeRecordHandle> {
  const pid = input.pid ?? process.pid;
  const isSame = checkOf(input);
  const identity = input.identity ?? (windows(input) ? undefined : processIdentity(pid));
  let record: NodeRecord = {
    v: NODE_RECORD_VERSION,
    pid,
    ...(identity === undefined ? {} : { identity }),
    started: input.now,
    build: input.build,
    state_base: place.base,
    listen: input.listen,
    ...(input.url === undefined ? {} : { url: input.url }),
    mcp: input.mcp,
    ask: input.ask,
    ...(input.selfUpdate === undefined ? {} : { self_update: { channel: input.selfUpdate } }),
    projects: input.projects ?? [],
    ...(input.registry === undefined ? {} : { registry: input.registry }),
  };
  await mkdir(place.dir, { recursive: true, mode: 0o700 });
  let made = false;
  let unfinished = false;
  for (let round = 0; round < 20 && !made; round++) {
    try {
      const handle = await open(place.file, "wx", 0o600);
      try {
        await handle.writeFile(encodeNodeRecord(record));
      } finally {
        await handle.close();
      }
      made = true;
      break;
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
    const text = await readText(place.file);
    if (text === undefined) continue;
    const decoded = decodeText(text);
    unfinished = text === "" || (!decoded.ok && decoded.why === NOT_JSON);
    if (unfinished) {
      // Made a moment ago and not written yet by its maker, or left so by a maker that died.
      const modified = await stat(place.file).then(
        (s) => s.mtimeMs,
        () => input.now,
      );
      if (Date.now() - modified > UNFINISHED_RECORD_MS) await takeOver(place.file, text);
      else await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    if (!decoded.ok) {
      throw new NodeRecordRefused(
        "unreadable",
        `the record of kodel daemon cannot be read (${decoded.why}): ${place.file}; remove it if no kodel daemon runs`,
      );
    }
    if (isSame(decoded.record.pid, decoded.record.identity)) {
      throw new NodeRecordRefused(
        "running",
        runningMessage(decoded.record, place, input),
        decoded.record,
      );
    }
    await takeOver(place.file, text);
  }
  if (!made) {
    throw unfinished
      ? new NodeRecordRefused(
          "unreadable",
          `the record of kodel daemon is not written yet (another kodel daemon may be starting): ${place.file}; try again in a few seconds, or remove it if no kodel daemon runs`,
        )
      : new NodeRecordRefused("running", "kodel daemon is being started by another process");
  }
  /** Whether the file is still this node's (its pid and start); an error when it cannot be read. */
  const stillOwn = async (): Promise<boolean | Error> => {
    let text: string | undefined;
    try {
      text = await readText(place.file);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
    if (text === undefined) return false;
    const decoded = decodeText(text);
    return decoded.ok && decoded.record.pid === pid && decoded.record.started === record.started;
  };
  return {
    place,
    current: () => record,
    write: async (update) => {
      const own = await stillOwn();
      if (own !== true) {
        return {
          ok: false,
          error:
            own === false
              ? new NodeRecordRefused(
                  "taken_over",
                  `another kodel daemon took over the record ${place.file}`,
                )
              : own,
        };
      }
      const next: NodeRecord = {
        ...record,
        ...(update.cycle_at === undefined ? {} : { cycle_at: update.cycle_at }),
        ...(update.projects === undefined ? {} : { projects: update.projects }),
        ...(update.url === undefined ? {} : { url: update.url }),
        ...(update.listen === undefined ? {} : { listen: update.listen }),
      };
      try {
        await writeAtomic(place.file, encodeNodeRecord(next), pid);
        record = next;
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      }
    },
    release: async () => {
      if ((await stillOwn()) === true) await rm(place.file, { force: true });
    },
  };
}

export type NodeRecordRead =
  | { kind: "record"; record: NodeRecord; alive: boolean }
  | { kind: "unreadable"; why: string };

/**
 * The record for `kodel daemon status`, and whether its process is still the node; `undefined` when
 * no node has a record. A record that cannot be read, or that a newer kodel wrote, is `unreadable`
 * and names the file.
 */
export async function readNodeRecord(
  place: NodePlace,
  options: NodeProcessCheck = {},
): Promise<NodeRecordRead | undefined> {
  let text: string | undefined;
  try {
    text = await readText(place.file);
  } catch (error) {
    return { kind: "unreadable", why: error instanceof Error ? error.message : String(error) };
  }
  if (text === undefined) return undefined;
  const decoded = decodeText(text);
  if (!decoded.ok) return { kind: "unreadable", why: `${decoded.why}: ${place.file}` };
  const isSame = checkOf(options);
  return {
    kind: "record",
    record: decoded.record,
    alive: isSame(decoded.record.pid, decoded.record.identity),
  };
}
