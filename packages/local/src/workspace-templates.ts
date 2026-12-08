/**
 * The workspace templates of a project of the node (TASK-WS): the person's files
 * `<state base>/projects/<id>/workspace-templates/<slug>.yaml`, and the node's layer of each in the registry
 * (`executor.sandbox.templates.<slug>`). Only a project of the node has templates: its folder lies under the state
 * base, which no sandbox opens, so no agent writes a template (and its `post_setup`, which the node runs).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  chooseTemplate,
  KodelError,
  POST_SETUP_TIMEOUT_MS,
  parseWorkspaceTemplate,
  type SandboxSettings,
  TEMPLATE_SLUG,
  type TemplateFacts,
  type TemplateSandboxLayer,
  type WorkspacePlacement,
} from "@kodel-ai/pipeline-core";
import { sandboxOf } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { runCommand } from "./command";
import { readRegistrySync } from "./node/registry-file";
import { createSandbox, effectiveMode, workspaceSandboxSettings } from "./sandbox";

export const TEMPLATES_FOLDER = "workspace-templates";

/** A template as a workspace is made with it. */
export interface ChosenTemplate {
  slug: string;
  workspace?: WorkspacePlacement;
  post_setup: string[];
  /** The node's layer of it, when the registry has one. */
  layer?: TemplateSandboxLayer;
}

const isNodeFolder = (stateBase: string, dataDir: string): boolean => {
  const rel = relative(join(stateBase, "projects"), dataDir);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) && !rel.includes(sep);
};

/** The templates of a project; none for a project that is not the node's. A file that is not a template throws. */
export function readWorkspaceTemplates(stateBase: string, dataDir: string) {
  if (!isNodeFolder(stateBase, dataDir)) return [];
  const dir = join(dataDir, TEMPLATES_FOLDER);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".yaml") || n.endsWith(".yml"));
  } catch {
    return [];
  }
  return names.sort().map((name) => {
    const file = join(dir, name);
    let raw: unknown;
    try {
      raw = parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new KodelError(
        "CONFIG_INVALID",
        `${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const template = parseWorkspaceTemplate(raw, file);
    const slug = name.replace(/\.ya?ml$/, "");
    if (template.slug !== slug || !TEMPLATE_SLUG.test(slug)) {
      throw new KodelError("CONFIG_INVALID", `${file}: its slug must be its file name (${slug})`);
    }
    return template;
  });
}

/** The template a new workspace of a task is made with, and the node's layer of it; none when the project has none. */
export function chooseWorkspaceTemplate(
  stateBase: string,
  dataDir: string,
  facts: TemplateFacts,
): ChosenTemplate | undefined {
  const template = chooseTemplate(readWorkspaceTemplates(stateBase, dataDir), facts);
  if (template === undefined) return undefined;
  const layer = sandboxOf(readRegistrySync(stateBase)).templates?.[template.slug];
  return {
    slug: template.slug,
    ...(template.workspace === undefined ? {} : { workspace: template.workspace }),
    post_setup: [...template.post_setup],
    ...(layer === undefined ? {} : { layer }),
  };
}

/**
 * Runs `post_setup` in a new workspace, in its sandbox and without the node's environment: one command after another,
 * the first failure stops them. Answers the end of the failing command's output, redacted, or nothing when all passed.
 */
export async function runPostSetup(input: {
  commands: readonly string[];
  path: string;
  stateBase: string;
  env: Record<string, string | undefined>;
  redact?: (text: string) => string;
  /** The home folder the sandbox closes; the node's by default (tests). */
  homeDir?: string;
}): Promise<string | undefined> {
  if (input.commands.length === 0) return undefined;
  const raw = sandboxOf(readRegistrySync(input.stateBase));
  const node = { ...raw, mode: effectiveMode({ settings: raw, env: input.env }) };
  const settings = workspaceSandboxSettings(input.stateBase, input.path, node);
  const sandbox = createSandbox(
    { settings, stateBase: input.stateBase, env: {} },
    input.homeDir === undefined ? {} : { homeDir: input.homeDir },
  );
  try {
    for (const command of input.commands) {
      const result = await runCommand(command, {
        cwd: input.path,
        timeoutMs: POST_SETUP_TIMEOUT_MS,
        inheritEnv: false,
        env: { PATH: input.env.PATH ?? "/usr/bin:/bin", LANG: input.env.LANG ?? "C.UTF-8" },
        ...(input.redact === undefined ? {} : { redact: input.redact }),
        sandbox: () => ({ sandbox, area: input.path }),
      });
      if (result.exit !== 0) {
        const why = result.timedOut ? "timed out" : `exited ${result.exit}`;
        const said = `post_setup "${command.slice(0, 200)}" ${why}: ${result.tail.slice(-2_000)}`;
        // The command is the person's text and may carry a secret too: the whole message is redacted.
        return input.redact === undefined ? said : input.redact(said);
      }
    }
    return undefined;
  } finally {
    await sandbox.release(input.path).catch(() => undefined);
  }
}
