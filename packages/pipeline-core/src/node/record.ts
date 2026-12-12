/**
 * The record of a running node, `kodel daemon`: `<state base>/daemon/<uid>.json` (TASK-JEGN). One
 * node per user serves every registered project; the record says which process it is, where it
 * listens and what it does with each project, so a second node refuses and `kodel daemon status` can
 * tell. Machine-local, not history (the "daemon formats" family). One codec: `decode` ignores unknown
 * optional fields of a known `v` (builds of different age read one file) and refuses a newer `v`;
 * `encode` is strict and writes every field or refuses.
 */
import { z } from "zod";

export const NODE_RECORD_VERSION = 1;

const identity = z
  .object({
    method: z.enum(["proc-ticks", "ps-lstart"]),
    value: z.string(),
    boot: z.string().optional(),
  })
  .strict();

const time = z.number().int().nonnegative();

export const NODE_PROJECT_STATES = ["active", "idle", "off", "error", "missing"] as const;

const projectSchema = z
  .object({
    id: z.string().min(1),
    path: z.string().min(1),
    /**
     * `active`: served; `idle`: registered with `serve` on but nothing to start (or its config turns
     * serving off); `off`: `serve` is off; `error`: it cannot be opened, its cycle failed or hangs, or another process holds its serve record; `missing`: the folder is gone.
     */
    state: z.enum(NODE_PROJECT_STATES),
    reason: z.string().optional(),
    /**
     * What went wrong, for `kodel daemon status` only (the error's text, redacted); `reason` stays fixed
     * words because it goes out through the API.
     */
    detail: z.string().optional(),
    /** Since when the node serves it (milliseconds). */
    serving_since: time.optional(),
    /**
     * The agents of the project at work at its last cycle, as the host counted them (runs' agents and sessions started
     * by hand): what a start made outside the node (the TUI) adds to the executor's load.
     */
    working: z.number().int().nonnegative().optional(),
  })
  .strict();

export const nodeRecordSchema = z
  .object({
    v: z.number().int().positive(),
    pid: z.number().int().positive(),
    /** The process identity of `pid` (POSIX), so a reused pid is told from the node. */
    identity: identity.optional(),
    started: time,
    /** When it finished its last cycle; absent before the first. */
    cycle_at: time.optional(),
    /** The kodel build it runs. */
    build: z.string(),
    state_base: z.string().min(1),
    listen: z
      .object({
        host: z.string().min(1),
        port: z.number().int().min(0).max(65_535),
      })
      .strict(),
    /** The address a person opens; absent until the server listens. */
    url: z.string().optional(),
    /** Whether it serves MCP. */
    mcp: z.boolean(),
    /** `--ask`: paired devices may ask a read-only copy of a run's agent session questions. */
    ask: z.boolean(),
    /** `--self-update <channel>`: the channel of npm the node updates its own kodel from. */
    self_update: z
      .object({ channel: z.string().min(1) })
      .strict()
      .optional(),
    projects: z.array(projectSchema),
    /**
     * The newest version of the registry (`projects.yaml`) this node reads. A node of an older build does not write
     * it, which means 1: `kodel project add|rm|pause|resume` refuse to write a registry with a `manager:` block while such a
     * node runs, because it would stay on the last registry it read.
     */
    registry: z.number().int().positive().optional(),
    /** The executor of this node: the agents it runs at work at once (`max_agents`) and how many are at work now. */
    agents: z
      .object({
        max_agents: z.number().int().positive(),
        working: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type NodeRecord = z.infer<typeof nodeRecordSchema>;
export type NodeProjectState = NodeRecord["projects"][number];

export type NodeRecordDecode =
  | { ok: true; record: NodeRecord }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

/** What a stored `v` can hold; a field outside it needs a new `v`. */
export const NODE_RECORD_CAPABILITIES = {
  1: { identity: true, projects: true, registry: true },
} as const;

const at = (root: unknown, path: (string | number)[]): unknown => {
  let cursor = root;
  for (const key of path) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string | number, unknown>)[key];
  }
  return cursor;
};

/** The record from the parsed file. */
export function decodeNodeRecord(raw: unknown): NodeRecordDecode {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "CANNOT_READ", why: "not an object" };
  }
  const v = (raw as { v?: unknown }).v;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    return { ok: false, code: "CANNOT_READ", why: "no v" };
  }
  if (v > NODE_RECORD_VERSION) {
    return {
      ok: false,
      code: "NEWER_FORMAT",
      why: `v ${v}: written by a newer kodel, upgrade kodel`,
    };
  }
  // Unknown keys are dropped at every level and the read repeated; an identity whose method this
  // build does not know is dropped too (no identity: the process is not trusted to be the node).
  const candidate: unknown = structuredClone(raw);
  for (let round = 0; round < 16; round++) {
    const parsed = nodeRecordSchema.safeParse(candidate);
    if (parsed.success) return { ok: true, record: parsed.data };
    let changed = false;
    for (const issue of parsed.error.issues) {
      if (issue.code === "unrecognized_keys") {
        const holder = at(candidate, issue.path);
        if (holder !== null && typeof holder === "object") {
          for (const key of issue.keys) delete (holder as Record<string, unknown>)[key];
          changed = true;
        }
      } else if (
        issue.code === "invalid_enum_value" &&
        issue.path.join(".") === "identity.method"
      ) {
        delete (candidate as Record<string, unknown>).identity;
        changed = true;
      }
    }
    if (!changed) {
      const first = parsed.error.issues[0];
      return {
        ok: false,
        code: "CANNOT_READ",
        why: `${first?.path.join(".") || "?"}: ${first?.message ?? "invalid"}`,
      };
    }
  }
  return { ok: false, code: "CANNOT_READ", why: "too many unknown fields" };
}

/** The text of the record as it is stored. Throws for a model with an unknown or a missing field. */
export function encodeNodeRecord(record: NodeRecord): string {
  return `${JSON.stringify(nodeRecordSchema.parse(record), null, 2)}\n`;
}
