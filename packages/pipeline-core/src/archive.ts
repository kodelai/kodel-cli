/**
 * The archive of a project (`docs/archive.md`): the whole state one host keeps of one project, in one versioned,
 * self-describing stream that a file node and a server on a database both write and read. It is how a project
 * moves to another host: the old host drains, writes the archive, the new one reads it and takes the next epoch.
 *
 * The stream is UTF-8 JSON lines: the manifest first (the format and its version, the project's uuid, the host's
 * epoch at export, and per section the count, the size and the hash of its entries), then one line per entry
 * (a file of the project's state, by its path in its section). Records keep their own ids and epochs, so an archive
 * can later be followed by deltas keyed by record id. Code is never in it (it is in git) and neither are secrets:
 * every entry is held to the secrets boundary of the formats (`secret-fields.ts`), on the way in and on the way out.
 *
 * The reader fails closed: an unknown version, a section that is missing, a hash, a count or a size that does not
 * match, an entry out of order or out of place, and a record that breaks a rule each refuse the whole archive.
 *
 * Pure: hashing needs `node:crypto`, which the core does not import, so the adapter passes a sha256.
 */
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { KodelError } from "./errors";
import { readRunState } from "./formats/registry";
import { parseProjectSettings } from "./node/project-settings";
import { isUuid, type ProjectIdentity, projectIdentitySchema, type Repository } from "./project";
import type { RunState } from "./run";
import { isRunId } from "./run-id";
import { secretProblem } from "./secret-fields";
import { isLocalSessionId } from "./session";

export const PROJECT_ARCHIVE_KIND = "kodel.project-archive";
/** The one version this kodel writes and reads. */
export const PROJECT_ARCHIVE_VERSION = 1;

/**
 * The sections, in the order they are written. Every one is in every archive, empty or not: a reader that misses
 * one refuses the archive rather than take a project that lost its history for a project that had none.
 */
export const ARCHIVE_SECTIONS = [
  "project",
  "settings",
  "pipelines",
  "tasks",
  "runs",
  "attachments",
  "sessions",
] as const;
export type ArchiveSection = (typeof ARCHIVE_SECTIONS)[number];

/** The sections a writer fills; `project` is made by the codec from the archive's project. */
export type ArchiveContentSection = Exclude<ArchiveSection, "project">;

/** The one entry of the `project` and `settings` sections. */
export const ARCHIVE_PROJECT_FILE = "project.json";
export const ARCHIVE_SETTINGS_FILE = "settings.yaml";

/** A file of the project's state: its path in its section (`/`-separated, relative) and its bytes. */
export interface ArchiveEntry {
  path: string;
  bytes: Uint8Array;
}

/** Who the project is: its identity at the host that exported it, and the name people know it by. */
export interface ArchiveProject {
  uuid: string;
  name: string;
  /** The epoch of the host at export; the next host takes a greater one. */
  epoch: number;
  repositories: Repository[];
}

export interface ProjectArchive {
  project: ArchiveProject;
  /** When the archive was written, ms since the epoch (the adapter's clock). */
  exportedAt: number;
  sections: Record<ArchiveContentSection, ArchiveEntry[]>;
}

export interface ArchiveSectionManifest {
  name: ArchiveSection;
  entries: number;
  bytes: number;
  /** sha256 of the section's listing: one line `<sha256 of the entry>  <path>\n` per entry, in path order. */
  sha256: string;
  /** Entries that are not text and so could not be scanned for secrets (images of `attachments` only). */
  unscanned: number;
}

export interface ArchiveManifest {
  kind: typeof PROJECT_ARCHIVE_KIND;
  version: typeof PROJECT_ARCHIVE_VERSION;
  project: string;
  epoch: number;
  exported_at: number;
  sections: ArchiveSectionManifest[];
}

/** A sha256 of bytes, as 64 lowercase hex characters. */
export type Sha256 = (bytes: Uint8Array) => string;

export interface DecodedArchive {
  manifest: ArchiveManifest;
  archive: ProjectArchive;
}

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_PATH = 1024;
const MAX_SEGMENT = 255;

const invalid = (message: string): KodelError =>
  new KodelError("ARCHIVE_INVALID", `project archive: ${message}`);

const utf8 = new TextEncoder();

