/**
 * The node's sign-in to GitHub (`docs/daemon.md`, "Connect GitHub"): the OAuth device flow of a GitHub OAuth app
 * whose client id the node is given (`KODEL_GITHUB_CLIENT_ID`, else `github.client_id` in its registry, else Kodel's own app), the token
 * kept as a node credential (`@kodel-ai/local`, `github-credential.ts`), and the list of the account's repositories
 * for the window's clone form. The node polls GitHub itself; a client only asks how the sign-in stands. The token
 * never leaves the node: no answer holds it, and every message here is kodel's own words, never GitHub's text.
 */
import {
  type GitHubCredential,
  githubToken,
  readGitHubCredential,
  removeGitHubCredential,
  writeGitHubCredential,
} from "@kodel-ai/local";
import type { GitHubFlowView, GitHubRepo, GitHubView } from "@kodel-ai/node-client";
import { GITHUB_CLIENT_ID } from "@kodel-ai/pipeline-core/node";
import { z } from "zod";
import type { AdminFailure, AdminResult } from "../web/admin";

export const GITHUB_WEB = "https://github.com";
export const GITHUB_API = "https://api.github.com";
/** What the node asks for: the repositories the account can read and push to, private ones included. */
export const GITHUB_SCOPE = "repo";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CALL_TIMEOUT_MS = 15_000;
/** At most this many pages of 100 repositories. */
const MAX_PAGES = 10;
/** What GitHub adds to the interval on `slow_down` when it does not say the new one. */
const SLOW_DOWN_S = 5;

export interface GitHubOptions {
  /** The state base of the node: where the credential is kept. */
  base: string;
  /** The client id of the OAuth app; undefined while none is set. */
  clientId: () => Promise<string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called when the token changed (connected, disconnected): the node redacts the new one at once. */
  changed?: () => Promise<void>;
  /** GitHub's addresses; a test points them at a fake. */
  web?: string;
  api?: string;
}

export interface GitHubAccount {
  view(): Promise<GitHubView>;
  /** Start a device sign-in, or give the one under way. `by`: who asked, `local` or `device <id>`. */
  connect(by: string): Promise<AdminResult<{ flow: GitHubFlowView }>>;
  disconnect(): Promise<AdminResult<{ github: GitHubView }>>;
  repos(): Promise<AdminResult<{ repos: GitHubRepo[] }>>;
  /** The token, for the node's own calls only (a clone, a project's secret). */
  token(): Promise<string | undefined>;
  /** Resolves when the sign-in under way has ended; for tests. */
  settled(): Promise<void>;
}

/**
 * The client id of Kodel's own GitHub OAuth app (kodelai), with the device flow on. It is not a secret: the device flow
 * needs no client secret, so every node may sign in with it, each with its person's own account.
 */
export const KODEL_GITHUB_APP_CLIENT_ID = "Ov23liEXrPgNv90S0mcc";

/**
 * The client id the node uses: the environment's first, then the registry's, then Kodel's own app. An environment
 * value that is not a client id gives none, so a typo is said rather than passed over.
 */
export function githubClientId(
  environment: Record<string, string | undefined>,
  registry: { github?: { client_id: string } } | undefined,
): string | undefined {
  const fromEnv = environment.KODEL_GITHUB_CLIENT_ID?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return GITHUB_CLIENT_ID.test(fromEnv) ? fromEnv : undefined;
  }
  return registry?.github?.client_id ?? KODEL_GITHUB_APP_CLIENT_ID;
}

const fail = (status: number, code: string, message: string): AdminFailure => ({
  ok: false,
  status,
  code,
  message,
});

const UNAVAILABLE = fail(
  409,
  "github_unavailable",
  "the node has no GitHub app to sign in with: KODEL_GITHUB_CLIENT_ID on the node is not a client id",
);
const NOT_CONNECTED = fail(
  409,
  "github_not_connected",
  "the node is not signed in to GitHub: connect GitHub in the node's settings",
);
const UNREACHABLE = fail(502, "github_unreachable", "the node could not reach GitHub");

// One word of printable text: what GitHub's tokens are.
const TOKEN = z.string().regex(/^[\x21-\x7e]{1,1024}$/);

const deviceCodeAnswer = z.object({
  device_code: z.string().min(1).max(1024),
  user_code: z.string().regex(/^[A-Z0-9-]{4,32}$/),
  verification_uri: z.string().url().max(512),
  expires_in: z
    .number()
    .int()
    .positive()
    .max(24 * 3600),
  interval: z.number().int().min(0).max(600).optional(),
});

