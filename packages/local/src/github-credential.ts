/**
 * The node's own sign-in to GitHub (`docs/daemon.md`, "Connect GitHub"): `<base>/secrets/node/github.json`, mode
 * 0600, beside the projects' secrets and outside every repository and the history base. Written when a person
 * connects GitHub from the window, removed when they disconnect it. The token is never shown: `view` gives the
 * account and when, `token` is for the node's own calls (a clone, the list of repositories, a project's secret).
 *
 * GitHub may give a token that expires (8 hours) with a refresh token (6 months without use): `githubToken` then
 * trades the refresh token for a new pair before the token runs out, so the sign-in lasts as long as it is used.
 */
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";

export const GITHUB_CREDENTIAL_VERSION = 1;

export interface GitHubCredential {
  token: string;
  /** The account GitHub said the token is of. */
  login: string;
  /** The scopes GitHub granted, as it said them. */
  scope: string;
  /** Who connected it: `local` or `device <id>`. */
  set_by: string;
  set_at: number;
  /** The OAuth app the token is of: a refresh goes to the same one. */
  client_id?: string;
  /** When the token stops working, if GitHub said it expires; with the refresh token that renews it. */
  expires_at?: number;
  refresh_token?: string;
  refresh_expires_at?: number;
}

/** What may be shown of the sign-in: everything but the token and the refresh token. */
export type GitHubCredentialView = Omit<GitHubCredential, "token" | "refresh_token">;

export const githubCredentialFile = (base: string): string =>
  join(base, "secrets", "node", "github.json");

export async function readGitHubCredential(base: string): Promise<GitHubCredential | undefined> {
  let text: string;
  try {
    text = await readFile(githubCredentialFile(base), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "the node's GitHub sign-in is not JSON");
  }
  const r = raw as Partial<GitHubCredential & { v: number }> | null;
  if (
    r?.v !== GITHUB_CREDENTIAL_VERSION ||
    typeof r.token !== "string" ||
    r.token === "" ||
    typeof r.login !== "string" ||
    typeof r.set_by !== "string" ||
    typeof r.set_at !== "number"
  ) {
    throw new KodelError("UNSUPPORTED_FORMAT", "the node's GitHub sign-in cannot be read");
  }
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const clientId = str(r.client_id);
  const expiresAt = time(r.expires_at);
  const refreshToken = str(r.refresh_token);
  const refreshExpiresAt = time(r.refresh_expires_at);
  return {
    token: r.token,
    login: r.login,
    scope: typeof r.scope === "string" ? r.scope : "",
    set_by: r.set_by,
    set_at: r.set_at,
    ...(clientId === undefined ? {} : { client_id: clientId }),
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
    ...(refreshExpiresAt === undefined ? {} : { refresh_expires_at: refreshExpiresAt }),
  };
}