/** The text of bytes that are valid UTF-8, or `undefined` for anything else (an image, a binary file). */
function textOf(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += B64[(n >> 18) & 63];
    out += B64[(n >> 12) & 63];
    out += b === undefined ? "=" : B64[(n >> 6) & 63];
    out += c === undefined ? "=" : B64[n & 63];
  }
  return out;
}

function fromBase64(text: string, at: string): Uint8Array {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw invalid(`${at}: data is not base64`);
  }
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let n = 0;
    for (let k = 0; k < 4; k += 1) {
      const c = text[i + k] as string;
      n = (n << 6) | (c === "=" ? 0 : (B64_INDEX.get(c) ?? 0));
    }
    for (const shift of [16, 8, 0]) {
      if (o < out.length) out[o++] = (n >> shift) & 255;
    }
  }
  // a canonical stream only: what is decoded must encode back to the same text
  if (toBase64(out) !== text) throw invalid(`${at}: data is not canonical base64`);
  return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** What is wrong with a path of an entry in any section, or `undefined`. */
function pathProblem(path: string): string | undefined {
  if (path === "" || path.length > MAX_PATH) return `must be 1 to ${MAX_PATH} characters`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return "has a control character or a backslash";
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return "must be relative, with no empty, . or .. part";
    }
    if (segment.length > MAX_SEGMENT) return `has a part longer than ${MAX_SEGMENT} characters`;
  }
  return undefined;
}

/** Where an entry may be in its section (the place it has in a host's state), or a reason it may not. */
function placeProblem(section: ArchiveSection, path: string): string | undefined {
  const parts = path.split("/");
  const [first, second] = parts;
  switch (section) {
    case "project":
      return path === ARCHIVE_PROJECT_FILE ? undefined : `only ${ARCHIVE_PROJECT_FILE} goes here`;
    case "settings":
      return path === ARCHIVE_SETTINGS_FILE ? undefined : `only ${ARCHIVE_SETTINGS_FILE} goes here`;
    case "pipelines":
      return (first === "pipelines" || first === "proposals") && parts.length >= 2
        ? undefined
        : "must be under pipelines/ or proposals/";
    case "tasks":
      return undefined;
    case "runs":
      if (path === "sessions.jsonl") return undefined;
      if (first === undefined || !isRunId(first) || parts.length < 2) {
        return "must be a file of a run (<run id>/...) or sessions.jsonl";
      }
      return second === "attachments" ? "belongs to the attachments section" : undefined;
    case "attachments":
      return first !== undefined && isRunId(first) && second === "attachments" && parts.length >= 3
        ? undefined
        : "must be <run id>/attachments/...";
    case "sessions":
      return first !== undefined && isLocalSessionId(first) && parts.length >= 2
        ? undefined
        : "must be a file of a session (<session id>/...)";
  }
}

interface ScanFacts {
  epoch: number;
  unscanned: number;
}

/**
 * Hold one entry to the rules of its kind: JSON and YAML parse and carry no credential (by field or by shape),
 * every line of a JSON Lines file is an object that carries none, the journal of a run and the feed of a session
 * have an id on every record (the key of a later delta) and the journal no epoch past the archive's, other text
 * still has no credential's shape. Only an attachment may be other than UTF-8 text; it is counted as unscanned.
 */
