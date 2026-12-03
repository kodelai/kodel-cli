/**
 * How the server of a manager of the node knows whose it is (TASK-JEGN stage 4). It is started by the engine the
 * holder of a manager session started, so it walks up its own parents and takes the first one a record of the place of
 * the managers names as its holder, with the identity that record holds. No variable of the environment is read:
 * codex passes almost none. Every question that cannot be answered is a refusal.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { SessionError } from "@kodel-ai/pipeline-core";
import { type ProcessIdentity, processIdentity, sameIdentity } from "./process-table";
import { type GuardView, systemGuardView } from "./session-guard";
import type { SessionPlace } from "./session-paths";
import { readAgent, readStatus } from "./session-records";

export interface OwnManagerSession {
  /** The session this server serves. */
  id: string;
  /** The sessions of its conversation, newest first (this one, the one it resumes, ...). */
  chain: string[];
  holder: { pid: number; identity: ProcessIdentity };
}

export type OwnLookup = { ok: true; session: OwnManagerSession } | { ok: false; reason: string };

const ancestors = (view: GuardView, from: number): number[] | undefined => {
  const out: number[] = [];
  const rows = view.rows();
  let at = from;
  for (let depth = 0; depth < 64; depth++) {
    const parent =
      rows !== undefined ? rows.find((row) => row.pid === at)?.ppid : view.parentOf?.(at);
    if (parent === undefined || parent <= 1 || out.includes(parent)) {
      return out.length > 0 ? out : undefined;
    }
    out.push(parent);
    at = parent;
  }
  return out;
};

/** The chain of a session: it and the sessions its `agent.resumes` leads to. */
export const conversationChain = (place: SessionPlace, id: string): string[] => {
  const chain = [id];
  for (let hops = 0; hops < 500; hops++) {
    const agent = readAgent(join(place.dir, chain[chain.length - 1] as string));
    if (typeof agent === "string" || agent.resumes === undefined || chain.includes(agent.resumes)) {
      break;
    }
    chain.push(agent.resumes);
  }
  return chain;
};

/** The manager session whose holder is above this process. */
export function findOwnManagerSession(
  place: SessionPlace,
  view: GuardView = systemGuardView,
  from: number = process.pid,
): OwnLookup {
  const up = ancestors(view, from);
  if (up === undefined) {
    return { ok: false, reason: "the process table cannot be read: no holder is found" };
  }
  let ids: string[];
  try {
    ids = readdirSync(place.dir);
  } catch {
    return { ok: false, reason: "no manager session is recorded on this machine" };
  }
  for (const id of ids) {
    const status = readStatus(join(place.dir, id));
    if (typeof status === "string" || status.holder === undefined) continue;
    const holder = status.holder;
    if (!up.includes(holder.pid)) continue;
    if (holder.identity === undefined) {
      return { ok: false, reason: `the holder of ${id} has no recorded identity` };
    }
    // an old record whose pid was reused is not the holder above this process
    if (!holderAlive({ pid: holder.pid, identity: holder.identity })) continue;
    return {
      ok: true,
      session: {
        id,
        chain: conversationChain(place, id),
        holder: { pid: holder.pid, identity: holder.identity },
      },
    };
  }
  return { ok: false, reason: "no holder of a manager session is above this process" };
}

/** Whether the holder is still the process the record names; closed when the process table cannot say. */
export function holderAlive(holder: OwnManagerSession["holder"]): boolean {
  const now = processIdentity(holder.pid);
  if (now === undefined) return false;
  return sameIdentity(holder.identity, now) !== false;
}

export const holderGone = (id: string): SessionError =>
  new SessionError(
    "NOT_RUNNING",
    `the holder of manager session ${id} is gone: this server serves nothing`,
  );
