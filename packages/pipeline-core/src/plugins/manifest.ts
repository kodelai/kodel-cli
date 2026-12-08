/**
 * The static manifest of a plugin, `kodel-plugin.json` (TASK-PC62, docs/plans/plugin_design.md). It says
 * everything Kodel needs without running the plugin: what it extends (its surfaces), the variables it
 * reads, the hosts it talks to and its options. One manifest for every surface: a surface is a key.
 *
 * Kodel reads the manifest as data before trust, at trust and before every start; no plugin code runs
 * to learn what a plugin is.
 */
import { KodelError } from "../errors";
import type { TaskAdapterCapabilities } from "../tasks";
import { checkOptionsSchema, type ObjectSchema } from "./options-schema";

export const MANIFEST_FILE = "kodel-plugin.json";

/** The protocol majors this Kodel speaks with a plugin process. */
export const PLUGIN_API_SUPPORTED = [1, 1] as const;

/** Every surface a manifest may name, in the order the trust summary lists them. */
export const PLUGIN_SURFACES = ["tasks", "code", "tools", "events", "ui"] as const;
export type PluginSurface = (typeof PLUGIN_SURFACES)[number];

/** The surfaces this Kodel builds. The others are refused by name, never half-loaded. */
export const BUILT_SURFACES: readonly PluginSurface[] = ["tasks", "code"];

/**
 * The node's own sign-ins a plugin may ask for (`host.credentials.get`): read live at every call, so a person who
 * signs in again is seen at once, and never put in the plugin's environment.
 */
export const PLUGIN_CREDENTIALS = ["github"] as const;
export type PluginCredential = (typeof PLUGIN_CREDENTIALS)[number];

export const PLUGIN_ID = /^[a-z][a-z0-9-]{1,30}$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const HOST =
  /^(\*\.)?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*(:\d{1,5})?$/;

/** A host name of a code host, as a remote url names it: no wildcard, no port. */
const CODE_HOST = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;

export const MANIFEST_LIMITS = {
  bytes: 64 * 1024,
  env: 20,
  network: 20,
  version: 64,
  description: 500,
} as const;

export interface PluginManifest {
  id: string;
  version: string;
  api: number;
  /** The module the plugin process imports, relative to the plugin's folder. */
  entry: string;
  description?: string;
  /** The only variables the plugin process gets. */
  env: string[];
  /** Hosts it talks to: shown at trust, not enforced (Node has no network permission). */
  network: string[];
  /** The node's sign-ins it asks for at run time (`host.credentials.get`); shown at trust. */
  credentials: PluginCredential[];
  options?: ObjectSchema;
  tasks?: { capabilities: TaskAdapterCapabilities };
  /** A code host (`CodeHost`): the host names of the remotes it serves (`github.com`). */
  code?: { hosts: string[] };
}

const KNOWN_KEYS = new Set([
  "id",
  "version",
  "api",
  "entry",
  "description",
  "env",
  "network",
  "credentials",
  "fs",
  "options",
  ...PLUGIN_SURFACES,
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const invalid = (id: string | undefined, issues: string[]) =>
  new KodelError(
    "PLUGIN_INVALID",
    `the manifest${id ? ` of plugin "${id}"` : ""} cannot be used: ${issues.join("; ")}`,
    issues,
    { plugin: id ?? null, issues },
  );

/** A path inside the plugin's folder: relative, no `..`, no backslash, no drive. */
export function isInsidePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[a-zA-Z]:/.test(path))
    return false;
  return path.split("/").every((part) => part !== ".." && part !== "");
}