function scanEntry(section: ArchiveSection, entry: ArchiveEntry, facts: ScanFacts): void {
  const at = `${section}/${entry.path}`;
  const text = textOf(entry.bytes);
  if (text === undefined) {
    if (section !== "attachments") throw invalid(`${at}: is not UTF-8 text`);
    facts.unscanned += 1;
    return;
  }
  const refuse = (problem: string | undefined, where: string): void => {
    if (problem !== undefined) {
      throw new KodelError(
        "SECRET_IN_RECORD",
        `project archive: ${where} cannot be kept: ${problem}`,
      );
    }
  };
  const name = entry.path.split("/").at(-1) ?? "";
  if (name.endsWith(".jsonl")) {
    const journal = section === "runs" && /^r_[^/]+\/journal\.jsonl$/.test(entry.path);
    const feed = section === "sessions" && /^a_[^/]+\/events\.jsonl$/.test(entry.path);
    for (const [index, line] of text.split("\n").entries()) {
      if (line.trim() === "") continue;
      const where = `${at} line ${index + 1}`;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        throw invalid(`${where}: is not JSON`);
      }
      if (typeof record !== "object" || record === null || Array.isArray(record)) {
        throw invalid(`${where}: is not a JSON object`);
      }
      refuse(secretProblem(record), where);
      const { id, epoch } = record as { id?: unknown; epoch?: unknown };
      if (journal) {
        if (!isUuid(id)) throw invalid(`${where}: a journal record without a uuid id`);
        if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1) {
          throw invalid(`${where}: a journal record without an epoch`);
        }
        if (epoch > facts.epoch) {
          throw invalid(`${where}: epoch ${epoch} is past the archive's epoch ${facts.epoch}`);
        }
      }
      if (feed && (typeof id !== "string" || id === "")) {
        throw invalid(`${where}: an event of the feed without an id`);
      }
    }
    return;
  }
  if (name.endsWith(".json")) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw invalid(`${at}: is not JSON`);
    }
    refuse(secretProblem(value), at);
    const runState = section === "runs" ? /^(r_[^/]+)\/state\.json$/.exec(entry.path) : null;
    if (runState) checkRunState(text, runState[1] as string, facts, at);
    return;
  }
  if (name.endsWith(".yaml") || name.endsWith(".yml")) {
    let value: unknown;
    try {
      value = parseYaml(text);
    } catch {
      throw invalid(`${at}: is not YAML`);
    }
    refuse(secretProblem(value), at);
    // a comment, or a text of a block scalar, is checked by its shape as well
    refuse(secretProblem(text), at);
    return;
  }
  refuse(secretProblem(text), at);
}

/**
 * The state of a run reads by the codec of its format, is the state of the run whose folder holds it, has no epoch
 * past the archive's, and names a place to work and a pipeline file the next host can take: an absolute folder that is
 * not the root of the disk, and a file inside the repository.
 */
function checkRunState(text: string, runId: string, facts: ScanFacts, at: string): void {
  let state: RunState;
  try {
    state = readRunState(text, runId);
  } catch (error) {
    throw invalid(`${at}: ${(error as Error).message}`);
  }
  if (state.runId !== runId) throw invalid(`${at}: is the state of run ${state.runId}`);
  if (state.epoch > facts.epoch) {
    throw invalid(`${at}: epoch ${state.epoch} is past the archive's epoch ${facts.epoch}`);
  }
  if (state.workdir !== undefined && !isWorkFolder(state.workdir)) {
    throw invalid(`${at}: the run's folder to work in must be an absolute folder below the root`);
  }
  if (state.pipelineFile !== undefined && pathProblem(state.pipelineFile) !== undefined) {
    throw invalid(`${at}: the run's pipeline file must be a path inside the repository`);
  }
}

/** An absolute folder (`/a/b`, `C:\\a`) with no `.` or `..` part, and not the root of its disk. */
function isWorkFolder(path: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const rest = path.startsWith("/")
    ? path.slice(1)
    : /^[A-Za-z]:[\\/]/.test(path)
      ? path.slice(3)
      : undefined;
  if (rest === undefined) return false;
  const parts = rest.split(/[\\/]/).filter((part) => part !== "");
  return parts.length > 0 && parts.every((part) => part !== "." && part !== "..");
}

const repositoryFields = (repo: Repository): Repository => ({
  name: repo.name,
  ...(repo.clone_url === undefined ? {} : { clone_url: repo.clone_url }),
  default_branch: repo.default_branch,
  primary: repo.primary,
  ...(repo.lazy === true ? { lazy: true } : {}),
  ...(repo.add === undefined ? {} : { add: repo.add }),
});

const projectSchema = z
  .object({
    uuid: z.string(),
    name: z
      .string()
      .min(1)
      .max(200)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
      .regex(/^[^\u0000-\u001f\u007f]+$/, "has a control character"),
    epoch: z.number(),
    repositories: z.array(z.unknown()),
  })
  .strict();

function checkProject(project: ArchiveProject): ArchiveProject {
  const shape = projectSchema.safeParse(project);
  if (!shape.success) {
    const issue = shape.error.issues[0];
    throw invalid(`project.${issue?.path.join(".") || "?"}: ${issue?.message ?? "invalid"}`);
  }
  const identity = projectIdentitySchema.safeParse({
    uuid: project.uuid,
    epoch: project.epoch,
    repositories: project.repositories,
  });
  if (!identity.success) {
    const issue = identity.error.issues[0];
    throw invalid(`project.${issue?.path.join(".") || "?"}: ${issue?.message ?? "invalid"}`);
  }
  return {
    uuid: identity.data.uuid,
    name: shape.data.name,
    epoch: identity.data.epoch,
    repositories: identity.data.repositories.map(repositoryFields),
  };
}

