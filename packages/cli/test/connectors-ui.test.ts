/** TASK-YX58: the connectors screens work out their entries and words without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { NodeConnectorView, ProjectConnectorView } from "@kodel-ai/node-client";
import {
  catalogState,
  emptyConnectorForm,
  entryOfForm,
  projectState,
  toolMark,
  transportLines,
} from "../../ui/src/connectors-model";

describe("yx58 connectors in the window", () => {
  test("yx58_add_form_makes_an_entry_with_secrets_by_name", () => {
    expect(
      entryOfForm({
        ...emptyConnectorForm(),
        id: "github",
        url: " https://api.example.com/mcp ",
        headers: "Authorization: Bearer ${secret:GITHUB_TOKEN}\n\n",
        allow: "get_*, list_*",
      }),
    ).toEqual({
      id: "github",
      entry: {
        tools: { allow: ["get_*", "list_*"] },
        transport: {
          kind: "http",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" },
        },
      },
    });
    expect(
      entryOfForm({
        ...emptyConnectorForm(),
        id: "play",
        kind: "stdio",
        command: "npx\n-y\n@playwright/mcp@0.0.41\n",
        env: "KEY=${secret:KEY}",
      }),
    ).toEqual({
      id: "play",
      entry: {
        transport: {
          kind: "stdio",
          command: ["npx", "-y", "@playwright/mcp@0.0.41"],
          env: { KEY: "${secret:KEY}" },
        },
      },
    });
  });

  test("yx58_add_form_says_what_is_wrong", () => {
    const base = { ...emptyConnectorForm(), id: "x1", url: "https://h/mcp" };
    expect(entryOfForm({ ...base, id: "X" })).toContain("lowercase");
    expect(entryOfForm({ ...base, id: "kodel" })).toContain("kodel's own server");
    expect(entryOfForm({ ...base, url: "ftp://h" })).toContain("http");
    expect(entryOfForm({ ...base, url: "https://h/?t=${secret:T}" })).toContain("no secret");
    expect(entryOfForm({ ...base, headers: "no colon" })).toContain("name: value");
    expect(entryOfForm({ ...base, kind: "stdio" })).toContain("program");
    expect(entryOfForm({ ...base, kind: "stdio", command: "run\n${secret:T}" })).toContain(
      "no secret",
    );
  });

  test("yx58_states_in_words", () => {
    const c = (approval?: NodeConnectorView["approval"]): NodeConnectorView => ({
      id: "github",
      entry: { transport: { kind: "http", url: "https://h" } },
      secrets: [],
      config: "c",
      ...(approval === undefined ? {} : { approval }),
    });
    expect(catalogState(c())).toContain("not approved");
    expect(catalogState(c({ at: "t", by: "local", fits: false, tools: 2, served: [] }))).toContain(
      "changed",
    );
    expect(catalogState(c({ at: "t", by: "local", fits: true, tools: 2, served: ["a"] }))).toBe(
      "approved: 1 tool served",
    );
    const p = (
      state: ProjectConnectorView["facts"]["state"],
      grant?: string[] | "all",
    ): ProjectConnectorView => ({
      id: "github",
      transport: "http",
      source: "local",
      facts: { id: "github", state, tools: [], ...(grant === undefined ? {} : { grant }) },
    });
    expect(projectState(p("ready"))).toBe("not granted");
    expect(projectState(p("needs_secret"))).toBe("needs a secret; not granted");
    expect(projectState(p("ready", "all"))).toBe("ready");
    expect(
      toolMark(
        {
          config: "",
          tools: [],
          tools_hash: "",
          diff: { added: ["a"], changed: ["b"], removed: [], same: [] },
        },
        "a",
      ),
    ).toBe("new");
    expect(
      transportLines({ transport: { kind: "stdio", command: ["a", "b"], env: { K: "v" } } }),
    ).toEqual([
      ["Command", "a b"],
      ["Variable", "K=v"],
    ]);
  });
});
