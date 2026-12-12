/**
 * The node's catalog of connectors (TASK-YX58, `docs/connectors.md`): the person's file
 * `<base>/connectors/catalog.yaml`, and the person's approval of each connector, a machine-written record kept
 * apart under `<base>/trust/connectors/`. Pure: the codecs, the hashes' canonical texts and the diff of tool lists.
 *
 * A catalog entry says how a connector is reached and with which secrets, by name (`${secret:NAME}`), never by
 * value. An approval pins the entry's transport and the tools the person saw: a changed transport (another url,
 * another command) turns the connector off until the person approves it again, and a tool whose definition changed
 * is not served until then.
 */
import { z } from "zod";
import { stableJson } from "./canonical";
import { CONNECTOR_ID, RESERVED_CONNECTOR_IDS, TOOL_MASK } from "./connectors";
import { KodelError } from "./errors";
import { PLUGIN_VERSION_REF, trustViaSchema } from "./plugins/trust";

export const CONNECTOR_CATALOG_VERSION = 1;
export const CONNECTOR_APPROVAL_VERSION = 1;
export const CONNECTOR_CATALOG_FILE = "catalog.yaml";
export const MAX_CATALOG_CONNECTORS = 100;
export const MAX_CONNECTOR_TOOLS = 500;
/** How long one call may take when the entry does not say. */
export const DEFAULT_CONNECTOR_TIMEOUT_S = 60;

/** `${secret:NAME}`: a secret of the project (else of the node), put in by the holder when it connects. */
export const SECRET_REF = /\$\{secret:([A-Z_][A-Z0-9_]{0,127})\}/g;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

const templated = z.string().min(1).max(4_000);
const headerName = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,128}$/, "a header name is letters, digits and dashes");
const envName = z
  .string()
  .regex(SECRET_NAME, "a variable name is A-Z, 0-9 and _")
  .refine((name) => !name.startsWith("KODEL_"), {
    message: "a name that starts with KODEL_ is kodel's own",
  });

export const httpTransportSchema = z
  .object({
    kind: z.literal("http"),
    url: z
      .string()
      .url()
      .refine((url) => /^https?:\/\//.test(url), {
        message: "an http connector's url is http:// or https://",
      })
      .refine((url) => !url.includes("${"), {
        message: "a url carries no secret; put it in a header",
      }),
    headers: z.record(headerName, templated).optional(),
  })
  .strict();

export const stdioTransportSchema = z
  .object({
    kind: z.literal("stdio"),
    /** The program and its arguments, as `execve` takes them: no shell. */
    command: z
      .array(z.string().min(1).max(4_000))
      .min(1)
      .max(64)
      .refine((words) => words.every((w) => !w.includes("${")), {
        message: "a command carries no secret; pass it in env",
      }),
    env: z.record(envName, templated).optional(),
    /** Where the process starts; its own folder under the state base when absent. */
    cwd: z.string().min(1).max(4_000).optional(),
  })
  .strict();

/**
 * A plugin of the node whose `tools` surface is the connector (TASK-YX58, phase 8): its folder on the node (absolute,
 * or `~/…`), or a version of a plugin developed on the node (`plugin:<id>@v<N>`), and its options, checked against its
 * manifest. Its code and its manifest are pinned by the approval.
 */
export const pluginTransportSchema = z
  .object({
    kind: z.literal("plugin"),
    from: z
      .string()
      .min(1)
      .max(4_000)
      .refine((p) => p.startsWith("/") || p.startsWith("~/") || PLUGIN_VERSION_REF.test(p), {
        message: "a plugin's folder is absolute, or under ~/, or a version: plugin:<id>@v<N>",
      }),
    options: z.record(z.unknown()).optional(),
  })
  .strict();

export const connectorTransportSchema = z.discriminatedUnion("kind", [
  httpTransportSchema,
  stdioTransportSchema,
  pluginTransportSchema,
]);
export type ConnectorTransport = z.infer<typeof connectorTransportSchema>;

