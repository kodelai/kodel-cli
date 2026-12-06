/**
 * The node's own sign-in to GitHub (`docs/daemon.md`, "Connect GitHub"): `<base>/secrets/node/github.json`, mode
 * 0600, beside the projects' secrets and outside every repository and the history base. Written when a person
 * connects GitHub from the window, removed when they disconnect it. The token is never shown: `view` gives the
 * account and when, `token` is for the node's own calls (a clone, the list of repositories, a project's secret).
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
}

/** What may be shown of the sign-in: everything but the token. */
export type GitHubCredentialView = Omit<GitHubCredential, "token">;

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
  return {
    token: r.token,
    login: r.login,
    scope: typeof r.scope === "string" ? r.scope : "",
    set_by: r.set_by,
    set_at: r.set_at,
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
