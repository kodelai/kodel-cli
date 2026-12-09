import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GITHUB_REFRESH_MARGIN_MS,
  githubToken,
  onGitHubTokenRenewed,
  readGitHubCredential,
  writeGitHubCredential,
} from "../src/github-credential";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-ghtok-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;

function renewals(answer: () => unknown) {
  const bodies: string[] = [];
  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify(answer()), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fake, bodies };
}

const signedIn = (over: Record<string, unknown> = {}) =>
  writeGitHubCredential(base, {
    token: "gho_old",
    login: "octo",
    scope: "repo",
    set_by: "local",
    set_at: NOW - 8 * 3600_000,
    client_id: "Ov23liExample0000",
    expires_at: NOW + GITHUB_REFRESH_MARGIN_MS - 1,
    refresh_token: "ghr_old",
    refresh_expires_at: NOW + 1000 * 3600_000,
    ...over,
  });

describe("the node's GitHub token is renewed", () => {
  test("ghtok_calls_at_the_same_time_renew_once_and_the_node_hears_of_it", async () => {
    await signedIn();
    let n = 0;
    const gh = renewals(() => ({
      access_token: `gho_new${++n}`,
      expires_in: 28_800,
      refresh_token: `ghr_new${n}`,
      refresh_token_expires_in: 15_897_600,
    }));
    let heard = 0;
    const stop = onGitHubTokenRenewed(() => {
      heard += 1;
    });
    try {
      const tokens = await Promise.all(
        [1, 2, 3].map(() => githubToken(base, { fetch: gh.fetch, now: () => NOW })),
      );
      expect(tokens).toEqual(["gho_new1", "gho_new1", "gho_new1"]);
      expect(gh.bodies).toHaveLength(1);
      expect(heard).toBe(1);
      expect(await readGitHubCredential(base)).toMatchObject({
        token: "gho_new1",
        refresh_token: "ghr_new1",
        expires_at: NOW + 28_800_000,
      });
    } finally {
      stop();
    }
  });

  test("ghtok_a_token_that_does_not_expire_or_cannot_be_renewed_is_used_as_kept", async () => {
    const gh = renewals(() => ({ access_token: "gho_never" }));
    await signedIn({ expires_at: undefined, refresh_token: undefined });
    expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_old");
    // The refresh token itself ran out: only a new sign-in helps.
    await signedIn({ refresh_expires_at: NOW - 1 });
    expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_old");
    expect(gh.bodies).toHaveLength(0);
    expect(await githubToken(join(base, "nowhere"), { fetch: gh.fetch })).toBeUndefined();
  });
});
