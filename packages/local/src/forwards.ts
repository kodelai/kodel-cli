/**
 * The ports of a workspace a person opens in a browser (TASK-WS, `docs/workspaces.md`, "Ports"): a forward is the node's
 * record of one port of a workspace, reached at `ws-<id>.localhost:<node port>` through the node's proxy. The records are
 * the node's, in `<state base>/forwards/<id>.json`; an agent asks for one with `workspace_open_port` and never writes
 * them. Only a port a process of a live session of the workspace listens on is opened, and never one of the session's
 * holder or its engine (the MCP bridge, the engine's own ports): the node itself is never in that tree.
 *
 * A browser gets in with a one-time link a person makes (`kodel port link`), good for `LOGIN_TTL_MS`: it is exchanged
 * for a cookie of that forward's host only. The node keeps hashes of the link's token and of the cookie, never the
 * values.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { withDirLock } from "./dir-lock";
import { sameProcess } from "./process-table";
import { dockerClientEnv } from "./sandbox/docker";
import { containerName } from "./sandbox/docker-policy";
import { sessionPlace } from "./session-paths";
import { readWorkspaceRecord } from "./workspace-records";

export const FORWARD_ID = /^[0-9a-f]{32}$/;
/** How long a link to log in to a forward is good for. */
export const LOGIN_TTL_MS = 60_000;
/** The cookie of a forward's host. */
export const FORWARD_COOKIE = "kodel_fwd";
const MAX_COOKIES = 64;
const MAX_OPEN_PER_WORKSPACE = 16;

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);

const forwardSchema = z
  .object({
    v: z.literal(1),
    id: z.string().regex(FORWARD_ID),
    workspace: z.string().min(1).max(64),
    port: z.number().int().min(1).max(65_535),
    label: z.string().max(80).optional(),
    /** Who may open it. On a node of one person `members` is `owner`; `public` is only a person's. */
    visibility: z.enum(["owner", "members", "public"]),
    status: z.enum(["open", "closed", "dead"]),
    created_via: z.enum(["agent", "person"]),
    run: z.string().max(64).optional(),
    created_at: z.number().int(),
    closed_at: z.number().int().optional(),
    /** Why it is `dead`: what the last check of its listener found. */
    reason: z.string().max(300).optional(),
    logins: z.array(z.object({ hash: hashSchema, expires: z.number().int() }).strict()),
    cookies: z.array(z.object({ hash: hashSchema, created: z.number().int() }).strict()),
    /** The link a person shared it with (`visibility: public`), by its hash: good until they take it back. */
    share: hashSchema.optional(),
  })
  .strict();

export type ForwardRecord = z.infer<typeof forwardSchema>;

/** What a person or an agent is shown of a forward: never a hash. */
export interface ForwardView {
  id: string;
  workspace: string;
  port: number;
  label?: string;
  visibility: ForwardRecord["visibility"];
  status: ForwardRecord["status"];
  created_via: ForwardRecord["created_via"];
  run?: string;
  created_at: number;
  reason?: string;
}

export const forwardView = (r: ForwardRecord): ForwardView => ({
  id: r.id,
  workspace: r.workspace,
  port: r.port,
  ...(r.label === undefined ? {} : { label: r.label }),
  visibility: r.visibility,
  status: r.status,
  created_via: r.created_via,
  ...(r.run === undefined ? {} : { run: r.run }),
  created_at: r.created_at,
  ...(r.reason === undefined ? {} : { reason: r.reason }),
});

