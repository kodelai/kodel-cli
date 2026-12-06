/**
 * What the window and the node both read from the address of a repository: the folder name a clone takes, the
 * https address a token goes with, and the name of the secret the token is kept under (`docs/web.md`,
 * `POST /v1/projects/clone`). Plain functions, no I/O.
 */

/** The name of the folder a clone of `url` takes: the last part of the address, without `.git`; "" when none. */
export function repositoryName(url: string): string {
  const tail = url
    .trim()
    .replace(/[/\\]+$/, "")
    .split(/[/:]/)
    .pop();
  return (tail ?? "").replace(/\.git$/i, "");
}

/** `git@host:owner/repo(.git)`: the scp-like address git reads as ssh. */
const SCP_LIKE = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/)(.+)$/;
/** `ssh://[user@]host[:port]/owner/repo(.git)`. */
const SSH_URL = /^ssh:\/\/(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/(.+)$/i;

/**
 * The https address of an ssh address (`git@github.com:owner/repo.git`, `ssh://git@host/owner/repo`), as
 * `https://host/owner/repo.git`; undefined for an address that is not ssh. A token signs in only over https.
 */
export function sshAsHttps(url: string): string | undefined {
  const trimmed = url.trim();
  const found = SCP_LIKE.exec(trimmed) ?? SSH_URL.exec(trimmed);
  if (!found) return undefined;
  const host = (found[1] ?? "").toLowerCase();
  const path = (found[2] ?? "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (host === "" || path === "" || path.split("/").some((p) => p === "" || p === "..")) {
    return undefined;
  }
  return `https://${host}/${path}.git`;
}

/** The host of an address, in lower case: https, ssh or scp-like; undefined when there is none. */
export function repositoryHost(url: string): string | undefined {
  const trimmed = url.trim();
  const scp = SCP_LIKE.exec(trimmed);
  if (scp) return scp[1]?.toLowerCase();
  const found = /^[a-z]+:\/\/(?:[^@/]+@)?([A-Za-z0-9.-]+)/i.exec(trimmed);
  return found?.[1]?.toLowerCase();
}

/** The secret a token for `url` is kept under: what the host's own tools read. */
export function tokenSecretName(url: string): string {
  const host = repositoryHost(url);
  if (host === "github.com") return "GITHUB_TOKEN";
  if (host === "gitlab.com") return "GITLAB_TOKEN";
  return "GIT_TOKEN";
}

/** `folder/name`, with one separator, as a path of the node's machine is written (`/` or `\`). */
export function folderFor(folder: string, name: string): string {
  const base = folder.trim().replace(/[/\\]+$/, "");
  const sep =
    /^[A-Za-z]:\\/.test(base) || (base.includes("\\") && !base.includes("/")) ? "\\" : "/";
  return base === "" ? name : `${base}${sep}${name}`;
}

/** A folder as its parent and its last part: what `POST /v1/projects/clone` takes as `path` and `name`. */
export function splitFolder(folder: string): { parent: string; name: string } {
  const trimmed = folder.trim().replace(/[/\\]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (at < 0) return { parent: "", name: trimmed };
  // `/repo` and `C:\repo`: the parent is the root itself.
  const parent = trimmed.slice(0, at);
  return {
    parent: parent === "" || /^[A-Za-z]:$/.test(parent) ? trimmed.slice(0, at + 1) : parent,
    name: trimmed.slice(at + 1),
  };
}
