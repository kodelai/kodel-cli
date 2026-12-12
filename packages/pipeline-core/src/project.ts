/**
 * Who a project is, apart from where it is checked out: a global id (a uuid made once and never derived from a
 * path or a folder name), the host's epoch, and the repositories the project is made of, each by its URL. A node
 * keeps this per project (its settings under the state base, and its registry); the records of runs and sessions
 * name the project by the uuid, and the records that change state carry the epoch, so a project can later move to
 * another host as an archive and the old host's writes are refused (`STALE_EPOCH`). Pure: the uuid and the record
 * ids are made by the adapter.
 */
import { z } from "zod";
import { KodelError } from "./errors";

/** An RFC 9562 uuid as the adapters write it: lowercase, any version. */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

/** The epoch of a host that has never handed the project over: the first host of every project. */
export const FIRST_EPOCH = 1;

/** The short name of a repository in a project (`android`, `backend`): the name of its folder in a workspace. */
export const REPOSITORY_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A branch name as git allows it, kept short; no `..`, no leading `-`. */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/**
 * Whether a clone URL is one the format may keep: no user, password or token in it (`https://x:y@host/…`,
 * `https://token@host/…`). An SSH address (`git@host:owner/repo.git`) names a login, not a credential, and is kept.
 */
export function cloneUrlProblem(url: string): string | undefined {
  if (url.length > 2048) return "is longer than 2048 characters";
  if (/\s/.test(url)) return "has a space in it";
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(url);
  if (scheme === null) {
    return /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url)
      ? undefined
      : "is not a URL (scheme://host/path) or an SSH address (user@host:path)";
  }
  const authority = scheme[2] ?? "";
  const at = authority.lastIndexOf("@");
  if (at < 0) return undefined;
  const user = authority.slice(0, at);
  if ((scheme[1] ?? "").toLowerCase() === "ssh" && !user.includes(":")) return undefined;
  return "carries a user or a credential; keep the URL without it (credentials stay with the machine)";
}

const repositorySchema = z
  .object({
    name: z.string().regex(REPOSITORY_NAME, "must be lowercase letters, digits, ., _ and -"),
    /** Where the repository is cloned from; absent for a checkout with no `origin` yet. */
    clone_url: z
      .string()
      .min(1)
      .superRefine((url, ctx) => {
        const problem = cloneUrlProblem(url);
        if (problem !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      })
      .optional(),
    default_branch: z.string().regex(BRANCH, "is not a branch name"),
    primary: z.boolean(),
    /**
     * Not cloned when a workspace is made (TASK-WS): added to a workspace that needs it later. The checkout the project
     * was added from is never lazy.
     */
    lazy: z.boolean().optional(),
    /**
     * Who adds it to a workspace that lacks it: `ask` (the default) leaves it to a person (`kodel workspace add-repo`),
     * `agent` lets the run's agent add it (`workspace_add_repo`). Being in the catalog already lets an agent read it.
     */
    add: z.enum(["ask", "agent"]).optional(),
  })
  .strict();

export type Repository = z.infer<typeof repositorySchema>;

export const projectIdentitySchema = z
  .object({
    uuid: z.string().regex(UUID_PATTERN, "must be a lowercase uuid"),
    epoch: z.number().int().min(FIRST_EPOCH),
    repositories: z
      .array(repositorySchema)
      .min(1)
      .max(64)
      .superRefine((repos, ctx) => {
        const primaries = repos.filter((repo) => repo.primary).length;
        if (primaries !== 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `exactly one repository is primary (found ${primaries})`,
          });
        }
        const seen = new Set<string>();
        for (const [index, repo] of repos.entries()) {
          if (repo.primary && repo.lazy === true) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, "lazy"],
              message: "the repository the project was added from is always cloned",
            });
          }
          if (seen.has(repo.name)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, "name"],
              message: `"${repo.name}" is the name of another repository`,
            });
          }
          seen.add(repo.name);
        }
      }),
  })
  .strict();

/** A project as the node keeps it: its uuid, the host's epoch and its repositories (exactly one primary). */
export type ProjectIdentity = z.infer<typeof projectIdentitySchema>;

/** The primary repository: the one that holds `.kodel/`. */
export const primaryRepository = (identity: ProjectIdentity): Repository => {
  const primary = identity.repositories.find((repo) => repo.primary);
  if (primary === undefined) throw new Error("a project identity without a primary repository");
  return primary;
};

/**
 * The name a repository gets from its clone URL (the last part of the path, without `.git`) or, without one, from
 * the folder of the checkout: lowercase, every other character a `-`. `repo` when nothing is left.
 */
