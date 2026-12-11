/**
 * The menu of the settings (`docs/ui.md`): a project's sections and the node's, each at an address of its own, so a
 * screen shows one thing and a banner can lead straight to it. Pure, so a test reads it without a browser.
 */

export interface MenuItem<T extends string> {
  id: T;
  label: string;
}

export type ProjectSection =
  | "tasks"
  | "sources"
  | "pipelines"
  | "agents"
  | "repositories"
  | "workspaces"
  | "secrets"
  | "connectors"
  | "remove";

export const PROJECT_SECTIONS: MenuItem<ProjectSection>[] = [
  { id: "tasks", label: "Tasks" },
  { id: "sources", label: "Task sources" },
  { id: "pipelines", label: "Pipelines" },
  { id: "agents", label: "Agents" },
  { id: "repositories", label: "Repositories" },
  { id: "workspaces", label: "Workspaces" },
  { id: "secrets", label: "Secrets" },
  { id: "connectors", label: "Connectors" },
  { id: "remove", label: "Remove project" },
];

export type NodeSection =
  | "readiness"
  | "github"
  | "folder"
  | "devices"
  | "mcp"
  | "connectors"
  | "manager"
  | "voice"
  | "kodel"
  | "app";

export const NODE_SECTIONS: MenuItem<NodeSection>[] = [
  { id: "readiness", label: "Readiness" },
  { id: "github", label: "GitHub" },
  { id: "folder", label: "Projects folder" },
  { id: "devices", label: "Devices" },
  { id: "mcp", label: "MCP access" },
  { id: "connectors", label: "Connectors" },
  { id: "manager", label: "Manager" },
  { id: "voice", label: "Voice" },
  { id: "kodel", label: "Kodel" },
  { id: "app", label: "This app" },
];

/** The sections of the project's settings that are one form, saved together. */
export const FORM_SECTIONS: ReadonlySet<ProjectSection> = new Set(["tasks", "pipelines", "agents"]);

/** The section an address names, else the first one. */
export function projectSection(section: string | undefined): ProjectSection {
  return PROJECT_SECTIONS.find((s) => s.id === section)?.id ?? "tasks";
}

/**
 * The node's sections the menu lists: `app` only where the platform adds settings of its own, `kodel` (the node's
 * update of its own kodel) only on a node started with `--self-update`.
 */
export function nodeSections(hasApp: boolean, selfUpdate = false): MenuItem<NodeSection>[] {
  return NODE_SECTIONS.filter(
    (s) => (s.id !== "app" || hasApp) && (s.id !== "kodel" || selfUpdate),
  );
}

/**
 * The node's section an address names, else readiness. `kodel` opens on any node: the section itself says when the
 * node does not update itself, and the menu does not list it there.
 */
export function nodeSection(section: string | undefined, hasApp: boolean): NodeSection {
  return nodeSections(hasApp, true).find((s) => s.id === section)?.id ?? "readiness";
}