export async function writeGitHubCredential(
  base: string,
  credential: GitHubCredential,
): Promise<void> {
  const file = githubCredentialFile(base);
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify({ v: GITHUB_CREDENTIAL_VERSION, ...credential })}\n`, {
    mode: 0o600,
  });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

/** Whether there was one. */
export async function removeGitHubCredential(base: string): Promise<boolean> {
  const had = (await readGitHubCredential(base).catch(() => undefined)) !== undefined;
  await rm(githubCredentialFile(base), { force: true });
  return had;
}

/** A token is renewed this long before GitHub says it expires: a call made with it has time to end. */
export const GITHUB_REFRESH_MARGIN_MS = 10 * 60_000;
const LOCK_WAIT_MS = 20_000;
/** A lock older than this was left by a process that died while it renewed. */
const LOCK_STALE_MS = 60_000;
const REFRESH_TIMEOUT_MS = 15_000;

export interface GitHubTokenOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** GitHub's web address; a test points it at a fake. */
  web?: string;
}

/** Whether the token is to be renewed now: it expires soon and there is what renews it. */
export function githubTokenDue(c: GitHubCredential, now: number): boolean {
  return (
    c.expires_at !== undefined &&
    c.refresh_token !== undefined &&
    c.client_id !== undefined &&
    now >= c.expires_at - GITHUB_REFRESH_MARGIN_MS &&
    (c.refresh_expires_at === undefined || now < c.refresh_expires_at)
  );
}

type Renewed = () => void | Promise<void>;
const renewedListeners = new Set<Renewed>();

/** Called after this process renewed the token (the node redacts the new one); gives the call that stops it. */
export function onGitHubTokenRenewed(listener: Renewed): () => void {
  renewedListeners.add(listener);
  return () => renewedListeners.delete(listener);
}

// One renewal at a time in a process: a refresh token works once, so a second one at the same time would fail.
const renewing = new Map<string, Promise<string | undefined>>();

/**
 * The node's GitHub token for a call, renewed first when it is about to expire. Undefined when the node is not signed
 * in. When GitHub refuses the renewal (the refresh token expired or was revoked) or cannot be reached, the token kept
 * is given as it is: the call then says that GitHub refused it, and the person connects GitHub again.
 */
export async function githubToken(
  base: string,
  o: GitHubTokenOptions = {},
): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const kept = await readGitHubCredential(base).catch(() => undefined);
  if (kept === undefined) return undefined;
  if (!githubTokenDue(kept, now())) return kept.token;
  const file = githubCredentialFile(base);
  let running = renewing.get(file);
  if (running === undefined) {
    running = renewLocked(base, o).finally(() => renewing.delete(file));
    renewing.set(file, running);
  }
  return running;
}

async function renewLocked(base: string, o: GitHubTokenOptions): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Other processes of the node (a command, a plugin's check) renew under the same lock, beside the file.
  const lock = `${githubCredentialFile(base)}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const since = await stat(lock).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (since > LOCK_STALE_MS) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        return (await readGitHubCredential(base).catch(() => undefined))?.token;
      }
      await sleep(200);
    }
  }
  try {
    // Another process may have renewed it while this one waited.
    const kept = await readGitHubCredential(base).catch(() => undefined);
    if (kept === undefined) return undefined;
    if (!githubTokenDue(kept, now())) return kept.token;
    const renewed = await askRenewal(kept, o, now);
    if (renewed === undefined) return kept.token;
    await writeGitHubCredential(base, renewed);
    for (const listener of renewedListeners) {
      await Promise.resolve()
        .then(listener)
        .catch(() => undefined);
    }
    return renewed.token;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

const WORD = /^[\x21-\x7e]{1,1024}$/;
const seconds = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v * 1000 : undefined;

/** GitHub's new pair for the refresh token, or undefined when it gave none (refused, out of reach, a bad answer). */
async function askRenewal(
  kept: GitHubCredential,
  o: GitHubTokenOptions,
  now: () => number,
): Promise<GitHubCredential | undefined> {
  const get = o.fetch ?? fetch;
  let answer: unknown;
  try {
    const response = await get(`${o.web ?? "https://github.com"}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": "kodel",
      },
      // A token of the device flow is renewed with no client secret.
      body: new URLSearchParams({
        client_id: kept.client_id ?? "",
        grant_type: "refresh_token",
        refresh_token: kept.refresh_token ?? "",
      }).toString(),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    answer = await response.json();
  } catch {
    return undefined;
  }
  const a = (answer ?? {}) as Record<string, unknown>;
  if (typeof a.access_token !== "string" || !WORD.test(a.access_token)) return undefined;
  const at = now();
  const expiresIn = seconds(a.expires_in);
  const refreshIn = seconds(a.refresh_token_expires_in);
  const refresh =
    typeof a.refresh_token === "string" && WORD.test(a.refresh_token) ? a.refresh_token : undefined;
  const { expires_at: _e, refresh_token: _r, refresh_expires_at: _x, ...rest } = kept;
  return {
    ...rest,
    token: a.access_token,
    ...(typeof a.scope === "string" ? { scope: a.scope } : {}),
    ...(expiresIn === undefined ? {} : { expires_at: at + expiresIn }),
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    ...(refresh === undefined || refreshIn === undefined
      ? {}
      : { refresh_expires_at: at + refreshIn }),
  };
}
