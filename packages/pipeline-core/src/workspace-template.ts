/**
 * Workspace templates (TASK-WS): what a new workspace of a project is prepared with, as Kodel Server's
 * `workspace_template` names it. The template file is the person's (the project's folder under the node's state base);
 * the image and the resources of its sandbox are the node's (`executor.sandbox.templates.<slug>` of the registry), as
 * on the server the runner's operator sets them. A template's sandbox only ever narrows the node's: `narrowSandbox`.
 *
 * Pure: the shapes, the codec, the choice of a template for a task and the narrowing.
 */
import { z } from "zod";
import { KodelError } from "./errors";
import {
  DOCKER_SANDBOX_DEFAULTS,
  SANDBOX_MODES,
  type SandboxMode,
  type SandboxSettings,
} from "./sandbox";

export const WORKSPACE_TEMPLATE_VERSION = 1;
export const TEMPLATE_SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** The template a project falls back to when no other one is chosen for a task. */
export const DEFAULT_TEMPLATE_SLUG = "default";

/**
 * Where a run of a task works: in the task's workspace when one is free (`per_task`, the default, as on Kodel Server),
 * or always in a new one (`per_run`). A run without a task always gets a new one.
 */
export const WORKSPACE_PLACEMENTS = ["per_task", "per_run"] as const;
export type WorkspacePlacement = (typeof WORKSPACE_PLACEMENTS)[number];

/** What a start asks for: the task's workspace, or a new one. */
export const START_WORKSPACES = ["task", "new"] as const;
export type StartWorkspace = (typeof START_WORKSPACES)[number];

/** A command of `post_setup` may run this long, as on Kodel Server. */
export const POST_SETUP_TIMEOUT_MS = 30 * 60_000;

export interface TemplateSelect {
  /** Any one of them on the task (case ignored). */
  labels?: string[];
  /** The task's type is one of them (case ignored). */
  types?: string[];
  /** The run's pipeline is one of them. */
  pipelines?: string[];
  /** The higher wins when several templates match; 0 by default. */
  priority?: number;
}

export interface WorkspaceTemplate {
  version: typeof WORKSPACE_TEMPLATE_VERSION;
  slug: string;
  name: string;
  /** The default placement of the runs of a task; `per_task` when absent. */
  workspace?: WorkspacePlacement;
  /** Run in order in the new workspace, in its sandbox, before anyone works there; the first failure stops them. */
  post_setup: string[];
  select?: TemplateSelect;
}

const words = z.array(z.string().min(1).max(100)).min(1).max(50);

