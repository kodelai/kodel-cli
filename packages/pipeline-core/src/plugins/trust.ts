/**
 * The trust record of a plugin (TASK-PC62, docs/plans/plugin_design.md, "Trust"): a person's yes to
 * the exact code, manifest and config of a plugin, for one project. The host hashes; this module only
 * says what is hashed (the canonical texts), the shape of the record and the summary a person reads
 * before saying yes.
 */
import { z } from "zod";
import { stableJson } from "../canonical";
import { KodelError } from "../errors";
import type { PluginManifest } from "./manifest";
import { manifestSurfaces } from "./manifest";
import { POLICY_KEYS } from "./policies";

export const TRUST_RECORD_VERSION = 1;

/** Where a plugin's code comes from, as the person named it. */
export type PluginFrom =
  | { kind: "folder"; path: string }
  /** A plugin that ships inside kodel (`builtin:github`): trusted with kodel, never with a record. */
  | { kind: "builtin"; name: string }
  | { kind: "git"; url: string; commit: string; subdir?: string }
  /**
   * A version of a plugin developed on the node (`plugin:<id>@v<N>`, TASK-YX58, `docs/plugins.md`, "Developing a
   * plugin on the node"): trusted on the whole node by the person's acceptance of that version, never per project.
   */
  | { kind: "version"; id: string; version: number };

/** `plugin:<id>@v<N>`: a version of a plugin developed on the node. */
export const PLUGIN_VERSION_REF = /^plugin:([a-z][a-z0-9-]{1,30})@v([1-9][0-9]{0,5})$/;

/** The plugins that ship inside kodel, by the name `builtin:<name>` gives. */
export const BUILTIN_PLUGINS = ["github"] as const;

/**
 * Parse the `from` of a source entry: `builtin:<name>`, `plugin:<id>@v<N>`, `git:<url>[//<subdir>]#<commit>`, or a folder path (absolute,
 * or `~/…`, which the host expands). A git ref that is not a commit is refused here: the window and
 * `kodel plugin add` resolve a branch or a tag to a commit before they write the entry.
 */
export function parseFrom(value: string): PluginFrom {
  if (value.startsWith("plugin:")) {
    const m = PLUGIN_VERSION_REF.exec(value);
    if (m === null) {
      throw new KodelError(
        "CONFIG_INVALID",
        `a version of a plugin developed on the node is plugin:<id>@v<N>: ${value}`,
      );
    }
    return { kind: "version", id: m[1] as string, version: Number(m[2]) };
  }
  if (value.startsWith("npm:")) {
    throw new KodelError(
      "CONFIG_INVALID",
      `npm sources are not supported by this kodel yet: ${value}`,
    );
  }
  if (value.startsWith("builtin:")) {
    const name = value.slice("builtin:".length);
    if (!(BUILTIN_PLUGINS as readonly string[]).includes(name)) {
      throw new KodelError(
        "CONFIG_INVALID",
        `kodel bundles no plugin "${name}" (${BUILTIN_PLUGINS.map((n) => `builtin:${n}`).join(", ")})`,
      );
    }
    return { kind: "builtin", name };
  }
  if (value.startsWith("git:")) {
    const bad = () =>
      new KodelError(
        "CONFIG_INVALID",
        `a git source is git:<url>[//<folder>]#<commit> with the full commit hash: ${value}`,
      );
    const hashAt = value.lastIndexOf("#");
    const commit = hashAt < 0 ? "" : value.slice(hashAt + 1);
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw bad();
    let url = value.slice("git:".length, hashAt);
    // The folder inside the repository follows a `//` after the url's own `scheme://`.
    const schemeEnd = url.indexOf("://");
    const split = url.indexOf("//", schemeEnd < 0 ? 0 : schemeEnd + 3);
    let subdir: string | undefined;
    if (split >= 0) {
      subdir = url.slice(split + 2);
      url = url.slice(0, split);
      if (subdir === "" || subdir.split("/").some((p) => p === ".." || p === "" || p === ".")) {
        throw new KodelError(
          "CONFIG_INVALID",
          `the folder of a git source must stay inside it: ${subdir}`,
        );
      }
    }
    if (url === "" || /\s/.test(url)) throw bad();
    // An scp-style url (`git@host:path`, no scheme) carries a user at most: a `user:token@` before its `@` is a credential.
    const scpAt = url.includes("://") ? -1 : url.indexOf("@");
    if (
      (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(url) && !/^ssh:\/\/[a-z0-9._-]+@[^:/]/i.test(url)) ||
      (scpAt >= 0 && url.slice(0, scpAt).includes(":"))
    ) {
      throw new KodelError(
        "CONFIG_INVALID",
        "a git url must not carry a user, a password or a token",
      );
    }
    const from: PluginFrom = { kind: "git", url, commit };
    if (subdir !== undefined) from.subdir = subdir;
    return from;
  }
  if (!(value.startsWith("/") || value.startsWith("~/") || /^[a-zA-Z]:[\\/]/.test(value))) {
    throw new KodelError(
      "CONFIG_INVALID",
      `a folder source must be an absolute path or ~/…: ${value}`,
    );
  }
  return { kind: "folder", path: value };
}