const projectText = (project: ArchiveProject): string =>
  `${JSON.stringify(
    {
      uuid: project.uuid,
      name: project.name,
      epoch: project.epoch,
      repositories: project.repositories.map(repositoryFields),
    },
    null,
    2,
  )}\n`;

/** The settings must be the host's settings of this very project, at this epoch, with these repositories. */
function checkSettings(project: ArchiveProject, settings: ArchiveEntry): void {
  const text = textOf(settings.bytes);
  if (text === undefined) throw invalid(`settings/${ARCHIVE_SETTINGS_FILE}: is not UTF-8 text`);
  let identity: ProjectIdentity | undefined;
  try {
    identity = parseProjectSettings(parseYaml(text)).project;
  } catch (error) {
    throw invalid(
      `settings/${ARCHIVE_SETTINGS_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (identity === undefined) {
    throw invalid(`settings/${ARCHIVE_SETTINGS_FILE}: has no project: block`);
  }
  if (identity.uuid !== project.uuid || identity.epoch !== project.epoch) {
    throw invalid(
      `settings/${ARCHIVE_SETTINGS_FILE}: is the settings of project ${identity.uuid} at epoch ${identity.epoch}, not of ${project.uuid} at epoch ${project.epoch}`,
    );
  }
  const same =
    JSON.stringify(identity.repositories.map(repositoryFields)) ===
    JSON.stringify(project.repositories.map(repositoryFields));
  if (!same) {
    throw invalid(`settings/${ARCHIVE_SETTINGS_FILE}: lists other repositories than the project`);
  }
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sectionManifest(
  name: ArchiveSection,
  entries: readonly ArchiveEntry[],
  sha256: Sha256,
  facts: ScanFacts,
): ArchiveSectionManifest {
  let listing = "";
  let bytes = 0;
  for (const entry of entries) {
    listing += `${sha256(entry.bytes)}  ${entry.path}\n`;
    bytes += entry.bytes.length;
  }
  return {
    name,
    entries: entries.length,
    bytes,
    sha256: sha256(utf8.encode(listing)),
    unscanned: facts.unscanned,
  };
}

/** Every rule an archive's content keeps, the same for the writer and the reader. */
function checkContent(
  project: ArchiveProject,
  sections: Record<ArchiveSection, readonly ArchiveEntry[]>,
  sha256: Sha256,
): ArchiveSectionManifest[] {
  const settings = sections.settings;
  if (settings.length !== 1 || settings[0] === undefined) {
    throw invalid(`the settings section holds ${ARCHIVE_SETTINGS_FILE} and nothing else`);
  }
  checkSettings(project, settings[0]);
  return ARCHIVE_SECTIONS.map((name) => {
    const entries = sections[name];
    const facts: ScanFacts = { epoch: project.epoch, unscanned: 0 };
    let previous: string | undefined;
    for (const entry of entries) {
      const at = `${name}/${entry.path}`;
      const problem = pathProblem(entry.path) ?? placeProblem(name, entry.path);
      if (problem !== undefined) throw invalid(`${at}: ${problem}`);
      if (previous !== undefined && compareText(previous, entry.path) >= 0) {
        throw invalid(`${at}: entries of a section are unique and in path order`);
      }
      previous = entry.path;
      scanEntry(name, entry, facts);
    }
    return sectionManifest(name, entries, sha256, facts);
  });
}

const sorted = (entries: readonly ArchiveEntry[]): ArchiveEntry[] =>
  [...entries].sort((a, b) => compareText(a.path, b.path));

/**
 * The archive as bytes. Refuses (`ARCHIVE_INVALID`, `SECRET_IN_RECORD`) an archive the reader would refuse: a host
 * never writes an archive another host cannot take.
 */
export function encodeProjectArchive(archive: ProjectArchive, sha256: Sha256): Uint8Array {
  const project = checkProject(archive.project);
  if (!Number.isInteger(archive.exportedAt) || archive.exportedAt < 0) {
    throw invalid("exportedAt must be a time in ms");
  }
  const sections: Record<ArchiveSection, ArchiveEntry[]> = {
    project: [{ path: ARCHIVE_PROJECT_FILE, bytes: utf8.encode(projectText(project)) }],
    settings: sorted(archive.sections.settings),
    pipelines: sorted(archive.sections.pipelines),
    tasks: sorted(archive.sections.tasks),
    runs: sorted(archive.sections.runs),
    attachments: sorted(archive.sections.attachments),
    sessions: sorted(archive.sections.sessions),
  };
  const manifest: ArchiveManifest = {
    kind: PROJECT_ARCHIVE_KIND,
    version: PROJECT_ARCHIVE_VERSION,
    project: project.uuid,
    epoch: project.epoch,
    exported_at: archive.exportedAt,
    sections: checkContent(project, sections, sha256),
  };
  const lines = [JSON.stringify(manifest)];
  for (const name of ARCHIVE_SECTIONS) {
    for (const entry of sections[name]) {
      const text = textOf(entry.bytes);
      lines.push(
        JSON.stringify(
          text !== undefined && sameBytes(utf8.encode(text), entry.bytes)
            ? { section: name, path: entry.path, encoding: "utf8", data: text }
            : { section: name, path: entry.path, encoding: "base64", data: toBase64(entry.bytes) },
        ),
      );
    }
  }
  return utf8.encode(`${lines.join("\n")}\n`);
}

const sectionManifestSchema = z
  .object({
    name: z.enum(ARCHIVE_SECTIONS),
    entries: z.number().int().min(0),
    bytes: z.number().int().min(0),
    sha256: z.string().regex(HEX64),
    unscanned: z.number().int().min(0),
  })
  .strict();

const manifestSchema = z
  .object({
    kind: z.literal(PROJECT_ARCHIVE_KIND),
    version: z.literal(PROJECT_ARCHIVE_VERSION),
    project: z.string().refine(isUuid, "must be a lowercase uuid"),
    epoch: z.number().int().min(1),
    exported_at: z.number().int().min(0),
    sections: z.array(sectionManifestSchema),
  })
  .strict();

const entryLineSchema = z
  .object({
    section: z.enum(ARCHIVE_SECTIONS),
    path: z.string(),
    encoding: z.enum(["utf8", "base64"]),
    data: z.string(),
  })
  .strict();

const issueText = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return `${issue?.path.join(".") || "(line)"}: ${issue?.message ?? "invalid"}`;
};

/**
 * The manifest of an archive, read before anything else: it says whether this kodel reads the archive at all.
 * Refuses a stream that is not a project archive (`ARCHIVE_INVALID`) and a version other than the one this kodel
 * reads (`UNSUPPORTED_FORMAT`).
 */
export function readArchiveManifest(bytes: Uint8Array): ArchiveManifest {
  const text = textOf(bytes);
  if (text === undefined) throw invalid("is not UTF-8 text");
  const end = text.indexOf("\n");
  const first = end < 0 ? text : text.slice(0, end);
  let raw: unknown;
  try {
    raw = JSON.parse(first);
  } catch {
    throw invalid("does not start with a manifest");
  }
  const head = raw as { kind?: unknown; version?: unknown } | null;
  if (typeof head !== "object" || head === null || head.kind !== PROJECT_ARCHIVE_KIND) {
    throw invalid(`does not start with a manifest of kind ${PROJECT_ARCHIVE_KIND}`);
  }
  if (head.version !== PROJECT_ARCHIVE_VERSION) {
    const newer = typeof head.version === "number" && head.version > PROJECT_ARCHIVE_VERSION;
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `project archive: version ${JSON.stringify(head.version)} ${
        newer ? "was written by a newer kodel; upgrade kodel" : "is not one this kodel reads"
      } (this kodel reads version ${PROJECT_ARCHIVE_VERSION})`,
    );
  }
  const manifest = manifestSchema.safeParse(raw);
  if (!manifest.success) throw invalid(`manifest ${issueText(manifest.error)}`);
  const names = manifest.data.sections.map((section) => section.name);
  for (const [index, name] of ARCHIVE_SECTIONS.entries()) {
    if (!names.includes(name)) throw invalid(`the manifest has no section ${name}`);
    if (names[index] !== name) {
      throw invalid(`the manifest lists its sections out of order (${names.join(", ")})`);
    }
  }
  if (names.length !== ARCHIVE_SECTIONS.length) {
    throw invalid(`the manifest lists a section twice (${names.join(", ")})`);
  }
  return manifest.data;
}

/**
 * The archive from its bytes, every rule checked: the manifest first (`readArchiveManifest`), then every entry
 * against its section's count, size and hash, then the content as the writer checked it. Throws
 * `UNSUPPORTED_FORMAT`, `ARCHIVE_INVALID` or `SECRET_IN_RECORD`; nothing of a refused archive is returned.
 */
export function decodeProjectArchive(bytes: Uint8Array, sha256: Sha256): DecodedArchive {
  const manifest = readArchiveManifest(bytes);
  const text = textOf(bytes) as string;
  if (!text.endsWith("\n")) throw invalid("is cut short (no final line break)");
  const lines = text.slice(0, -1).split("\n").slice(1);
  const sections: Record<ArchiveSection, ArchiveEntry[]> = {
    project: [],
    settings: [],
    pipelines: [],
    tasks: [],
    runs: [],
    attachments: [],
    sessions: [],
  };
  let order = 0;
  for (const [index, line] of lines.entries()) {
    const at = `line ${index + 2}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw invalid(`${at}: is not JSON`);
    }
    const entry = entryLineSchema.safeParse(raw);
    if (!entry.success) throw invalid(`${at}: ${issueText(entry.error)}`);
    const { section, path, encoding, data } = entry.data;
    const position = ARCHIVE_SECTIONS.indexOf(section);
    if (position < order) throw invalid(`${at}: section ${section} comes after its place`);
    order = position;
    const entryBytes = encoding === "utf8" ? utf8.encode(data) : fromBase64(data, at);
    if (encoding === "base64") {
      const asText = textOf(entryBytes);
      if (asText !== undefined && sameBytes(utf8.encode(asText), entryBytes)) {
        throw invalid(`${at}: text is written as utf8, not base64`);
      }
    }
    sections[section].push({ path, bytes: entryBytes });
  }
  const projectEntry = sections.project[0];
  if (sections.project.length !== 1 || projectEntry === undefined) {
    throw invalid(`the project section holds ${ARCHIVE_PROJECT_FILE} and nothing else`);
  }
  let rawProject: unknown;
  try {
    rawProject = JSON.parse(textOf(projectEntry.bytes) ?? "");
  } catch {
    throw invalid(`project/${ARCHIVE_PROJECT_FILE}: is not JSON`);
  }
  const project = checkProject(rawProject as ArchiveProject);
  if (project.uuid !== manifest.project || project.epoch !== manifest.epoch) {
    throw invalid(
      `project/${ARCHIVE_PROJECT_FILE}: names project ${project.uuid} at epoch ${project.epoch}, the manifest ${manifest.project} at epoch ${manifest.epoch}`,
    );
  }
  if (!sameBytes(utf8.encode(projectText(project)), projectEntry.bytes)) {
    throw invalid(`project/${ARCHIVE_PROJECT_FILE}: is not written in its canonical form`);
  }
  // the hashes first: a tampered entry is told as such, not by the first rule it happens to break
  for (const [index, name] of ARCHIVE_SECTIONS.entries()) {
    const want = manifest.sections[index] as ArchiveSectionManifest;
    const got = sectionManifest(name, sections[name], sha256, { epoch: 0, unscanned: 0 });
    if (got.entries !== want.entries) {
      throw invalid(
        `section ${name} has ${got.entries} entries, the manifest says ${want.entries}`,
      );
    }
    if (got.bytes !== want.bytes) {
      throw invalid(`section ${name} has ${got.bytes} bytes, the manifest says ${want.bytes}`);
    }
    if (got.sha256 !== want.sha256) {
      throw invalid(`section ${name} does not match its hash in the manifest`);
    }
  }
  const checked = checkContent(project, sections, sha256);
  for (const [index, section] of checked.entries()) {
    const want = manifest.sections[index] as ArchiveSectionManifest;
    if (section.unscanned !== want.unscanned) {
      throw invalid(
        `section ${section.name} has ${section.unscanned} unscanned entries, the manifest says ${want.unscanned}`,
      );
    }
  }
  return {
    manifest,
    archive: {
      project,
      exportedAt: manifest.exported_at,
      sections: {
        settings: sections.settings,
        pipelines: sections.pipelines,
        tasks: sections.tasks,
        runs: sections.runs,
        attachments: sections.attachments,
        sessions: sections.sessions,
      },
    },
  };
}