const templateSchema = z
  .object({
    version: z.literal(WORKSPACE_TEMPLATE_VERSION),
    slug: z.string().regex(TEMPLATE_SLUG),
    name: z.string().min(1).max(200),
    workspace: z.enum(WORKSPACE_PLACEMENTS).optional(),
    post_setup: z.array(z.string().min(1).max(4_000)).max(20).default([]),
    select: z
      .object({
        labels: words.optional(),
        types: words.optional(),
        pipelines: words.optional(),
        priority: z.number().int().min(-1000).max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** A template from what its file holds (parsed YAML); `CONFIG_INVALID` with what is wrong. */
export function parseWorkspaceTemplate(raw: unknown, where: string): WorkspaceTemplate {
  const parsed = templateSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`)
      .join("; ");
    throw new KodelError("CONFIG_INVALID", `${where} is not a workspace template: ${issues}`);
  }
  return parsed.data as WorkspaceTemplate;
}

/** What a template is chosen by. */
export interface TemplateFacts {
  labels?: readonly string[];
  type?: string;
  pipeline?: string;
}

const norm = (s: string) => s.trim().toLowerCase();

function matches(select: TemplateSelect | undefined, facts: TemplateFacts): boolean {
  if (select === undefined) return false;
  const { labels, types, pipelines } = select;
  if (labels === undefined && types === undefined && pipelines === undefined) return false;
  if (labels !== undefined) {
    const has = new Set((facts.labels ?? []).map(norm));
    if (!labels.some((l) => has.has(norm(l)))) return false;
  }
  if (
    types !== undefined &&
    (facts.type === undefined || !types.map(norm).includes(norm(facts.type)))
  ) {
    return false;
  }
  if (
    pipelines !== undefined &&
    (facts.pipeline === undefined || !pipelines.includes(facts.pipeline))
  ) {
    return false;
  }
  return true;
}

/**
 * The template for a task: the one whose `select` matches with the highest `priority`; two matches of that priority
 * are refused (`TEMPLATE_AMBIGUOUS`: the person orders them). None matches: `default`, when the project has one.
 */
export function chooseTemplate(
  templates: readonly WorkspaceTemplate[],
  facts: TemplateFacts,
): WorkspaceTemplate | undefined {
  const matched = templates.filter((t) => matches(t.select, facts));
  if (matched.length === 0) return templates.find((t) => t.slug === DEFAULT_TEMPLATE_SLUG);
  const top = Math.max(...matched.map((t) => t.select?.priority ?? 0));
  const best = matched.filter((t) => (t.select?.priority ?? 0) === top);
  if (best.length > 1) {
    throw new KodelError(
      "TEMPLATE_AMBIGUOUS",
      `the workspace templates ${best
        .map((t) => t.slug)
        .sort()
        .join(", ")} all match with priority ${top}: give one a higher select.priority`,
    );
  }
  return best[0];
}

/** The node's part of a template: its sandbox, by slug, in `executor.sandbox.templates`. */
export interface TemplateSandboxLayer {
  mode?: SandboxMode;
  read_paths?: string[];
  write_paths?: string[];
  docker?: { image?: string; memory?: string; pids?: number; cpus?: number };
}

const layerPath = z
  .string()
  .min(1)
  .max(4096)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  .refine((path) => !/[\u0000-\u001f\u007f]/.test(path), "has a control character in it")
  .refine(
    (path) => path.startsWith("/") || path.startsWith("~/"),
    "must be absolute or start with ~/",
  );

/** The shape of a template's layer, in the registry and pinned on a workspace's record. */
export const templateLayerSchema = z
  .object({
    mode: z.enum(SANDBOX_MODES).optional(),
    read_paths: z.array(layerPath).max(64).optional(),
    write_paths: z.array(layerPath).max(64).optional(),
    docker: z
      .object({
        image: z.string().min(1).max(512).optional(),
        memory: z
          .string()
          .regex(/^[1-9][0-9]*[bkmg]?$/, "is not a docker memory size (4g, 512m)")
          .optional(),
        pids: z.number().int().min(16).max(65536).optional(),
        cpus: z.number().positive().max(256).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const STRENGTH: Record<SandboxMode, number> = { none: 0, disk: 1, docker: 2 };

const UNITS: Record<string, number> = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** A docker memory size in bytes (`4g`, `512m`, a plain number of bytes). */
export function dockerMemoryBytes(size: string): number {
  const match = /^([1-9][0-9]*)([bkmg]?)$/.exec(size);
  if (match === null) throw new KodelError("CONFIG_INVALID", `${size} is not a docker memory size`);
  return Number(match[1]) * (UNITS[match[2] || "b"] ?? 1);
}

/** A folder of the registry, spelled so two spellings of one folder compare equal (`~/a/`, `~/a`). */
const plainPath = (path: string): string => {
  const parts = path.split("/");
  if (parts.some((p) => p === "..")) return "";
  return path.replace(/\/+$/, "").replace(/\/{2,}/g, "/");
};

const insideRoot = (root: string, path: string): boolean => {
  const r = plainPath(root);
  const p = plainPath(path);
  return r !== "" && p !== "" && (p === r || p.startsWith(`${r}/`));
};

/**
 * The sandbox of a workspace of a template: the node's, narrowed by the template's layer. Never wider on any axis:
 * a mode weaker than the node's, a resource above the node's or a folder outside the node's `workspace_paths` is
 * refused (`CONFIG_INVALID`), not quietly cut. The layer's folders are added to the node's.
 */
export function narrowSandbox(
  node: SandboxSettings,
  layer: TemplateSandboxLayer | undefined,
  slug = "(template)",
): SandboxSettings {
  const { templates: _t, workspace_paths: roots = [], ...base } = node;
  if (layer === undefined) return { ...base };
  const refuse = (why: string): never => {
    throw new KodelError("CONFIG_INVALID", `executor.sandbox.templates.${slug}: ${why}`);
  };
  const mode = layer.mode ?? node.mode;
  if (STRENGTH[mode] < STRENGTH[node.mode]) {
    refuse(`mode "${mode}" is weaker than the node's "${node.mode}"`);
  }
  for (const path of [...(layer.read_paths ?? []), ...(layer.write_paths ?? [])]) {
    if (!roots.some((root) => insideRoot(root, path))) {
      refuse(`${path} is not inside executor.sandbox.workspace_paths`);
    }
  }
  const result: SandboxSettings = {
    mode,
    read_paths: [...node.read_paths, ...(layer.read_paths ?? [])],
    write_paths: [...node.write_paths, ...(layer.write_paths ?? [])],
  };
  if (mode === "docker") {
    const from = node.docker;
    const image = layer.docker?.image ?? from?.image;
    if (image === undefined) refuse("a docker template needs an image");
    const memory = layer.docker?.memory ?? from?.memory ?? DOCKER_SANDBOX_DEFAULTS.memory;
    const pids = layer.docker?.pids ?? from?.pids ?? DOCKER_SANDBOX_DEFAULTS.pids;
    const cpus = layer.docker?.cpus ?? from?.cpus ?? DOCKER_SANDBOX_DEFAULTS.cpus;
    if (from !== undefined) {
      if (dockerMemoryBytes(memory) > dockerMemoryBytes(from.memory)) {
        refuse(`docker.memory ${memory} is above the node's ${from.memory}`);
      }
      if (pids > from.pids) refuse(`docker.pids ${pids} is above the node's ${from.pids}`);
      if (cpus > from.cpus) refuse(`docker.cpus ${cpus} is above the node's ${from.cpus}`);
    }
    result.docker = { image: image as string, memory, pids, cpus };
  } else if (layer.docker !== undefined) {
    refuse(`docker settings need mode "docker"`);
  }
  return result;
}
