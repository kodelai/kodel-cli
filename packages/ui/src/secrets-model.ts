/**
 * What the Secrets screen of a project works out without drawing (TASK-PSBC): how soon a secret runs out, who uses
 * it in words, and the date typed for its expiry.
 */
import type { ProjectSecretView } from "@kodel-ai/node-client";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A secret that runs out within this many days is warned about. */
export const EXPIRY_WARN_DAYS = 7;

export type ExpiryState = "none" | "ok" | "soon" | "expired";

/** Whether a secret has run out, will soon, or has no known end. */
export function expiryOf(secret: Pick<ProjectSecretView, "expires_at">, now: number): ExpiryState {
  if (secret.expires_at === undefined) return "none";
  if (secret.expires_at <= now) return "expired";
  return secret.expires_at - now <= EXPIRY_WARN_DAYS * DAY_MS ? "soon" : "ok";
}

/** The line about its expiry: "expired on 2026-12-01", "runs out in 3 days (2026-12-09)". */
export function expiryText(secret: Pick<ProjectSecretView, "expires_at">, now: number): string {
  if (secret.expires_at === undefined) return "";
  const day = new Date(secret.expires_at).toISOString().slice(0, 10);
  const state = expiryOf(secret, now);
  if (state === "expired") return `expired on ${day}`;
  if (state === "soon") {
    const days = Math.max(1, Math.ceil((secret.expires_at - now) / DAY_MS));
    return `runs out in ${days} day${days === 1 ? "" : "s"} (${day})`;
  }
  return `until ${day}`;
}

/** Who uses it, in words: "plugin github-issues, the agents". */
export function usedByText(usedBy: readonly string[]): string {
  const words = usedBy.map((u) =>
    u === "agents" ? "the agents" : u.startsWith("plugin:") ? `plugin ${u.slice(7)}` : u,
  );
  return words.length === 0 ? "nothing yet" : words.join(", ");
}

/** A date typed as YYYY-MM-DD, as the end of that day in UTC; undefined for anything else. */
export function expiryFromInput(text: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = Date.UTC(y, mo - 1, d, 23, 59, 59);
  // A day that does not exist (February 31) rolls over in `Date`: it is refused, not moved to March.
  const back = new Date(at);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d
    ? at
    : undefined;
}

/** The secrets that need the person's eye: expired or soon, and the ones a plugin needs that are not set. */
export function secretsToWarn(secrets: readonly ProjectSecretView[], now: number): string[] {
  return secrets
    .filter((s) => !s.set || expiryOf(s, now) === "expired" || expiryOf(s, now) === "soon")
    .map((s) => s.name);
}