function checkCapabilities(value: unknown, issues: string[]): TaskAdapterCapabilities | undefined {
  if (!isRecord(value)) {
    issues.push("tasks.capabilities must be an object");
    return undefined;
  }
  const known = new Set([
    "subtasks",
    "runs",
    "comment",
    "fields",
    "priority",
    "types",
    "provenance",
    "links",
    "labels",
  ]);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) issues.push(`tasks.capabilities.${key} is not a capability`);
  }
  const flag = (key: string, required: boolean): boolean => {
    const v = value[key];
    if (v === undefined && !required) return false;
    if (typeof v !== "boolean") {
      issues.push(`tasks.capabilities.${key} must be true or false`);
      return false;
    }
    return v;
  };
  const runs = value.runs;
  if (runs !== "none" && runs !== "attach" && runs !== "full") {
    issues.push("tasks.capabilities.runs must be none, attach or full");
  }
  const comment = value.comment;
  if (comment !== "none" && comment !== "append") {
    issues.push("tasks.capabilities.comment must be none or append");
  }
  const caps: TaskAdapterCapabilities = {
    subtasks: flag("subtasks", true),
    runs: runs === "attach" || runs === "full" ? runs : "none",
    comment: comment === "append" ? "append" : "none",
    fields: flag("fields", true),
    priority: flag("priority", true),
    types: flag("types", true),
  };
  if (value.provenance !== undefined) caps.provenance = flag("provenance", false);
  if (value.links !== undefined) caps.links = flag("links", false);
  if (value.labels !== undefined) caps.labels = flag("labels", false);
  return caps;
}

function stringList(
  key: string,
  value: unknown,
  max: number,
  test: RegExp,
  what: string,
  issues: string[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) {
    issues.push(`${key} must be a list of at most ${max} ${what}`);
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !test.test(item)) {
      issues.push(`${key}: ${JSON.stringify(item)} is not ${what}`);
    } else if (out.includes(item)) {
      issues.push(`${key}: ${item} is listed twice`);
    } else out.push(item);
  }
  return out;
}

/**
 * Parse and check a manifest. Every problem is collected and refused at once as `PLUGIN_INVALID`
 * with `details.issues`. A surface this Kodel does not build is refused by name, so a plugin written
 * for a later Kodel never half-loads.
 */