const tokenAnswer = z.union([
  z.object({
    access_token: TOKEN,
    scope: z.string().max(1024).optional(),
    // Present when the app's tokens expire (8 hours), with the refresh token that renews them.
    expires_in: z.number().int().positive().optional(),
    refresh_token: TOKEN.optional(),
    refresh_token_expires_in: z.number().int().positive().optional(),
  }),
  z.object({ error: z.string().max(100), interval: z.number().int().min(1).max(600).optional() }),
]);

const userAnswer = z.object({ login: z.string().regex(/^[A-Za-z0-9-]{1,39}$/) });

const repoAnswer = z.object({
  full_name: z.string().max(200),
  name: z.string().max(100),
  owner: z.object({ login: z.string().max(100) }),
  private: z.boolean(),
  description: z.string().nullable().optional(),
  clone_url: z.string().max(512),
  updated_at: z.string().max(40).nullable().optional(),
});

/** Why GitHub refused to start a device sign-in, in kodel's words. */
function startRefusal(error: string | undefined): AdminFailure {
  if (error === "device_flow_disabled") {
    return fail(
      422,
      "github_device_flow_disabled",
      "the GitHub app does not allow device sign-in: turn on Enable Device Flow in its settings on GitHub",
    );
  }
  if (error === "incorrect_client_credentials" || error === "Not Found") {
    return fail(422, "github_bad_client_id", "GitHub does not know the node's client id");
  }
  return fail(502, "github_failed", "GitHub did not start a sign-in");
}

/** The next page of a `Link` header, only when it is GitHub's API itself: the token goes nowhere else. */
function nextPage(link: string | null, api: string): string | undefined {
  if (link === null) return undefined;
  for (const part of link.split(",")) {
    const found = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (found?.[1]?.startsWith(`${api}/`)) return found[1];
  }
  return undefined;
}

interface Flow {
  view: GitHubFlowView;
  done: Promise<void>;
}

