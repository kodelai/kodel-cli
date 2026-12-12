/**
 * The stored records of a session, one codec each. `decode` reads what a file holds into the model (a known `v`
 * ignores unknown optional fields, because builds of different age write one directory; a newer `v` is refused);
 * `encode` is an allow-list: it writes every known field of the model or refuses (a strict schema), so nothing
 * is dropped without notice. `SESSION_RECORD_CAPABILITIES` says what a `v` can hold. Version 2 named the project
 * of the session by uuid and stamped the records that change a session's state (its start, a stop) with the epoch
 * of the host; records of version 1 are not read. No record may carry a credential (`secret-fields.ts`).
 */
import { z } from "zod";
import { FIRST_EPOCH, UUID_PATTERN } from "../project";
import { assertNoSecrets } from "../secret-fields";
import {
  AGENT_ENGINE_PATTERN,
  AGENT_SESSION_PATTERN,
  SESSION_FORMAT_VERSION,
  SESSION_ID_PATTERN,
} from "../session";

const identity = z
  .object({
    method: z.enum(["proc-ticks", "ps-lstart"]),
    value: z.string(),
    boot: z.string().optional(),
  })
  .strict();

const processRef = z.object({ pid: z.number().int(), identity: identity.optional() }).strict();

const state = z.enum(["starting", "running", "exited", "killed", "lost"]);
const reason = z.enum([
  "stopped",
  "timeout",
  "start_late",
  "rules_unknown",
  "holder_error",
  "no_status",
  "holder_gone",
]);

const specShape = z
  .object({
    command: z.string().optional(),
    argv: z.array(z.string()).optional(),
    cwd: z.string(),
    inheritEnv: z.boolean().optional(),
    input: z.boolean().optional(),
    timeoutMs: z.number().optional(),
    name: z.string().optional(),
    mode: z.enum(["pipes", "pty", "sdk"]).optional(),
    lifetime: z.enum(["detached", "with-starter"]).optional(),
    origin: z.enum(["cli", "host"]).optional(),
    parent: z.string().optional(),
    envNames: z.array(z.string()),
  })
  .strict();

/**
 * Who started the session, as a kind (`by`, `via` of `run_started.origin`) and never a text: `origin` of the
 * spec already means `cli` or `host`. Plain strings, so a later build's path does not make an older one
 * unable to read the record.
 */
const startedShape = z
  .object({ by: z.string().regex(/^[a-z]{1,16}$/), via: z.string().regex(/^[a-z]{1,16}$/) })
  .strict();

export const sessionRecordSchema = z
  .object({
    v: z.number().int(),
    id: z.string(),
    name: z.string().optional(),
    /** A mode this build does not know makes the record unreadable (`CANNOT_READ`), never a guess. */
    mode: z.enum(["pipes", "pty", "sdk"]),
    spec: specShape,
    started: z.number(),
    /** Who started it, when a path that knows says so (a person at the TUI or the web, an agent through a manager). */
    startedBy: startedShape.optional(),
    root: z.string(),
    machine: z.string().optional(),
    /** The project the session works in, by its uuid; absent when the starter knows of none. */
    project: z.string().regex(UUID_PATTERN).optional(),
    /** The epoch of the host that started it. */
    epoch: z.number().int().min(FIRST_EPOCH),
  })
  .strict();

export const statusRecordSchema = z
  .object({
    v: z.number().int(),
    state,
    by: z.enum(["holder", "reader"]),
    holder: processRef.optional(),
    child: processRef.optional(),
    exitCode: z.number().optional(),
    signal: z.string().optional(),
    reason: reason.optional(),
    lastOutputAt: z.number().optional(),
    since: z.number(),
    build: z.string().optional(),
    /** Where the holder of a terminal session listens. Only in a `running` record, and only a hint. */
    sock: z.string().optional(),
  })
  .strict();

export const stopRecordSchema = z
  .object({
    v: z.number().int(),
    by: z.string(),
    at: z.number(),
    /** The epoch of the host that asked for the stop. */
    epoch: z.number().int().min(FIRST_EPOCH),
    /** A note on a stop that is a person's for every reader: it came through a manager (`manager`) or the web page (`web`). Never read to decide. */
    via: z
      .string()
      .regex(/^[a-z]{1,16}$/)
      .optional(),
    identity: identity.optional(),
  })
  .strict();

export const nameMarkerSchema = z
  .object({ v: z.number().int(), name: z.string(), id: z.string(), started: z.number() })
  .strict();

/**
 * `agent.json`: the coding agent a session runs. A file of its own beside the write-once `session.json`, so an
 * engine whose conversation id is known only after the start (`observed`) needs no change of the format. It holds
 * validated shapes only: never a prompt, never an argv.
 */
export const agentRecordSchema = z
  .object({
    v: z.number().int(),
    engine: z.string().regex(AGENT_ENGINE_PATTERN),
    session: z.string().regex(AGENT_SESSION_PATTERN).optional(),
    /** Who named `session`: the starter chose it, or it was read from the engine's own files after the start. */
    source: z.enum(["chosen", "observed"]).optional(),
    /** The session whose conversation this one continues. */
    resumes: z.string().regex(SESSION_ID_PATTERN).optional(),
    /** The host drives the agent's run one step at a time (decision V13). */
    driver: z.literal("host").optional(),
  })
  .strict();

/**
 * `worker.json`: what a session a person started by hand, with no run, is about (the web UI's Worker mode). A file
 * of its own beside `agent.json`, written with the folder, so a build that does not know it reads the same status
 * without it. Never a prompt: `title` is the first line of the first message, redacted before it is written.
 */