const dirOf = (stateBase: string) => join(stateBase, "forwards");
const fileOf = (stateBase: string, id: string) => join(dirOf(stateBase), `${id}.json`);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const sameHash = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function readForward(stateBase: string, id: string): ForwardRecord | undefined {
  if (!FORWARD_ID.test(id)) return undefined;
  try {
    const parsed = forwardSchema.safeParse(JSON.parse(readFileSync(fileOf(stateBase, id), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function writeForward(stateBase: string, record: ForwardRecord): void {
  mkdirSync(dirOf(stateBase), { recursive: true, mode: 0o700 });
  const file = fileOf(stateBase, record.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

const lockOf = (stateBase: string) => {
  mkdirSync(dirOf(stateBase), { recursive: true, mode: 0o700 });
  return join(dirOf(stateBase), ".lock");
};

async function update(
  stateBase: string,
  id: string,
  fn: (r: ForwardRecord) => ForwardRecord,
): Promise<ForwardRecord | undefined> {
  return withDirLock(lockOf(stateBase), async () => {
    const found = readForward(stateBase, id);
    if (found === undefined) return undefined;
    const next = fn(found);
    writeForward(stateBase, next);
    return next;
  });
}

/** The forwards of the node, of one workspace when given; the newest first. */
export function listForwards(stateBase: string, workspace?: string): ForwardRecord[] {
  let names: string[];
  try {
    names = readdirSync(dirOf(stateBase));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => readForward(stateBase, n.slice(0, -5)))
    .filter((r): r is ForwardRecord => r !== undefined)
    .filter((r) => workspace === undefined || r.workspace === workspace)
    .sort((a, b) => b.created_at - a.created_at);
}

/**
 * Opens a forward of a port of a workspace, or answers the one already open for it. `check` says whether the port may
 * be opened (`forwardTarget`); it runs under the lock of the records.
 */
export async function openForward(input: {
  stateBase: string;
  workspace: string;
  port: number;
  label?: string;
  visibility: ForwardRecord["visibility"];
  createdVia: ForwardRecord["created_via"];
  run?: string;
  now?: number;
  check: () => Promise<TargetCheck>;
}): Promise<ForwardRecord> {
  return withDirLock(lockOf(input.stateBase), async () => {
    const open = listForwards(input.stateBase, input.workspace).filter((r) => r.status === "open");
    const same = open.find((r) => r.port === input.port);
    if (same !== undefined) return same;
    if (open.length >= MAX_OPEN_PER_WORKSPACE) {
      throw new ForwardRefused(
        `workspace ${input.workspace} has ${open.length} ports open already (the limit is ${MAX_OPEN_PER_WORKSPACE}): close one`,
      );
    }
    const target = await input.check();
    if (!target.ok) throw new ForwardRefused(target.reason);
    const record: ForwardRecord = {
      v: 1,
      id: randomBytes(16).toString("hex"),
      workspace: input.workspace,
      port: input.port,
      ...(input.label === undefined ? {} : { label: input.label }),
      visibility: input.visibility,
      status: "open",
      created_via: input.createdVia,
      ...(input.run === undefined ? {} : { run: input.run }),
      created_at: input.now ?? Date.now(),
      logins: [],
      cookies: [],
    };
    writeForward(input.stateBase, record);
    return record;
  });
}

export class ForwardRefused extends Error {}

export async function closeForward(
  stateBase: string,
  id: string,
  now = Date.now(),
): Promise<ForwardRecord | undefined> {
  return update(stateBase, id, (r) => ({
    ...withoutShare(r),
    status: "closed",
    closed_at: now,
    logins: [],
    cookies: [],
  }));
}

const withoutShare = (r: ForwardRecord): ForwardRecord => {
  const { share: _share, ...rest } = r;
  return rest;
};

/** Marks a forward whose listener is gone `dead`, with why; its cookies go with it. */
export async function markForwardDead(
  stateBase: string,
  id: string,
  reason: string,
): Promise<void> {
  await update(stateBase, id, (r) =>
    r.status === "open"
      ? {
          ...withoutShare(r),
          status: "dead",
          reason: reason.slice(0, 300),
          logins: [],
          cookies: [],
        }
      : r,
  );
}

/** A one-time token to log in to an open forward, good for `LOGIN_TTL_MS`; the record keeps its hash. */
export async function makeLoginToken(
  stateBase: string,
  id: string,
  now = Date.now(),
): Promise<string | undefined> {
  const token = randomBytes(24).toString("base64url");
  const done = await update(stateBase, id, (r) =>
    r.status !== "open"
      ? r
      : {
          ...r,
          logins: [
            ...r.logins.filter((l) => l.expires > now).slice(-7),
            { hash: sha256(token), expires: now + LOGIN_TTL_MS },
          ],
        },
  );
  return done?.status === "open" ? token : undefined;
}

/**
 * Takes a login token (once) and answers the secret of a new cookie of the forward, kept by its hash; none for a token
 * that is unknown, used or late.
 */
export async function useLoginToken(
  stateBase: string,
  id: string,
  token: string,
  now = Date.now(),
): Promise<string | undefined> {
  if (token.length < 16 || token.length > 128) return undefined;
  const hash = sha256(token);
  const secret = randomBytes(32).toString("hex");
  let taken = false;
  await update(stateBase, id, (r) => {
    if (r.status !== "open") return r;
    const login = r.logins.find((l) => sameHash(l.hash, hash) && l.expires > now);
    if (login === undefined) return r;
    taken = true;
    return {
      ...r,
      logins: r.logins.filter((l) => l !== login && l.expires > now),
      cookies: [...r.cookies.slice(-(MAX_COOKIES - 1)), { hash: sha256(secret), created: now }],
    };
  });
  return taken ? secret : undefined;
}

/**
 * Shares an open forward with anyone who has the link (`visibility: public`), a person's act: the token is shown once
 * and kept by its hash; a new share replaces the old one.
 */
export async function shareForward(stateBase: string, id: string): Promise<string | undefined> {
  const token = randomBytes(24).toString("base64url");
  const done = await update(stateBase, id, (r) =>
    r.status !== "open" ? r : { ...r, visibility: "public", share: sha256(token) },
  );
  return done?.status === "open" ? token : undefined;
}

/** Takes the share back: the forward is its owner's again, and the browsers that came by the share are out. */
export async function unshareForward(
  stateBase: string,
  id: string,
): Promise<ForwardRecord | undefined> {
  return update(stateBase, id, (r) => {
    const { share: _share, ...rest } = r;
    return { ...rest, visibility: "owner", cookies: [], logins: [] };
  });
}

/** The secret of a new cookie for a browser that came with the forward's share link; none for another token. */
export async function useShareToken(
  stateBase: string,
  id: string,
  token: string,
  now = Date.now(),
): Promise<string | undefined> {
  if (token.length < 16 || token.length > 128) return undefined;
  const hash = sha256(token);
  const secret = randomBytes(32).toString("hex");
  let taken = false;
  await update(stateBase, id, (r) => {
    if (r.status !== "open" || r.visibility !== "public" || r.share === undefined) return r;
    if (!sameHash(r.share, hash)) return r;
    taken = true;
    return {
      ...r,
      cookies: [...r.cookies.slice(-(MAX_COOKIES - 1)), { hash: sha256(secret), created: now }],
    };
  });
  return taken ? secret : undefined;
}

/** Whether a cookie's secret is one of the open forward's. */
export function cookieAllowed(record: ForwardRecord, secret: string | undefined): boolean {
  if (record.status !== "open" || secret === undefined || !/^[0-9a-f]{64}$/.test(secret)) {
    return false;
  }
  const hash = sha256(secret);
  return record.cookies.some((c) => sameHash(c.hash, hash));
}

// ── who listens ─────────────────────────────────────────────────────────────

/** Where a forwarded port is: on this machine, or inside the workspace's docker sandbox (`container`). */
export type TargetCheck =
  | { ok: true; pid: number; container?: string }
  | { ok: false; reason: string };

/** How the processes are read: a seam for the tests. */
export interface ProcessProbe {
  /** The processes that listen on the TCP port. */
  listeners(port: number): number[];
  /** pid → parent pid of every process. */
  parents(): Map<number, number>;
  /** The holders of the live sessions that work in a folder (the session's `cwd` in it). */
  holders(projectRoot: string, folder: string): number[];
  /** The running docker sandbox of a workspace's folder, by its container's name; none without one. */
  container?(folder: string): string | undefined;
  /** The processes that listen on the TCP port inside a container, each with its parent (0: started by `docker exec`). */
  containerListeners?(name: string, port: number): { pid: number; ppid: number }[];
}

/** Run by the image's node inside the container: the processes that listen on a port, with their parents. */
export const CONTAINER_LISTENERS_SCRIPT =
  'const fs=require("fs");const hex=Number(process.argv[1]).toString(16).toUpperCase().padStart(4,"0");' +
  "const inodes=new Set();" +
  'for(const t of["/proc/net/tcp","/proc/net/tcp6"]){let x="";try{x=fs.readFileSync(t,"utf8")}catch{continue}' +
  'for(const l of x.split("\\n").slice(1)){const c=l.trim().split(/\\s+/);if(c[1]&&c[1].endsWith(":"+hex)&&c[3]==="0A"&&c[9])inodes.add(c[9])}}' +
  'const out=[];for(const p of fs.readdirSync("/proc")){if(!/^\\d+$/.test(p))continue;let fds=[];' +
  'try{fds=fs.readdirSync("/proc/"+p+"/fd")}catch{continue}for(const f of fds){try{' +
  'const m=/^socket:\\[(\\d+)\\]$/.exec(fs.readlinkSync("/proc/"+p+"/fd/"+f));' +
  'if(m&&inodes.has(m[1])){const st=fs.readFileSync("/proc/"+p+"/stat","utf8");' +
  'out.push({pid:Number(p),ppid:Number(st.slice(st.lastIndexOf(")")+2).split(" ")[1])});break}}catch{}}}' +
  "process.stdout.write(JSON.stringify(out));";

function dockerContainer(folder: string): string | undefined {
  const name = containerName(folder);
  const out = spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], {
    encoding: "utf8",
    timeout: 5_000,
    env: dockerClientEnv(process.env),
  });
  return out.status === 0 && out.stdout.trim() === "true" ? name : undefined;
}

function dockerListeners(name: string, port: number): { pid: number; ppid: number }[] {
  const out = spawnSync(
    "docker",
    ["exec", name, "node", "-e", CONTAINER_LISTENERS_SCRIPT, String(port)],
    { encoding: "utf8", timeout: 10_000, env: dockerClientEnv(process.env) },
  );
  if (out.status !== 0) return [];
  try {
    const rows = JSON.parse(out.stdout) as unknown;
    if (!Array.isArray(rows)) return [];
    return rows.filter(
      (r): r is { pid: number; ppid: number } =>
        typeof r === "object" &&
        r !== null &&
        Number.isInteger((r as { pid: unknown }).pid) &&
        Number.isInteger((r as { ppid: unknown }).ppid),
    );
  } catch {
    return [];
  }
}

function listenersDarwin(port: number): number[] {
  const out = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return (out.stdout ?? "")
    .split("\n")
    .filter((l) => /^p\d+$/.test(l))
    .map((l) => Number(l.slice(1)));
}

function listenersLinux(port: number): number[] {
  const inodes = new Set<string>();
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = readFileSync(table, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      // local_address is `ADDR:PORT`, st 0A is LISTEN, inode is the tenth column.
      if (cols[1]?.endsWith(`:${hex}`) && cols[3] === "0A" && cols[9] !== undefined) {
        inodes.add(cols[9]);
      }
    }
  }
  if (inodes.size === 0) return [];
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${name}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${name}/fd/${fd}`));
        if (m?.[1] !== undefined && inodes.has(m[1])) {
          pids.push(Number(name));
          break;
        }
      } catch {
        // gone, or not ours
      }
    }
  }
  return pids;
}

function parentsTable(): Map<number, number> {
  const out = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5_000 });
  const map = new Map<number, number>();
  for (const line of (out.stdout ?? "").split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (p === undefined || pp === undefined || Number.isNaN(p) || Number.isNaN(pp)) continue;
    map.set(p, pp);
  }
  return map;
}

const inside = (folder: string, path: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/** The holders of the live sessions of a project whose `cwd` is in `folder`, from the session records. */
function liveHolders(stateBase: string, projectRoot: string, folder: string): number[] {
  const { dir } = sessionPlace({ base: stateBase, root: projectRoot });
  let ids: string[];
  try {
    ids = readdirSync(dir);
  } catch {
    return [];
  }
  const holders: number[] = [];
  for (const id of ids) {
    try {
      const session = JSON.parse(readFileSync(join(dir, id, "session.json"), "utf8")) as {
        spec?: { cwd?: unknown };
      };
      const status = JSON.parse(readFileSync(join(dir, id, "status.json"), "utf8")) as {
        state?: unknown;
        holder?: { pid?: unknown; identity?: Parameters<typeof sameProcess>[1] };
      };
      const cwd = session.spec?.cwd;
      const pid = status.holder?.pid;
      if (typeof cwd !== "string" || typeof pid !== "number" || !Number.isInteger(pid)) continue;
      if (status.state !== "running" && status.state !== "starting") continue;
      if (!inside(folder, cwd) || !sameProcess(pid, status.holder?.identity)) continue;
      holders.push(pid);
    } catch {
      // a session being made, or one whose records are not readable: not one to trust
    }
  }
  return holders;
}

export const systemProbe = (stateBase: string): ProcessProbe => ({
  listeners: (port) =>
    process.platform === "linux" ? listenersLinux(port) : listenersDarwin(port),
  parents: parentsTable,
  holders: (root, folder) => liveHolders(stateBase, root, folder),
  container: dockerContainer,
  containerListeners: dockerListeners,
});

/**
 * Whether a port of a workspace may be forwarded now: a process listens on it that descends from the holder of a live
 * session of the workspace, and is neither that holder nor one of its own children (the engine). Every listener of the
 * port must be such a process.
 */
export function forwardTarget(
  stateBase: string,
  workspace: string,
  port: number,
  probe: ProcessProbe = systemProbe(stateBase),
): TargetCheck {
  let record: ReturnType<typeof readWorkspaceRecord>;
  try {
    record = readWorkspaceRecord(stateBase, workspace);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (record === undefined || record.status === "deleted") {
    return { ok: false, reason: `there is no workspace ${workspace}` };
  }
  const holders = new Set(probe.holders(record.project, record.path));
  if (holders.size === 0) {
    return { ok: false, reason: `no session works in workspace ${workspace} now` };
  }
  const listeners = probe.listeners(port);
  if (listeners.length === 0) {
    // Inside the workspace's docker sandbox: a process `docker exec` started (the engine, its own server) has the
    // parent 0, and an orphan the container's init (1); a program the agent started has neither.
    const container = probe.container?.(record.path);
    if (container !== undefined && probe.containerListeners !== undefined) {
      const inside = probe.containerListeners(container, port);
      if (inside.length === 0) return { ok: false, reason: `nothing listens on port ${port}` };
      for (const row of inside) {
        if (row.ppid === 0 || row.ppid === 1) {
          return {
            ok: false,
            reason: `port ${port} is not listened on by a program a session of workspace ${workspace} started`,
          };
        }
      }
      return { ok: true, pid: (inside[0] as { pid: number }).pid, container };
    }
    return { ok: false, reason: `nothing listens on port ${port}` };
  }
  const parents = probe.parents();
  for (const pid of listeners) {
    if (pid === process.pid) return { ok: false, reason: `port ${port} is kodel's own` };
    let child = pid;
    let up = parents.get(pid);
    let hops = 0;
    let found = false;
    while (up !== undefined && up > 1 && hops < 64) {
      if (holders.has(up)) {
        found = true;
        break;
      }
      child = up;
      up = parents.get(up);
      hops++;
    }
    // `child` is now the holder's own child: the engine, or what the holder started. The listener must be below it.
    if (!found || holders.has(pid) || child === pid) {
      return {
        ok: false,
        reason: `port ${port} is not listened on by a program a session of workspace ${workspace} started`,
      };
    }
  }
  return { ok: true, pid: listeners[0] as number };
}