export function repositoryName(cloneUrl: string | undefined, folderName: string): string {
  const fromUrl = cloneUrl
    ?.replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .split(/[/:]/)
    .at(-1)
    ?.replace(/\.git$/, "");
  const name = (fromUrl || folderName)
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+/, "")
    .slice(0, 64)
    .replace(/[-.]+$/, "");
  return name === "" ? "repo" : name;
}

/**
 * The identity of a project with one repository, the checkout it was found in: the uuid and the facts of the
 * checkout come from the adapter. A clone URL that carries a credential is kept without it, never refused: the
 * checkout's `origin` is the person's, the stored copy is the format's.
 */
export function newProjectIdentity(input: {
  uuid: string;
  folderName: string;
  cloneUrl?: string;
  defaultBranch?: string;
}): ProjectIdentity {
  const cloneUrl = input.cloneUrl === undefined ? undefined : withoutCredentials(input.cloneUrl);
  const identity = {
    uuid: input.uuid,
    epoch: FIRST_EPOCH,
    repositories: [
      {
        name: repositoryName(cloneUrl, input.folderName),
        ...(cloneUrl === undefined ? {} : { clone_url: cloneUrl }),
        default_branch:
          input.defaultBranch !== undefined && BRANCH.test(input.defaultBranch)
            ? input.defaultBranch
            : "main",
        primary: true,
      },
    ],
  };
  return parseProjectIdentity(identity);
}

/** A clone URL with its user and credential taken out; `undefined` when what is left is not a URL the format keeps. */
export function withoutCredentials(url: string): string | undefined {
  const trimmed = url.trim();
  const stripped = trimmed.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*@)/i,
    (_all, scheme: string, user: string) =>
      scheme.toLowerCase() === "ssh://" && !user.includes(":") ? `${scheme}${user}` : scheme,
  );
  return cloneUrlProblem(stripped) === undefined && stripped !== "" ? stripped : undefined;
}

/** The identity from a parsed value; `CONFIG_INVALID` naming the key. */
export function parseProjectIdentity(raw: unknown, at = "project"): ProjectIdentity {
  const parsed = projectIdentitySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  const path = [at, ...(first?.path ?? [])].reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );
  if (first?.code === "unrecognized_keys") {
    throw new KodelError(
      "CONFIG_INVALID",
      `${first.keys.map((key) => `${path}.${key}`).join(", ")}: unknown key`,
    );
  }
  throw new KodelError("CONFIG_INVALID", `${path}: ${first?.message ?? "invalid"}`);
}

/**
 * What a host stamps on the records it writes for a project: whose they are, the epoch it holds, and the maker of
 * globally unique record ids (a uuid each; the core has no randomness of its own).
 */
export interface RecordStamp {
  project: string;
  epoch: number;
  newId: () => string;
}

/** The id of a stored record: a uuid, unique across projects and hosts, so an archive can be added to by id. */
export const RECORD_ID_PATTERN = UUID_PATTERN;

/**
 * Refuse a write by a host whose epoch is older than the one that last wrote the record: the project has moved on
 * to another host, and two hosts never write one project.
 */
export function assertEpoch(held: number, written: number | undefined, what: string): void {
  if (written !== undefined && held < written) {
    throw new KodelError(
      "STALE_EPOCH",
      `${what} was last written by a host of epoch ${written}; this host holds epoch ${held}, so the project has moved and this host only reads it`,
    );
  }
}

/** FNV-1a over a text, 64 bits, from a seed: enough spread for the id of a record a host made without a stamp. */
const fnv64 = (text: string, seed: bigint): bigint => {
  let hash = 0xcbf29ce484222325n ^ seed;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash;
};

/**
 * The id of a record a host wrote without a stamp of its own (a test host, the engine in memory): a uuid of
 * version 8 made from the run and the record's place in it, so the same record always gets the same id. A host
 * that serves a project always stamps, with ids from `RecordStamp.newId`.
 */
export function derivedRecordId(scope: string, seq: number): string {
  const text = `${scope}#${seq}`;
  const hex = (
    fnv64(text, 0n).toString(16).padStart(16, "0") +
    fnv64(text, 0x9e3779b97f4a7c15n).toString(16).padStart(16, "0")
  ).split("");
  hex[12] = "8";
  hex[16] = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  const all = hex.join("");
  return `${all.slice(0, 8)}-${all.slice(8, 12)}-${all.slice(12, 16)}-${all.slice(16, 20)}-${all.slice(20)}`;
}