export const workerRecordSchema = z
  .object({
    v: z.number().int(),
    /** The task the session works on, by its key; none for a session without one. */
    task: z.string().min(1).max(100).optional(),
    title: z.string().max(200),
    /** The branch of the worktree at the start (`(detached)` for a detached head). */
    branch: z.string().min(1).max(300),
    /** The session works in the worktree of an open run (it did not make its own). */
    shared: z.boolean(),
    /** `task` was given afterwards (TS5): who tied the session to it, and when (milliseconds). */
    linked: z
      .object({ by: z.enum(["person", "agent"]), at: z.number().int().nonnegative() })
      .strict()
      .optional(),
  })
  .strict();

export type SessionRecord = z.infer<typeof sessionRecordSchema>;
export type StatusRecord = z.infer<typeof statusRecordSchema>;
export type StopRecord = z.infer<typeof stopRecordSchema>;
export type NameMarker = z.infer<typeof nameMarkerSchema>;
export type AgentRecord = z.infer<typeof agentRecordSchema>;
export type SessionWorkerRecord = z.infer<typeof workerRecordSchema>;
export type ProcessIdentity = z.infer<typeof identity>;

export type RecordKind = "session" | "status" | "stop" | "name" | "agent" | "worker";

const schemas = {
  session: sessionRecordSchema,
  status: statusRecordSchema,
  stop: stopRecordSchema,
  name: nameMarkerSchema,
  agent: agentRecordSchema,
  worker: workerRecordSchema,
} as const;

type ModelOf = {
  session: SessionRecord;
  status: StatusRecord;
  stop: StopRecord;
  name: NameMarker;
  agent: AgentRecord;
  worker: SessionWorkerRecord;
};

export type DecodeResult<K extends RecordKind> =
  | { ok: true; record: ModelOf[K] }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

/** What a stored `v` can hold; a field outside it needs a new `v`. */
export const SESSION_RECORD_CAPABILITIES = {
  2: {
    kinds: ["session", "status", "stop", "name", "agent", "worker"] as RecordKind[],
    /** `agent.json`: a file a build that does not know it never reads; it derives the same status without it. */
    agent: true,
    /** `worker.json`: a session started by hand with no run; a build that does not know the file never reads it and derives the same status. */
    worker: true,
    pty: true,
    /**
     * `mode: sdk` (TASK-FHXB, D-14): a value an older build of `v` 1 reads as `CANNOT_READ`, so it lists one
     * unreadable row and keeps the record (`rm` refuses it while its holder lives, `prune` leaves it). The `v`
     * is bumped when the format is frozen.
     */
    sdk: true,
    /** `spec.parent`: the id of the session that started this one. A link only; the cascade is `lifetime: with-starter` alone. */
    parent: true,
    /** `events.jsonl`, the feed of an sdk session: a file of its own with its own codec (`sessions/events.ts`). */
    events: true,
    /** `status.sock`: an optional field a build that does not know it drops without changing any status. */
    sock: true,
    /** `startedBy` of `session.json` and `via` of the stop record: optional notes a build that does not know them drops. */
    startedBy: true,
    stopVia: true,
    tombstone: true,
  },
} as const;

export function decodeRecord<K extends RecordKind>(kind: K, raw: unknown): DecodeResult<K> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v !== "number" || !Number.isInteger(v))
    return { ok: false, code: "CANNOT_READ", why: "no v" };
  if (v > SESSION_FORMAT_VERSION) return { ok: false, code: "NEWER_FORMAT", why: `v ${v}` };
  if (v < SESSION_FORMAT_VERSION) {
    return { ok: false, code: "CANNOT_READ", why: `v ${v} is a format this kodel does not read` };
  }
  // `encode` is strict. `decode` is tolerant at every level: a key the schema does not know is removed and the
  // read repeated; an identity whose method this build does not know is dropped (no identity: fail closed later).
  const candidate: unknown = structuredClone(raw);
  for (let round = 0; round < 12; round++) {
    const parsed = schemas[kind].safeParse(candidate);
    if (parsed.success) return { ok: true, record: parsed.data as ModelOf[K] };
    let changed = false;
    for (const issue of parsed.error.issues) {
      if (issue.code === "unrecognized_keys") {
        const holder = at(candidate, issue.path);
        if (holder && typeof holder === "object") {
          for (const key of issue.keys) delete (holder as Record<string, unknown>)[key];
          changed = true;
        }
      } else if (
        issue.code === "invalid_enum_value" &&
        issue.path.at(-1) === "method" &&
        issue.path.at(-2) === "identity"
      ) {
        const owner = at(candidate, issue.path.slice(0, -2));
        if (owner && typeof owner === "object") {
          delete (owner as Record<string, unknown>).identity;
          changed = true;
        }
      }
    }
    if (!changed) {
      const first = parsed.error.issues[0];
      return {
        ok: false,
        code: "CANNOT_READ",
        why: `${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid"}`,
      };
    }
  }
  return { ok: false, code: "CANNOT_READ", why: "too many unknown fields" };
}

const at = (root: unknown, path: (string | number)[]): unknown => {
  let cursor = root;
  for (const key of path) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string | number, unknown>)[key];
  }
  return cursor;
};

/** The text of a record as it is stored. Refuses a model with an unknown field or a missing one. */
export function encodeRecord<K extends RecordKind>(kind: K, model: ModelOf[K]): string {
  const parsed = schemas[kind].parse(model);
  assertNoSecrets(parsed, `the ${kind} record of a session`);
  return JSON.stringify(parsed);
}
