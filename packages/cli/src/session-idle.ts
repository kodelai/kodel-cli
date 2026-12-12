/**
 * How long a conversation the person holds (a manager of the node, a session started by hand) keeps its process after
 * its last turn: then its holder ends it (`sdk.idle_stop_ms`), and the next message continues the conversation in a
 * new session (`resume`). `KODEL_SESSION_IDLE_STOP_S` in the node's environment changes it (at least 60 s).
 */
import { IDLE_STOP_LIMITS } from "@kodel-ai/pipeline-core";

const DEFAULT_IDLE_STOP_MS = 15 * 60_000;

export function sessionIdleStopMs(environment: Record<string, string | undefined>): number {
  const raw = environment.KODEL_SESSION_IDLE_STOP_S;
  const seconds = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(seconds)) return DEFAULT_IDLE_STOP_MS;
  return Math.min(Math.max(seconds * 1000, IDLE_STOP_LIMITS.min), IDLE_STOP_LIMITS.max);
}