export const catalogEntrySchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    transport: connectorTransportSchema,
    timeout_s: z.number().int().min(1).max(600).optional(),
    /** `full` (the default): the redacted arguments and an excerpt of the result; `args_off`: names and times only. */
    log: z.enum(["full", "args_off"]).optional(),
    /** The approved tools served at most: masks over the snapshot of the approval. */
    tools: z
      .object({ allow: z.array(z.string().regex(TOOL_MASK)).min(1).max(64) })
      .strict()
      .optional(),
  })
  .strict();
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;

const catalogSchema = z
  .object({
    version: z.literal(CONNECTOR_CATALOG_VERSION),
    connectors: z.record(z.string(), catalogEntrySchema).nullish(),
  })
  .strict();

export interface ConnectorCatalog {
  version: number;
  connectors: Record<string, CatalogEntry>;
}

export const emptyCatalog = (): ConnectorCatalog => ({
  version: CONNECTOR_CATALOG_VERSION,
  connectors: {},
});

const where = (path: (string | number)[]): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );

/** Why an id cannot name a connector, or undefined. */
export function connectorIdProblem(id: string): string | undefined {
  if (!CONNECTOR_ID.test(id)) {
    return `"${id}" is not a connector id (lowercase letters, digits and dashes, 2 to 31 long, starting with a letter)`;
  }
  if (RESERVED_CONNECTOR_IDS.has(id)) return `"${id}" is the name of kodel's own server`;
  return undefined;
}

/** The catalog from the parsed YAML (`null` for an empty file). Throws `CONFIG_INVALID` naming the key. */
export function parseConnectorCatalog(raw: unknown): ConnectorCatalog {
  if (raw === null || raw === undefined) return emptyCatalog();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new KodelError("CONFIG_INVALID", "the catalog of connectors is not a mapping");
  }
  const version = (raw as { version?: unknown }).version;
  if (typeof version === "number" && version > CONNECTOR_CATALOG_VERSION) {
    throw new KodelError(
      "CONFIG_INVALID",
      `version ${version}: written by a newer kodel, upgrade kodel`,
    );
  }
  const parsed = catalogSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    if (first?.code === "unrecognized_keys") {
      const at = where(first.path);
      throw new KodelError(
        "CONFIG_INVALID",
        `${first.keys.map((k) => (at ? `${at}.${k}` : k)).join(", ")}: unknown key`,
      );
    }
    throw new KodelError(
      "CONFIG_INVALID",
      `${where(first?.path ?? []) || "?"}: ${first?.message ?? "invalid"}`,
    );
  }
  const connectors = parsed.data.connectors ?? {};
  if (Object.keys(connectors).length > MAX_CATALOG_CONNECTORS) {
    throw new KodelError("CONFIG_INVALID", `connectors: at most ${MAX_CATALOG_CONNECTORS}`);
  }
  for (const id of Object.keys(connectors)) {
    const problem = connectorIdProblem(id);
    if (problem !== undefined)
      throw new KodelError("CONFIG_INVALID", `connectors.${id}: ${problem}`);
  }
  return { version: parsed.data.version, connectors };
}

/** The names of the secrets an entry reads, sorted, each once. */
export function secretRefsOf(entry: CatalogEntry): string[] {
  // A plugin reads the variables its manifest names, from the secrets by those names (`pluginSecretNames`).
  const texts =
    entry.transport.kind === "http"
      ? Object.values(entry.transport.headers ?? {})
      : entry.transport.kind === "stdio"
        ? Object.values(entry.transport.env ?? {})
        : [];
  const names = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(SECRET_REF)) if (m[1]) names.add(m[1]);
  return [...names].sort();
}

/** A template with its `${secret:NAME}` put in; throws `CONFIG_INVALID` naming a secret that is not given. */
export function fillSecrets(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(SECRET_REF, (_all, name: string) => {
    const value = values[name];
    if (value === undefined)
      throw new KodelError("CONFIG_INVALID", `the secret ${name} is not set`);
    return value;
  });
}

