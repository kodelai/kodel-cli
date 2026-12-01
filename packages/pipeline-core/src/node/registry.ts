/**
 * The registry of the node (`kodel daemon`): `<state base>/projects.yaml`, the projects one node
 * serves (TASK-JEGN). A user-written file with a `version`: a person may edit it, so it is read
 * strictly and every refusal names the key. `kodel project add|rm|serve` rewrite it; comments are not
 * kept.
 */
import { stringify } from "yaml";
import { z } from "zod";
import { KodelError } from "../errors";

export const REGISTRY_VERSION = 1;

export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROJECT_ID_MAX = 40;

/** POSIX `/…`, Windows `C:\…` or `C:/…`, or a UNC `\\host\…`; the engine has no `node:path`. */
const isAbsolutePath = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");

const entrySchema = z
  .object({
    id: z
      .string()
      .regex(
        PROJECT_ID_PATTERN,
        "must be lowercase letters, digits and -, at most 40, not starting with -",
      ),
    path: z.string().min(1).refine(isAbsolutePath, "must be an absolute path"),
    serve: z.boolean().optional(),
    /**
     * When the person last turned `serve` on (milliseconds), written by the commands: a new value tells
     * the node it was turned off and on again even when both happened between two of its looks, so it
     * lifts the pause of the project's starts (TASK-JEGN AC-22).
     */
    serve_on_at: z.number().int().nonnegative().optional(),
  })
  .strict();

const registrySchema = z
  .object({
    version: z.literal(REGISTRY_VERSION),
    projects: z.array(entrySchema).default([]),
  })
  .strict();

export interface RegistryEntry {
  id: string;
  /** The canonical path of the checkout (`canonicalRoot`). */
  path: string;
  /** Whether the node starts its tasks on its own; `false` when absent. */
  serve: boolean;
  /** When the person last turned `serve` on. */
  serve_on_at?: number;
}

export interface Registry {
  version: typeof REGISTRY_VERSION;
  projects: RegistryEntry[];
}

export const emptyRegistry = (): Registry => ({ version: REGISTRY_VERSION, projects: [] });

const where = (path: (string | number)[]): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );

const invalid = (message: string) => new KodelError("CONFIG_INVALID", message);

/**
 * The registry from the parsed YAML (`null` for an empty file). Throws `CONFIG_INVALID` naming the
 * key; the caller adds the file.
 */
export function parseRegistry(raw: unknown): Registry {
  if (raw === null || raw === undefined) return emptyRegistry();
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("not a mapping");
  const version = (raw as { version?: unknown }).version;
  if (version === undefined) throw invalid(`version: missing; add "version: ${REGISTRY_VERSION}"`);
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw invalid(
      `version: ${JSON.stringify(version)} is not a version; write "version: ${REGISTRY_VERSION}"`,
    );
  }
  if (version > REGISTRY_VERSION) {
    throw invalid(`version ${version}: written by a newer kodel, upgrade kodel`);
  }
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    if (first?.code === "unrecognized_keys") {
      const at = where(first.path);
      const keys = first.keys.map((key) => (at ? `${at}.${key}` : key));
      throw invalid(`${keys.join(", ")}: unknown key${keys.length > 1 ? "s" : ""}`);
    }
    throw invalid(`${where(first?.path ?? []) || "?"}: ${first?.message ?? "invalid"}`);
  }
  const projects = parsed.data.projects.map(
    (entry): RegistryEntry => ({
      id: entry.id,
      path: entry.path,
      serve: entry.serve ?? false,
      ...(entry.serve_on_at === undefined ? {} : { serve_on_at: entry.serve_on_at }),
    }),
  );
  const ids = new Map<string, number>();
  const paths = new Map<string, number>();
  projects.forEach((entry, index) => {
    const id = ids.get(entry.id);
    if (id !== undefined) {
      throw invalid(`projects[${index}].id: "${entry.id}" is already the id of projects[${id}]`);
    }
    ids.set(entry.id, index);
    const path = paths.get(entry.path);
    if (path !== undefined) {
      throw invalid(
        `projects[${index}].path: ${entry.path} is already registered as projects[${path}]`,
      );
    }
    paths.set(entry.path, index);
  });
  return { version: REGISTRY_VERSION, projects };
}

/**
 * The id a project gets from its folder's name: lowercase, every other character a `-`, repeats
 * collapsed, no `-` at either end, at most 40. `undefined` when nothing is left (the person gives `--id`).
 */
export function defaultProjectId(folderName: string): string | undefined {
  const id = folderName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .slice(0, PROJECT_ID_MAX)
    .replace(/-+$/, "");
  return id === "" ? undefined : id;
}

/** The text of the registry as the node writes it; `serve` is written only when on. */
export function registryText(registry: Registry): string {
  const checked = parseRegistry({
    version: registry.version,
    projects: registry.projects.map((entry) => ({ ...entry })),
  });
  return stringify({
    version: checked.version,
    projects: checked.projects.map((entry) =>
      entry.serve
        ? {
            id: entry.id,
            path: entry.path,
            serve: true,
            ...(entry.serve_on_at === undefined ? {} : { serve_on_at: entry.serve_on_at }),
          }
        : { id: entry.id, path: entry.path },
    ),
  });
}