export function createGitHubAccount(options: GitHubOptions): GitHubAccount {
  const get = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const web = options.web ?? GITHUB_WEB;
  const api = options.api ?? GITHUB_API;
  let flow: Flow | undefined;
  // A disconnect, or a new sign-in, ends the polling of the one before.
  let generation = 0;

  const call = (url: string, init: RequestInit) =>
    get(url, {
      ...init,
      headers: { "user-agent": "kodel", ...(init.headers as Record<string, string>) },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });

  const form = (url: string, fields: Record<string, string>) =>
    call(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });

  const apiGet = (url: string, token: string) =>
    call(url, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });

  const readJson = async (response: Response): Promise<unknown> => {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  };

  const credential = (): Promise<GitHubCredential | undefined> =>
    readGitHubCredential(options.base).catch(() => undefined);

  /** The token for a call, renewed first when it is about to expire. */
  const fresh = () => githubToken(options.base, { fetch: get, now, sleep, web });

  const view = async (): Promise<GitHubView> => {
    const [clientId, kept] = await Promise.all([options.clientId(), credential()]);
    return {
      available: clientId !== undefined,
      connected: kept !== undefined,
      ...(kept === undefined ? {} : { login: kept.login, connected_at: kept.set_at }),
      ...(flow === undefined ? {} : { flow: { ...flow.view } }),
    };
  };

  /** Poll until GitHub says yes or no, or the code expires; `flow.view` says how it went. */
  async function poll(
    mine: number,
    clientId: string,
    deviceCode: string,
    first: number,
    by: string,
    state: GitHubFlowView,
  ): Promise<void> {
    let interval = first;
    const end = (to: GitHubFlowView["state"], message?: string) => {
      if (mine !== generation) return;
      state.state = to;
      if (message !== undefined) state.message = message;
    };
    for (;;) {
      await sleep(interval * 1000);
      if (mine !== generation) return;
      if (now() >= state.expires_at) return end("expired", "the code expired: start again");
      let answer: unknown;
      try {
        const response = await form(`${web}/login/oauth/access_token`, {
          client_id: clientId,
          device_code: deviceCode,
          grant_type: DEVICE_GRANT,
        });
        answer = await readJson(response);
      } catch {
        continue; // GitHub out of reach for a moment: try again until the code expires
      }
      if (mine !== generation) return;
      const parsed = tokenAnswer.safeParse(answer);
      if (!parsed.success) continue;
      if ("error" in parsed.data) {
        const { error } = parsed.data;
        if (error === "authorization_pending") continue;
        if (error === "slow_down") {
          interval = parsed.data.interval ?? interval + SLOW_DOWN_S;
          continue;
        }
        if (error === "expired_token") return end("expired", "the code expired: start again");
        if (error === "access_denied") return end("denied", "the sign-in was cancelled on GitHub");
        if (error === "device_flow_disabled") {
          return end("failed", startRefusal(error).message);
        }
        return end("failed", "GitHub refused the sign-in");
      }
      const token = parsed.data.access_token;
      let login: string;
      try {
        const user = userAnswer.safeParse(await readJson(await apiGet(`${api}/user`, token)));
        if (!user.success) return end("failed", "GitHub did not say which account signed in");
        login = user.data.login;
      } catch {
        return end("failed", "the node could not reach GitHub");
      }
      if (mine !== generation) return;
      const at = now();
      const { expires_in, refresh_token, refresh_token_expires_in } = parsed.data;
      await writeGitHubCredential(options.base, {
        token,
        login,
        scope: parsed.data.scope ?? "",
        set_by: by,
        set_at: at,
        client_id: clientId,
        ...(expires_in === undefined ? {} : { expires_at: at + expires_in * 1000 }),
        ...(refresh_token === undefined ? {} : { refresh_token }),
        ...(refresh_token === undefined || refresh_token_expires_in === undefined
          ? {}
          : { refresh_expires_at: at + refresh_token_expires_in * 1000 }),
      });
      await options.changed?.().catch(() => undefined);
      if (mine === generation) flow = undefined;
      return;
    }
  }

  return {
    view,

    async connect(by) {
      const clientId = await options.clientId();
      if (clientId === undefined) return UNAVAILABLE;
      if (flow !== undefined && flow.view.state === "waiting" && now() < flow.view.expires_at) {
        return { ok: true, flow: { ...flow.view } };
      }
      let response: Response;
      try {
        response = await form(`${web}/login/device/code`, {
          client_id: clientId,
          scope: GITHUB_SCOPE,
        });
      } catch {
        return UNREACHABLE;
      }
      const raw = await readJson(response);
      const started = deviceCodeAnswer.safeParse(raw);
      if (!response.ok || !started.success) {
        const error = (raw as { error?: unknown } | undefined)?.error;
        return startRefusal(
          typeof error === "string" ? error : response.status === 404 ? "Not Found" : undefined,
        );
      }
      const { device_code, user_code, verification_uri, expires_in } = started.data;
      generation += 1;
      const state: GitHubFlowView = {
        state: "waiting",
        user_code,
        verification_uri,
        expires_at: now() + expires_in * 1000,
      };
      const mine = generation;
      const done = poll(mine, clientId, device_code, started.data.interval ?? 5, by, state).catch(
        () => {
          if (mine === generation) {
            state.state = "failed";
            state.message = "the node could not keep the sign-in";
          }
        },
      );
      flow = { view: state, done };
      return { ok: true, flow: { ...state } };
    },

    async disconnect() {
      generation += 1;
      flow = undefined;
      await removeGitHubCredential(options.base);
      await options.changed?.().catch(() => undefined);
      return { ok: true, github: await view() };
    },

    async repos() {
      const token = await fresh();
      if (token === undefined) return NOT_CONNECTED;
      const repos: GitHubRepo[] = [];
      let url: string | undefined =
        `${api}/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member`;
      for (let page = 0; url !== undefined && page < MAX_PAGES; page++) {
        let response: Response;
        try {
          response = await apiGet(url, token);
        } catch {
          return UNREACHABLE;
        }
        if (response.status === 401) {
          return fail(
            401,
            "github_unauthorized",
            "GitHub no longer accepts the node's sign-in: disconnect GitHub and connect it again",
          );
        }
        if (!response.ok) return fail(502, "github_failed", "GitHub did not list the repositories");
        const body = await readJson(response);
        if (!Array.isArray(body)) {
          return fail(502, "github_failed", "GitHub did not list the repositories");
        }
        for (const item of body) {
          const r = repoAnswer.safeParse(item);
          // Only an https address on GitHub itself: a clone with the node's token goes nowhere else.
          if (!r.success || !r.data.clone_url.startsWith(`${web}/`)) continue;
          repos.push({
            full_name: r.data.full_name,
            name: r.data.name,
            owner: r.data.owner.login,
            private: r.data.private,
            ...(r.data.description ? { description: r.data.description.slice(0, 300) } : {}),
            clone_url: r.data.clone_url,
            ...(r.data.updated_at ? { updated_at: r.data.updated_at } : {}),
          });
        }
        url = nextPage(response.headers.get("link"), api);
      }
      return { ok: true, repos };
    },

    token: fresh,

    settled: () => flow?.done ?? Promise.resolve(),
  };
}