/** What an approval pins of an entry: how it is reached. The person's narrowing (`tools`, `timeout_s`, `log`) is not. */
export function connectorConfigText(entry: CatalogEntry): string {
  return stableJson({ transport: entry.transport });
}

// ── tools and the approval ──────────────────────────────────────────────────

export const connectorToolSchema = z
  .object({
    name: z.string().min(1).max(200),
    description: z.string().max(10_000).optional(),
    input_schema: z.record(z.unknown()),
    read_only: z.boolean().optional(),
  })
  .strict();

/** The canonical text of a tool's definition: a changed description or schema is a changed tool. */
export const toolDefinitionText = (tool: z.infer<typeof connectorToolSchema>): string =>
  stableJson({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.input_schema,
  });

export const connectorApprovalSchema = z
  .object({
    v: z.literal(CONNECTOR_APPROVAL_VERSION),
    connector: z.string().regex(CONNECTOR_ID),
    /** sha256 of `connectorConfigText` of the entry the person approved. */
    config: z.string().regex(/^[0-9a-f]{64}$/),
    /** What the person was shown of the transport, for the diff of the next approval. */
    transport: connectorTransportSchema,
    tools: z.array(connectorToolSchema).max(MAX_CONNECTOR_TOOLS),
    approved_at: z.string().datetime(),
    via: trustViaSchema,
  })
  .strict();
export type ConnectorApproval = z.infer<typeof connectorApprovalSchema>;

export function parseConnectorApproval(text: string): ConnectorApproval {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("UNSUPPORTED_FORMAT", "the approval of a connector is not JSON");
  }
  const v = (raw as { v?: unknown } | null)?.v;
  if (v !== CONNECTOR_APPROVAL_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `cannot read an approval of a connector of format ${String(v)} (this kodel reads ${CONNECTOR_APPROVAL_VERSION})`,
    );
  }
  const parsed = connectorApprovalSchema.safeParse(raw);
  if (!parsed.success)
    throw new KodelError("UNSUPPORTED_FORMAT", "the approval of a connector was modified");
  return parsed.data;
}

export interface ToolsDiff {
  added: string[];
  removed: string[];
  changed: string[];
  same: string[];
}

/** How the tools a server lists now differ from those the person approved, by name and by definition. */
export function diffTools(
  approved: readonly z.infer<typeof connectorToolSchema>[],
  live: readonly z.infer<typeof connectorToolSchema>[],
): ToolsDiff {
  const before = new Map(approved.map((t) => [t.name, toolDefinitionText(t)]));
  const after = new Map(live.map((t) => [t.name, toolDefinitionText(t)]));
  const diff: ToolsDiff = { added: [], removed: [], changed: [], same: [] };
  for (const [name, text] of after) {
    const old = before.get(name);
    if (old === undefined) diff.added.push(name);
    else if (old !== text) diff.changed.push(name);
    else diff.same.push(name);
  }
  for (const name of before.keys()) if (!after.has(name)) diff.removed.push(name);
  for (const list of Object.values(diff)) list.sort();
  return diff;
}

// ── a project's grants ──────────────────────────────────────────────────────

/** A grant of the person's settings of a project: masks, or every approved tool when absent. */
export const connectorGrantSchema = z
  .object({ tools: z.array(z.string().regex(TOOL_MASK)).min(1).max(64).optional() })
  .strict();
export type ConnectorGrant = z.infer<typeof connectorGrantSchema>;

export const connectorGrantsSchema = z
  .record(z.string().regex(CONNECTOR_ID, "must be a connector's id"), connectorGrantSchema)
  .refine((grants) => Object.keys(grants).length <= MAX_CATALOG_CONNECTORS, {
    message: `at most ${MAX_CATALOG_CONNECTORS} connectors`,
  });
export type ConnectorGrants = z.infer<typeof connectorGrantsSchema>;