export function parseManifest(text: string): PluginManifest {
  if (text.length > MANIFEST_LIMITS.bytes) {
    throw invalid(undefined, [`${MANIFEST_FILE} is larger than ${MANIFEST_LIMITS.bytes} bytes`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw invalid(undefined, [`${MANIFEST_FILE} is not JSON: ${(e as Error).message}`]);
  }
  if (!isRecord(raw)) throw invalid(undefined, [`${MANIFEST_FILE} must hold a JSON object`]);
  const issues: string[] = [];
  const id = typeof raw.id === "string" && PLUGIN_ID.test(raw.id) ? raw.id : undefined;
  if (id === undefined)
    issues.push("id must be 2-31 lower case letters, digits and -, starting with a letter");

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) issues.push(`"${key}" is not a key of a plugin manifest`);
  }
  for (const surface of PLUGIN_SURFACES) {
    if (raw[surface] !== undefined && !BUILT_SURFACES.includes(surface)) {
      issues.push(`the surface "${surface}" is not supported by this kodel yet`);
    }
  }
  const surfaces = PLUGIN_SURFACES.filter((s) => raw[s] !== undefined);
  if (surfaces.length === 0)
    issues.push(`the plugin provides no surface (${BUILT_SURFACES.join(", ")})`);

  const version = raw.version;
  if (typeof version !== "string" || version === "" || version.length > MANIFEST_LIMITS.version) {
    issues.push("version must be text");
  }
  const api = raw.api;
  if (typeof api !== "number" || !Number.isInteger(api) || api < 1)
    issues.push("api must be a whole number");
  const entry = raw.entry;
  if (typeof entry !== "string" || !isInsidePath(entry) || !/\.(m?js|ts|mts)$/.test(entry)) {
    issues.push("entry must be a .js, .mjs, .ts or .mts file inside the plugin's folder");
  }
  if (
    raw.description !== undefined &&
    (typeof raw.description !== "string" || raw.description.length > MANIFEST_LIMITS.description)
  ) {
    issues.push(`description must be text of at most ${MANIFEST_LIMITS.description} characters`);
  }
  const env = stringList("env", raw.env, MANIFEST_LIMITS.env, ENV_NAME, "a variable name", issues);
  for (const name of env) {
    if (name.startsWith("KODEL_"))
      issues.push(`env: ${name} is Kodel's own; a plugin cannot read it`);
  }
  const network = stringList(
    "network",
    raw.network,
    MANIFEST_LIMITS.network,
    HOST,
    "a host name",
    issues,
  );
  const credentials = stringList(
    "credentials",
    raw.credentials,
    PLUGIN_CREDENTIALS.length,
    new RegExp(`^(${PLUGIN_CREDENTIALS.join("|")})$`),
    `a sign-in of the node (${PLUGIN_CREDENTIALS.join(", ")})`,
    issues,
  ) as PluginCredential[];
  if (raw.fs !== undefined && !(Array.isArray(raw.fs) && raw.fs.length === 0)) {
    issues.push("fs is for the tools surface, which this kodel does not support yet");
  }
  let options: ObjectSchema | undefined;
  if (raw.options !== undefined) {
    const problems = checkOptionsSchema(raw.options);
    issues.push(...problems);
    if (problems.length === 0) options = raw.options as unknown as ObjectSchema;
  }
  let tasks: PluginManifest["tasks"];
  if (raw.tasks !== undefined) {
    if (!isRecord(raw.tasks)) issues.push("tasks must be an object");
    else {
      for (const key of Object.keys(raw.tasks)) {
        if (key !== "capabilities") issues.push(`tasks.${key} is not a key of the tasks surface`);
      }
      const capabilities = checkCapabilities(raw.tasks.capabilities, issues);
      if (capabilities) tasks = { capabilities };
    }
  }
  let code: PluginManifest["code"];
  if (raw.code !== undefined) {
    if (!isRecord(raw.code)) issues.push("code must be an object");
    else {
      for (const key of Object.keys(raw.code)) {
        if (key !== "hosts") issues.push(`code.${key} is not a key of the code surface`);
      }
      const hosts = stringList(
        "code.hosts",
        raw.code.hosts,
        MANIFEST_LIMITS.network,
        CODE_HOST,
        "a host name",
        issues,
      );
      if (hosts.length === 0) issues.push("code.hosts must name the host names it serves");
      else code = { hosts };
    }
  }
  if (issues.length > 0) throw invalid(id, issues);
  const manifest: PluginManifest = {
    id: id as string,
    version: version as string,
    api: api as number,
    entry: entry as string,
    env,
    network,
    credentials,
  };
  if (typeof raw.description === "string") manifest.description = raw.description;
  if (options) manifest.options = options;
  if (tasks) manifest.tasks = tasks;
  if (code) manifest.code = code;
  return manifest;
}

/** The surfaces a manifest provides. */
export const manifestSurfaces = (m: PluginManifest): PluginSurface[] =>
  PLUGIN_SURFACES.filter((s) => (m as unknown as Record<string, unknown>)[s] !== undefined);

/** Refuse an `api` outside the host's range, naming both. */
export function checkApi(m: PluginManifest): void {
  const [low, high] = PLUGIN_API_SUPPORTED;
  if (m.api < low || m.api > high) {
    throw new KodelError(
      "PLUGIN_API_UNSUPPORTED",
      `plugin "${m.id}" speaks plugin api ${m.api}; this kodel supports ${low === high ? low : `${low}-${high}`}`,
      undefined,
      { plugin: m.id, api: m.api, supported: [low, high] },
    );
  }
}

/** The task source kind of a plugin: `plugin:<id>`. */
export const pluginKind = (id: string): string => `plugin:${id}`;

/** The plugin id of a task source kind, or undefined when the kind is not a plugin's. */
export function pluginIdOf(kind: string): string | undefined {
  if (!kind.startsWith("plugin:")) return undefined;
  const id = kind.slice("plugin:".length);
  return PLUGIN_ID.test(id) ? id : undefined;
}
