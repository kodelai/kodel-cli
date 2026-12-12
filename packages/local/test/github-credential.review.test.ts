/**
 * Review 2026-12-11: the node's GitHub sign-in on disk and its renewal: what a file that cannot be read gives, what
 * a refused or odd renewal leaves, a lock left by a dead process, and a disconnect made while a renewal is on its way.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  GITHUB_REFRESH_MARGIN_MS,
  type GitHubCredential,
  githubCredentialFile,
  githubToken,
  githubTokenDue,
  readGitHubCredential,
  removeGitHubCredential,
  writeGitHubCredential,
} from "../src/github-credential";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-ghrev-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;

const credential = (over: Partial<GitHubCredential> = {}): GitHubCredential => ({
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

/** A fake of GitHub's token endpoint: each call runs `answer` (which may do something first). */
function github(answer: (body: URLSearchParams) => unknown | Promise<unknown>) {
  const bodies: URLSearchParams[] = [];
  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    bodies.push(body);
    return new Response(JSON.stringify(await answer(body)), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fake, bodies };
}

const writeRaw = async (text: string) => {
  const file = githubCredentialFile(base);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, text);
};

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KodelError);
  return (e as KodelError).code;
};

describe("review the node's GitHub sign-in", () => {
  test("review_ghcred_a_file_that_cannot_be_read_is_refused_and_gives_no_token", async () => {
    for (const text of [
      "not json",
      "null",
      JSON.stringify({ ...credential(), v: 2 }),
      JSON.stringify({ ...credential(), v: 1, token: "" }),
      JSON.stringify({ ...credential(), v: 1, login: 7 }),
      JSON.stringify({ v: 1, token: "gho_x", login: "o", set_by: "local" }),
    ]) {
      await writeRaw(text);
      expect(await codeOf(readGitHubCredential(base))).toBe("UNSUPPORTED_FORMAT");
      // A sign-in that cannot be read is no sign-in: no call goes out with a guess.
      expect(await githubToken(base, { fetch: github(() => ({})).fetch })).toBeUndefined();
    }
  });

  test("review_ghcred_odd_optional_fields_are_dropped_not_trusted", async () => {
    await writeRaw(
      JSON.stringify({
        v: 1,
        token: "gho_x",
        login: "octo",
        set_by: "local",
        set_at: 1,
        scope: 5,
        client_id: "",
        expires_at: "soon",
        refresh_token: 42,
        refresh_expires_at: Number.POSITIVE_INFINITY,
      }),
    );
    const read = await readGitHubCredential(base);
    expect(read).toEqual({ token: "gho_x", login: "octo", scope: "", set_by: "local", set_at: 1 });
    // Without what renews it, the token is never due.
    expect(githubTokenDue(read as GitHubCredential, Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  test("review_ghcred_the_file_is_private_and_removed_on_disconnect", async () => {
    await writeGitHubCredential(base, credential());
    const file = githubCredentialFile(base);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(file, ".."))).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(file, "utf8")).v).toBe(1);
    expect(await removeGitHubCredential(base)).toBe(true);
    expect(await removeGitHubCredential(base)).toBe(false);
    expect(await readGitHubCredential(base)).toBeUndefined();
  });

  test("review_ghcred_a_disconnect_of_a_node_that_never_signed_in_says_none", async () => {
    // No `secrets/node` folder yet: the disconnect's lock has nowhere to go, and that is not a failure.
    const fresh = join(base, "fresh");
    expect(await removeGitHubCredential(fresh)).toBe(false);
    expect(await readGitHubCredential(fresh)).toBeUndefined();
  });

  test("review_ghcred_due_only_inside_the_margin_and_before_the_refresh_token_ends", () => {
    const c = credential({ expires_at: NOW + GITHUB_REFRESH_MARGIN_MS });
    expect(githubTokenDue(c, NOW - 1)).toBe(false);
    expect(githubTokenDue(c, NOW)).toBe(true);
    expect(githubTokenDue({ ...c, refresh_expires_at: NOW }, NOW)).toBe(false);
    expect(githubTokenDue({ ...c, client_id: undefined }, NOW)).toBe(false);
  });

  test("review_ghcred_a_renewal_asks_with_the_refresh_token_and_no_client_secret", async () => {
    await writeGitHubCredential(base, credential());
    const gh = github(() => ({ access_token: "gho_new", expires_in: 28_800 }));
    expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_new");
    const [body] = gh.bodies;
    expect(body?.get("grant_type")).toBe("refresh_token");
    expect(body?.get("refresh_token")).toBe("ghr_old");
    expect(body?.get("client_id")).toBe("Ov23liExample0000");
    expect(body?.has("client_secret")).toBe(false);
    // GitHub gave no new refresh token: the spent one is not kept, nor its expiry.
    const kept = await readGitHubCredential(base);
    expect(kept).toMatchObject({ token: "gho_new", expires_at: NOW + 28_800_000, login: "octo" });
    expect(kept?.refresh_token).toBeUndefined();
    expect(kept?.refresh_expires_at).toBeUndefined();
    // The lock is gone after the renewal.
    await expect(stat(`${githubCredentialFile(base)}.lock`)).rejects.toThrow();
  });

  test("review_ghcred_a_refused_or_odd_renewal_keeps_the_sign_in_as_it_was", async () => {
    const answers: unknown[] = [
      { error: "bad_refresh_token" },
      { access_token: "gho with space" },
      { access_token: "gho_\nnew" },
      { access_token: 12 },
      null,
    ];
    for (const answer of answers) {
      await writeGitHubCredential(base, credential());
      const before = await readFile(githubCredentialFile(base), "utf8");
      const gh = github(() => answer);
      expect(await githubToken(base, { fetch: gh.fetch, now: () => NOW })).toBe("gho_old");
      expect(await readFile(githubCredentialFile(base), "utf8")).toBe(before);
    }
    const unreachable = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await githubToken(base, { fetch: unreachable, now: () => NOW })).toBe("gho_old");
  });

  test("review_ghcred_a_lock_left_by_a_dead_process_does_not_stop_the_renewal", async () => {
    await writeGitHubCredential(base, credential());
    const lock = `${githubCredentialFile(base)}.lock`;
    await mkdir(lock);
    const old = new Date(Date.now() - 5 * 60_000);
    await utimes(lock, old, old);
    const gh = github(() => ({ access_token: "gho_after_stale" }));
    let slept = 0;
    const token = await githubToken(base, {
      fetch: gh.fetch,
      now: () => NOW,
      sleep: async () => {
        slept += 1;
      },
    });
    expect(token).toBe("gho_after_stale");
    expect(slept).toBe(0);
    await expect(stat(lock)).rejects.toThrow();
  });

  test("review_ghcred_a_renewal_that_another_process_made_meanwhile_is_not_made_again", async () => {
    await writeGitHubCredential(base, credential());
    const lock = `${githubCredentialFile(base)}.lock`;
    await mkdir(lock);
    const gh = github(() => ({ access_token: "gho_second" }));
    // While this process waits for the lock, the other one renews and lets it go.
    const token = await githubToken(base, {
      fetch: gh.fetch,
      now: () => NOW,
      sleep: async () => {
        await writeGitHubCredential(
          base,
          credential({ token: "gho_by_other", expires_at: NOW + 8 * 3600_000 }),
        );
        await rm(lock, { recursive: true, force: true });
      },
    });
    expect(token).toBe("gho_by_other");
    expect(gh.bodies).toHaveLength(0);
  });

  test("review_ghcred_a_disconnect_during_a_renewal_stays_a_disconnect", async () => {
    await writeGitHubCredential(base, credential());
    const gh = github(async () => {
      // The person disconnects GitHub while GitHub answers the renewal.
      await removeGitHubCredential(base);
      return { access_token: "gho_resurrected", expires_in: 28_800 };
    });
    await githubToken(base, { fetch: gh.fetch, now: () => NOW });
    expect(await readGitHubCredential(base)).toBeUndefined();
  });
});
