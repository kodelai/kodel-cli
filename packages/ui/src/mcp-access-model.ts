/**
 * The node's MCP access as the window shows it (`mcp-access.tsx`): the line that connects each engine, the form of a
 * token and what a token's card says it allows. Pure, so a test reads it without a browser.
 */
import type { McpRightView, McpTokenView } from "@kodel-ai/node-client";

export type Engine = "claude" | "codex" | "opencode" | "cursor" | "other";

export const ENGINES: { id: Engine; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "cursor", label: "Cursor" },
  { id: "other", label: "Other" },
];

/** What stands for the token where none is shown: in the instructions above the list. */
export const TOKEN_PLACEHOLDER = "<token>";

/** The name the client knows the node by: `kodel-box` for kodel-box.tailnet.ts.net, `kodel` for this machine. */
export function serverName(url: string): string {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return "kodel";
  }
  const first = (host.split(".")[0] ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (first === "" || first === "localhost" || /^\d+$/.test(first) || host.includes(":"))
    return "kodel";
  return first.startsWith("kodel") ? first : `kodel-${first}`;
}

/** The variable Codex reads the token from: `KODEL_BOX_TOKEN` for `kodel-box`. */
const tokenVariable = (name: string) => `${name.toUpperCase().replace(/-/g, "_")}_TOKEN`;

/** What the person runs, or puts in a file, so that an engine connects to the node with a token. */
export function connectText(engine: Engine, url: string, token: string): string {
  const name = serverName(url);
  switch (engine) {
    case "claude":
      return `claude mcp add --transport http --scope user ${name} ${url} --header "Authorization: Bearer ${token}"`;
    case "codex":
      return `export ${tokenVariable(name)}=${token}\ncodex mcp add ${name} --url ${url} --bearer-token-env-var ${tokenVariable(name)}`;
    case "opencode":
      return `opencode mcp add ${name} --url ${url} --header "Authorization=Bearer ${token}"`;
    case "cursor":
      return `// ~/.cursor/mcp.json\n${JSON.stringify(
        { mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${token}` } } } },
        null,
        2,
      )}`;
    case "other":
      return `URL     ${url}   (Streamable HTTP)\nHeader  Authorization: Bearer ${token}`;
  }
}

/** The form of a token: its name, its projects and what it may do. */
export interface TokenForm {
  name: string;
  allProjects: boolean;
  projects: string[];
  everything: boolean;
  /** The groups chosen when not everything; `see` is always on and not kept here. */
  rights: string[];
}

export function formOf(token: McpTokenView | undefined, name = ""): TokenForm {
  if (token === undefined)
    return { name, allProjects: true, projects: [], everything: true, rights: [] };
  return {
    name: token.name,
    allProjects: token.projects === "all",
    projects: token.projects === "all" ? [] : [...token.projects],
    everything: token.rights === "all",
    rights: token.rights === "all" ? [] : token.rights.filter((r) => r !== "see"),
  };
}

export function bodyOf(form: TokenForm): {
  name: string;
  rights: "all" | string[];
  projects: "all" | string[];
} {
  return {
    name: form.name.trim(),
    rights: form.everything ? "all" : ["see", ...form.rights],
    projects: form.allProjects ? "all" : form.projects,
  };
}

/** Why the form cannot be sent, or nothing. */
export function formProblem(form: TokenForm): string | undefined {
  if (form.name.trim() === "") return "Give the token a name.";
  if (!form.allProjects && form.projects.length === 0) return "Choose at least one project.";
  return undefined;
}

export const sameForm = (a: TokenForm, b: TokenForm): boolean =>
  JSON.stringify(bodyOf(a)) === JSON.stringify(bodyOf(b));

/** What a token's card says it allows, in the window's words. */
export function rightsLabels(token: McpTokenView, rights: McpRightView[]): string[] {
  if (token.rights === "all") return ["Everything"];
  const chosen = token.rights;
  return rights.filter((r) => r.always === true || chosen.includes(r.id)).map((r) => r.label);
}

export const projectsLine = (token: McpTokenView): string =>
  token.projects === "all" ? "All projects" : token.projects.join(", ");

/** The name a new token gets: what this machine is called, when the platform knows. */
export function defaultName(platformName: string | undefined): string {
  const name = platformName?.trim() ?? "";
  return name === "" ? "My computer" : name.slice(0, 80);
}