export const formatFrom = (from: PluginFrom): string =>
  from.kind === "folder"
    ? from.path
    : from.kind === "builtin"
      ? `builtin:${from.name}`
      : from.kind === "version"
        ? `plugin:${from.id}@v${from.version}`
        : `git:${from.url}${from.subdir ? `//${from.subdir}` : ""}#${from.commit}`;

/** How the trust was given. */
export type TrustVia =
  | { kind: "terminal" }
  | { kind: "local" }
  | { kind: "device"; device: string };

export const trustViaSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("terminal") }).strict(),
  z.object({ kind: z.literal("local") }).strict(),
  z.object({ kind: z.literal("device"), device: z.string().min(1).max(200) }).strict(),
]);

const hash = z.string().regex(/^[0-9a-f]{64}$/);

export const trustRecordSchema = z
  .object({
    v: z.literal(TRUST_RECORD_VERSION),
    project: z.string().min(1).max(200),
    plugin: z.string().min(1).max(40),
    trusted_at: z.string(),
    via: trustViaSchema,
    hashes: z.object({ tree: hash, manifest: hash, config: hash }).strict(),
    version: z.string().max(64),
    from: z.string().max(2_000),
  })
  .strict();

export type TrustRecord = z.infer<typeof trustRecordSchema>;

export function parseTrustRecord(text: string): TrustRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "a plugin trust record is not JSON");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (typeof v === "number" && v > TRUST_RECORD_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `a plugin trust record of version ${v}: upgrade kodel`,
    );
  }
  const parsed = trustRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      "a plugin trust record cannot be read",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

/**
 * The text whose hash pins a plugin's config: for a tracker, the source entry without its policies (`create`,
 * `transition`, `autostart`). The policies are kept by the node and changed only by a person, so a change of one
 * never turns the plugin off (T-48 as revised on 2026-12-07, `policies.ts`).
 */
export const canonicalConfig = (entry: Record<string, unknown>): string => {
  const pinned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!(POLICY_KEYS as readonly string[]).includes(k)) pinned[k] = v;
  }
  return stableJson(pinned);
};

/**
 * The text a trust record written before the policies left the hash pinned: the whole entry. A record that matches it
 * is still a person's yes to this entry, the policies of the settings file included, so they stay in force.
 */
export const legacyCanonicalConfig = (entry: Record<string, unknown>): string => stableJson(entry);

export interface TrustHashes {
  tree: string;
  manifest: string;
  config: string;
}

/** Which of the three pinned parts differ from the record, in a fixed order. */
export function changedParts(
  record: TrustRecord,
  now: TrustHashes,
): ("code" | "manifest" | "config")[] {
  const out: ("code" | "manifest" | "config")[] = [];
  if (record.hashes.tree !== now.tree) out.push("code");
  if (record.hashes.manifest !== now.manifest) out.push("manifest");
  if (record.hashes.config !== now.config) out.push("config");
  return out;
}

export interface TrustSummary {
  plugin: string;
  version: string;
  from: string;
  surfaces: string[];
  /** What the tracker can do, as a person reads it. */
  capabilities?: string[];
  /** The hosts of the remotes its code host serves (`github.com`). */
  code_hosts?: string[];
  reads: string[];
  /** The node's sign-ins it gets at run time, live (`github`: the node's GitHub token, every repository it reaches). */
  credentials: string[];
  talks_to: string[];
  receives: string[];
  options: Record<string, unknown>;
  source: Record<string, unknown>;
  hashes: TrustHashes;
  files: number;
  bytes: number;
}

/**
 * What a person is shown before trusting: the same for `kodel plugin trust` and the window, so both
 * show one thing and the window can send back the hashes it showed.
 */
export function trustSummary(input: {
  manifest: PluginManifest;
  from: string;
  options: Record<string, unknown>;
  source: Record<string, unknown>;
  hashes: TrustHashes;
  files: number;
  bytes: number;
}): TrustSummary {
  const m = input.manifest;
  const summary: TrustSummary = {
    plugin: m.id,
    version: m.version,
    from: input.from,
    surfaces: manifestSurfaces(m),
    reads: [...m.env],
    credentials: [...m.credentials],
    talks_to: [...m.network],
    receives: [],
    options: input.options,
    source: input.source,
    hashes: input.hashes,
    files: input.files,
    bytes: input.bytes,
  };
  if (m.tasks) {
    const c = m.tasks.capabilities;
    summary.capabilities = [
      c.subtasks ? "subtasks" : "",
      c.runs !== "none" ? `runs (${c.runs})` : "",
      c.comment !== "none" ? "comments" : "",
      c.fields ? "fields" : "",
      c.priority ? "priority" : "",
      c.types ? "types" : "",
      c.links ? "links" : "",
      c.labels ? "labels" : "",
    ].filter((s) => s !== "");
    summary.receives.push(
      "task titles, bodies and comments the agent writes",
      "statuses and fields the agent sets",
      "run ids",
    );
  }
  if (m.code) {
    summary.code_hosts = [...m.code.hosts];
    summary.receives.push(
      "the remote urls of the project's repositories",
      "the branches, titles and bodies of the pull requests of its runs",
      "the commits a person approved for a merge",
    );
  }
  return summary;
}
