/** The window's MCP access, without a browser: the lines that connect each engine and the form of a token. */
import { describe, expect, test } from "bun:test";
import type { McpRightView, McpTokenView } from "@kodel-ai/node-client";
import {
  bodyOf,
  connectText,
  ENGINES,
  formOf,
  formProblem,
  rightsLabels,
  sameForm,
  serverName,
} from "../../ui/src/mcp-access-model";

const URL_BOX = "https://kodel-box.tailfdcd2e.ts.net/v1/node/mcp";

const token = (over: Partial<McpTokenView> = {}): McpTokenView => ({
  id: "aaaaaaaaaaaa",
  name: "laptop",
  rights: "all",
  projects: "all",
  createdAt: 0,
  ...over,
});

const RIGHTS: McpRightView[] = [
  { id: "see", label: "See runs and tasks", description: "", always: true, tools: [] },
  { id: "tasks", label: "Create and change tasks", description: "", tools: [] },
  { id: "gates", label: "Decide gates", description: "", tools: [] },
];

describe("mcpa the window's MCP access", () => {
  test("mcpa_each_engine_gets_a_line_with_the_address_and_the_token", () => {
    expect(serverName(URL_BOX)).toBe("kodel-box");
    expect(serverName("http://127.0.0.1:4317/v1/node/mcp")).toBe("kodel");
    expect(serverName("https://box.example.com/v1/node/mcp")).toBe("kodel-box");
    for (const { id } of ENGINES) {
      const text = connectText(id, URL_BOX, "kodel_x_y");
      expect(text).toContain(URL_BOX);
      expect(text).toContain("kodel_x_y");
    }
    expect(connectText("claude", URL_BOX, "kodel_x_y")).toBe(
      `claude mcp add --transport http --scope user kodel-box ${URL_BOX} --header "Authorization: Bearer kodel_x_y"`,
    );
    expect(connectText("codex", URL_BOX, "kodel_x_y")).toContain(
      "--bearer-token-env-var KODEL_BOX_TOKEN",
    );
    // the Cursor file is valid JSON after its comment line
    const cursor = connectText("cursor", URL_BOX, "kodel_x_y").split("\n").slice(1).join("\n");
    expect(JSON.parse(cursor).mcpServers["kodel-box"].headers.Authorization).toBe(
      "Bearer kodel_x_y",
    );
  });

  test("mcpa_the_form_says_everything_by_default_and_sends_see_with_a_choice", () => {
    const fresh = formOf(undefined, "MacBook");
    expect(bodyOf(fresh)).toEqual({ name: "MacBook", rights: "all", projects: "all" });
    const chosen = { ...fresh, everything: false, rights: ["gates"], allProjects: false };
    expect(formProblem(chosen)).toBe("Choose at least one project.");
    expect(bodyOf({ ...chosen, projects: ["etude"] })).toEqual({
      name: "MacBook",
      rights: ["see", "gates"],
      projects: ["etude"],
    });
    expect(formProblem({ ...fresh, name: "  " })).toBe("Give the token a name.");
    // editing: nothing changed until something does
    const kept = token({ rights: ["see", "tasks"], projects: ["etude"] });
    expect(sameForm(formOf(kept), formOf(kept))).toBe(true);
    expect(sameForm(formOf(kept), { ...formOf(kept), rights: [] })).toBe(false);
  });

  test("mcpa_a_card_names_what_its_token_allows", () => {
    expect(rightsLabels(token(), RIGHTS)).toEqual(["Everything"]);
    expect(rightsLabels(token({ rights: ["gates"] }), RIGHTS)).toEqual([
      "See runs and tasks",
      "Decide gates",
    ]);
  });
});
